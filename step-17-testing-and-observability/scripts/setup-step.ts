// Sets up this step's own cloud resources in one run, the ones AGENTS.md's
// "Copying a step" asks for, so a new step deploys beside the earlier ones
// without touching them:
//
//   - a Neon branch step-NN, made from the previous step's branch;
//   - .dev.vars.production, pointing at that branch (owner strings);
//   - a D1 sign-in database learn-mcp-step-NN-auth, with the auth migrations;
//   - a KV namespace learn-mcp-step-NN-config;
//   - every queue wrangler.jsonc names (step 12 on), if it doesn't exist yet;
//     (Workflows, step 13 on, need nothing here: `wrangler deploy` makes them);
//   - the Neon migrations on both databases of the new branch;
//   - a new password for the connector role stockroom_app on that branch;
//   - two Hyperdrive configs (shared and enterprise), query caching off;
//   - the new ids written into wrangler.jsonc (in place of REPLACE_WITH_...).
//
//   npm run setup:step               shows the plan, asks, then does it
//   npm run setup:step -- --dry-run  shows the plan only
//   npm run setup:step -- --share-enterprise[=NN]
//                                    only when the free plan's 10 Hyperdrive
//                                    configs are full: makes ONE new config
//                                    (the shared database) and lets the
//                                    enterprise company use step NN's
//                                    dedicated database and Hyperdrive config
//                                    (the previous step if NN is left out).
//                                    Spread the sharing over different older
//                                    steps, so no one database collects every
//                                    later step's migrations. This breaks the
//                                    "own resources" rule for that one
//                                    database, so NOTES.md must say so.
//   npm run setup:step -- --share-shared[=MM] --share-enterprise=NN
//                                    when NO Hyperdrive config is free: also
//                                    the SHARED database (neondb) and its
//                                    Hyperdrive config come from step MM (the
//                                    previous step if MM is left out). Then
//                                    no Neon branch, no Hyperdrive config and
//                                    no password is made or changed: step MM's
//                                    and step NN's live servers keep working,
//                                    and this step's migrations (which only
//                                    add) are applied to their databases. Its
//                                    own D1, KV and queues are still made.
//                                    Needs --share-enterprise too.
//   npm run setup:step -- --share-d1=NN ...
//                                    when the free plan's 10 D1 databases
//                                    are used (step 14 on): no D1 is made;
//                                    this step signs people in against step
//                                    NN's learn-mcp-step-NN-auth (same
//                                    accounts and company ids). Its
//                                    BETTER_AUTH_SECRET must be step NN's
//                                    (Better Auth encrypts its signing keys
//                                    in D1 with it). NOTES.md must say so.
//
// Run it in WSL from the step folder, after `npm install`, `wrangler login`
// (once) and `neonctl auth` (once). It never deletes anything, it skips
// whatever already exists, and it stops before creating anything if a free
// plan limit (Neon branches, D1 databases, Hyperdrive configs) is reached.
//
// Secrets stay out of the terminal: connection strings go straight into the
// git-ignored .dev.vars.production and to Hyperdrive, and are never printed.
// Seeding and embedding companies stays a manual step, because it needs the
// company id you only get after signing in through Claude or ChatGPT.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { setAppPassword } from "./app-password.ts";
import { migrateAll, tenantDatabases } from "./migrate-all.ts";

const STEP_DIR = path.join(import.meta.dirname, "..");
const DRY_RUN = process.argv.includes("--dry-run");
const shareArg = process.argv.find((a) => a === "--share-enterprise" || a.startsWith("--share-enterprise="));
const SHARE_ENTERPRISE = shareArg !== undefined;
const sharedArg = process.argv.find((a) => a === "--share-shared" || a.startsWith("--share-shared="));
const SHARE_SHARED = sharedArg !== undefined;
const d1Arg = process.argv.find((a) => a === "--share-d1" || a.startsWith("--share-d1="));
const SHARE_D1 = d1Arg !== undefined;

// Free plan limits (Neon: branches per project; Cloudflare: D1 databases
// and Hyperdrive configs per account). See docs/costs-and-cleanup.md.
const NEON_BRANCH_LIMIT = 10;
const D1_LIMIT = 10;
const HYPERDRIVE_LIMIT = 10;

// ---------------------------------------------------------------------------
// Small helpers

/** Stops the script with a message that says what to do. */
function stop(message: string): never {
  console.error(`\nStopped: ${message}`);
  process.exit(1);
}

/**
 * Runs a command and returns what it printed. stdin is closed, so wrangler
 * never waits for a question nobody can see (it takes the safe default).
 * With `show`, its output also goes to the terminal; never use that for a
 * command whose output holds a secret.
 */
function run(command: string, args: string[], { show = false, allowFail = false } = {}): string {
  const result = spawnSync(command, args, { cwd: STEP_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) stop(`couldn't run ${command}: ${result.error.message}. Is it installed?`);
  if (show) process.stdout.write(result.stdout + result.stderr);
  if (result.status !== 0 && !allowFail) {
    // The command line may hold a connection string, so show only its first words.
    stop(`"${command} ${args.slice(0, 3).join(" ")}" failed:\n${redact(result.stderr || result.stdout)}`);
  }
  return result.stdout;
}

const wrangler = (args: string[], options?: { show?: boolean; allowFail?: boolean }) => run("npx", ["wrangler", ...args], options);
const neonctl = (args: string[], options?: { show?: boolean; allowFail?: boolean }) => run("neonctl", args, options);

/** Hides any password in a postgres URL before text is shown. */
function redact(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/g, "$1***@");
}

/** Reads a KEY=value file, or nothing if it isn't there. */
function readVars(file: string): Record<string, string> {
  return existsSync(file) ? (parseEnv(readFileSync(file, "utf8")) as Record<string, string>) : {};
}

/** Sets KEY=value lines in a vars file, keeping every other line and comment. */
function setVars(text: string, values: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    out = pattern.test(out) ? out.replace(pattern, () => line) : `${out.trimEnd()}\n${line}\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. What this step is, and where its previous step lives

const pkg = JSON.parse(readFileSync(path.join(STEP_DIR, "package.json"), "utf8")) as { name: string };
const stepMatch = /^learn-mcp-step-(\d{2})$/.exec(pkg.name);
if (!stepMatch) stop(`package.json's name is "${pkg.name}", not learn-mcp-step-NN.`);
const NN = stepMatch[1]!;
const PREV = String(Number(NN) - 1).padStart(2, "0");
const prevFolder = readdirSync(path.join(STEP_DIR, "..")).find((name) => name.startsWith(`step-${PREV}-`));
if (!prevFolder) stop(`no step-${PREV}-... folder next to this one.`);
const PREV_DIR = path.join(STEP_DIR, "..", prevFolder);

// With --share-d1[=NN]: the step whose D1 sign-in database this one uses.
const D1_FROM = SHARE_D1 ? (d1Arg!.split("=")[1] ?? PREV).padStart(2, "0") : NN;
if (SHARE_D1 && (!/^\d{2}$/.test(D1_FROM) || Number(D1_FROM) >= Number(NN))) stop(`--share-d1=${D1_FROM}: give an earlier step's number, like --share-d1=13.`);

const names = {
  branch: `step-${NN}`,
  parentBranch: `step-${PREV}`,
  d1: `learn-mcp-step-${D1_FROM}-auth`,
  kv: `learn-mcp-step-${NN}-config`,
  hyperdrive: { HYPERDRIVE: `learn-mcp-step-${NN}-db`, TENANT_DB_ENTERPRISE: `learn-mcp-step-${NN}-enterprise` },
};
const placeholders = {
  d1: `REPLACE_WITH_STEP_${D1_FROM}_D1_ID`,
  kv: `REPLACE_WITH_STEP_${NN}_KV_ID`,
  HYPERDRIVE: `REPLACE_WITH_STEP_${NN}_HYPERDRIVE_ID`,
  TENANT_DB_ENTERPRISE: `REPLACE_WITH_STEP_${NN}_ENTERPRISE_HYPERDRIVE_ID`,
};

const WRANGLER_FILE = path.join(STEP_DIR, "wrangler.jsonc");
const PROD_VARS_FILE = path.join(STEP_DIR, ".dev.vars.production");
const PREV_PROD_VARS_FILE = path.join(PREV_DIR, ".dev.vars.production");

// The previous step's production file gives the roles and database names,
// and the lines this script doesn't change (Workers AI and so on).
const prevVars = readVars(PREV_PROD_VARS_FILE);
if (!prevVars.DATABASE_URL || !prevVars.TENANT_DATABASE_URL_ENTERPRISE) {
  stop(`${prevFolder}/.dev.vars.production needs DATABASE_URL and TENANT_DATABASE_URL_ENTERPRISE (this script copies their roles and database names).`);
}
const OWNER_ROLE = decodeURIComponent(new URL(prevVars.DATABASE_URL).username);
const SHARED_DB = new URL(prevVars.DATABASE_URL).pathname.slice(1);
const ENTERPRISE_DB = new URL(prevVars.TENANT_DATABASE_URL_ENTERPRISE).pathname.slice(1);

// With --share-enterprise[=NN]: the step whose enterprise database and
// Hyperdrive config this step uses, read from that step's own files. Its
// stockroom_app password is never changed here, so its live server keeps working.
const SHARE_FROM = SHARE_ENTERPRISE ? (shareArg!.split("=")[1] ?? PREV).padStart(2, "0") : PREV;
if (!/^\d{2}$/.test(SHARE_FROM) || Number(SHARE_FROM) >= Number(NN)) stop(`--share-enterprise=${SHARE_FROM}: give an earlier step's number, like --share-enterprise=07.`);
const shareFolder = readdirSync(path.join(STEP_DIR, "..")).find((name) => name.startsWith(`step-${SHARE_FROM}-`));
if (!shareFolder) stop(`no step-${SHARE_FROM}-... folder to share the enterprise database with.`);
/** A Hyperdrive id from a step's wrangler.jsonc. */
const hyperdriveIdIn = (wranglerText: string, binding: string) =>
  new RegExp(`"binding":\\s*"${binding}",\\s*"id":\\s*"([0-9a-f]{32})"`).exec(wranglerText)?.[1];
let sharedEnterpriseHyperdrive: string | undefined;
let sharedEnterpriseUrl: string | undefined;
if (SHARE_ENTERPRISE) {
  const shareDir = path.join(STEP_DIR, "..", shareFolder);
  const shareWrangler = readFileSync(path.join(shareDir, "wrangler.jsonc"), "utf8");
  sharedEnterpriseHyperdrive = /"binding":\s*"TENANT_DB_ENTERPRISE",\s*"id":\s*"([0-9a-f]{32})"/.exec(shareWrangler)?.[1];
  if (!sharedEnterpriseHyperdrive) stop(`--share-enterprise: ${shareFolder}/wrangler.jsonc has no TENANT_DB_ENTERPRISE Hyperdrive id to share.`);
  sharedEnterpriseUrl = readVars(path.join(shareDir, ".dev.vars.production")).TENANT_DATABASE_URL_ENTERPRISE;
  if (!sharedEnterpriseUrl) stop(`--share-enterprise: ${shareFolder}/.dev.vars.production has no TENANT_DATABASE_URL_ENTERPRISE.`);
}

// With --share-shared[=MM]: the step whose SHARED database (neondb on its
// branch) and HYPERDRIVE config this step uses. Without a branch of its own
// this step can't set a connector password (it would change step MM's), so
// the enterprise database must be shared too.
if (SHARE_SHARED && !SHARE_ENTERPRISE) stop("--share-shared needs --share-enterprise[=NN] too: without a branch of its own, this step can't make an enterprise database.");
const SHARED_FROM = SHARE_SHARED ? (sharedArg!.split("=")[1] ?? PREV).padStart(2, "0") : PREV;
if (!/^\d{2}$/.test(SHARED_FROM) || Number(SHARED_FROM) >= Number(NN)) stop(`--share-shared=${SHARED_FROM}: give an earlier step's number, like --share-shared=11.`);
let sharedSharedHyperdrive: string | undefined;
let sharedSharedUrl: string | undefined;
if (SHARE_SHARED) {
  const folder = readdirSync(path.join(STEP_DIR, "..")).find((name) => name.startsWith(`step-${SHARED_FROM}-`));
  if (!folder) stop(`no step-${SHARED_FROM}-... folder to share the shared database with.`);
  const dir = path.join(STEP_DIR, "..", folder);
  sharedSharedHyperdrive = hyperdriveIdIn(readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"), "HYPERDRIVE");
  if (!sharedSharedHyperdrive) stop(`--share-shared: ${folder}/wrangler.jsonc has no HYPERDRIVE Hyperdrive id to share (set that step up first).`);
  sharedSharedUrl = readVars(path.join(dir, ".dev.vars.production")).DATABASE_URL;
  if (!sharedSharedUrl) stop(`--share-shared: ${folder}/.dev.vars.production has no DATABASE_URL.`);
}
/** True for a Hyperdrive binding this run takes from an older step instead of making. */
const sharedBinding = (binding: string) => (SHARE_ENTERPRISE && binding === "TENANT_DB_ENTERPRISE") || (SHARE_SHARED && binding === "HYPERDRIVE");

// ---------------------------------------------------------------------------
// 2. Look around (read only), then show the plan

console.log(`Setting up step ${NN} (from step ${PREV}) in ${path.basename(STEP_DIR)}\n`);

// Signed in to both?
wrangler(["whoami"]);
neonctl(["me", "--output", "json"]);

// The Neon project: NEON_PROJECT_ID if set, else your only project. Neon
// keeps projects inside organizations, and `projects list` asks which one
// when there is more than one way to answer, so the script names each
// organization itself (a question it can't show would break the JSON).
type NeonProject = { id: string; name: string };
type NeonOrg = { id: string; name: string };
/** neonctl's JSON is either a bare list or { <key>: list }. */
function listFrom<T>(text: string, key: string): T[] {
  const json = JSON.parse(text) as T[] | Record<string, T[]>;
  return Array.isArray(json) ? json : (json[key] ?? []);
}
function allProjects(): NeonProject[] {
  const orgs = listFrom<NeonOrg>(neonctl(["orgs", "list", "--output", "json"]), "organizations");
  return orgs.flatMap((org) => listFrom<NeonProject>(neonctl(["projects", "list", "--org-id", org.id, "--output", "json"]), "projects"));
}
let PROJECT_ID = process.env.NEON_PROJECT_ID;
if (!PROJECT_ID) {
  const projects = allProjects();
  if (projects.length !== 1) {
    stop(
      `you have ${projects.length} Neon projects (${projects.map((p) => `${p.name}: ${p.id}`).join(", ") || "none found"}). ` +
        "Run again with the one your steps use: NEON_PROJECT_ID=<id> npm run setup:step -- --dry-run (the id is also in the Neon Console, project Settings).",
    );
  }
  PROJECT_ID = projects[0]!.id;
}

type NeonBranch = { id: string; name: string };
const branchesJson = JSON.parse(neonctl(["branches", "list", "--project-id", PROJECT_ID, "--output", "json"])) as NeonBranch[] | { branches: NeonBranch[] };
const branches = Array.isArray(branchesJson) ? branchesJson : branchesJson.branches;
const hasBranch = branches.some((b) => b.name === names.branch);
if (!SHARE_SHARED && !hasBranch && !branches.some((b) => b.name === names.parentBranch)) stop(`Neon has no branch ${names.parentBranch} to make ${names.branch} from.`);

const d1List = JSON.parse(wrangler(["d1", "list", "--json"])) as { uuid: string; name: string }[];
const d1Existing = d1List.find((d) => d.name === names.d1);

const kvList = JSON.parse(wrangler(["kv", "namespace", "list"])) as { id: string; title: string }[];
const kvExisting = kvList.find((k) => k.title === names.kv);

// `hyperdrive list` prints a table: one row per config, with its 32-letter id.
const hyperdriveRows = wrangler(["hyperdrive", "list"]).split("\n").filter((line) => /\b[0-9a-f]{32}\b/.test(line));
const hyperdriveIdFor = (name: string) => {
  const row = hyperdriveRows.find((line) => new RegExp(`(^|[\\s│|])${name}([\\s│|]|$)`).test(line));
  return row ? /\b([0-9a-f]{32})\b/.exec(row)![1]! : undefined;
};

let wranglerText = readFileSync(WRANGLER_FILE, "utf8");
const needs = (placeholder: string) => wranglerText.includes(placeholder);

// Step 12 on: the queues wrangler.jsonc names (producers, consumers and
// dead-letter queues). `wrangler deploy` doesn't create a queue, so each
// must exist first. Each name carries the step number, so a step never
// shares a queue (and its messages) with another.
const queueNames = [...new Set([...wranglerText.matchAll(/"(?:queue|dead_letter_queue)":\s*"([^"]+)"/g)].map((m) => m[1]!))];
const queueListing = queueNames.length > 0 ? wrangler(["queues", "list"]) : "";
const queueExists = (name: string) => new RegExp(`(^|[\\s│|])${name}([\\s│|]|$)`, "m").test(queueListing);
const newQueues = queueNames.filter((name) => !queueExists(name));

const newHyperdrives = (Object.keys(names.hyperdrive) as (keyof typeof names.hyperdrive)[]).filter(
  (binding) => needs(placeholders[binding]) && !hyperdriveIdFor(names.hyperdrive[binding]) && !sharedBinding(binding),
);

const d1Plan = SHARE_D1
  ? [`D1: NO new database. Sign-in is step ${D1_FROM}'s ${names.d1} (shared: same accounts and companies); its migrations are checked (nothing new expected)`]
  : [d1Existing ? `D1 ${names.d1}: already there, kept` : `D1 ${names.d1}: CREATE`, `D1 ${names.d1}: apply the auth migrations (remote)`];
if (SHARE_D1 && !d1Existing) stop(`--share-d1=${D1_FROM}: there is no D1 database ${names.d1} to share. Set step ${D1_FROM} up first.`);

// The database NAMES the plan shows: when shared, read from the shared
// step's own URLs (what migrations will really touch), not from the
// previous step's file.
const dbName = (url: string | undefined, fallback: string) => (url ? new URL(url).pathname.slice(1) : fallback);
const SHOWN_SHARED_DB = SHARE_SHARED ? dbName(sharedSharedUrl, SHARED_DB) : SHARED_DB;
const SHOWN_ENTERPRISE_DB = SHARE_ENTERPRISE ? dbName(sharedEnterpriseUrl, ENTERPRISE_DB) : ENTERPRISE_DB;

const plan = SHARE_SHARED ? [
  `Neon: NO new branch. Shared database: step ${SHARED_FROM}'s (${SHOWN_SHARED_DB}); enterprise database: step ${SHARE_FROM}'s (${SHOWN_ENTERPRISE_DB})`,
  `.dev.vars.production: ${existsSync(PROD_VARS_FILE) ? "update" : "create"} with step ${SHARED_FROM}'s DATABASE_URL and step ${SHARE_FROM}'s TENANT_DATABASE_URL_ENTERPRISE`,
  ...d1Plan,
  kvExisting ? `KV ${names.kv}: already there, kept` : `KV ${names.kv}: CREATE`,
  ...queueNames.map((name) => (newQueues.includes(name) ? `Queue ${name}: CREATE` : `Queue ${name}: already there, kept`)),
  `Neon: run step ${NN}'s migrations on step ${SHARED_FROM}'s ${SHOWN_SHARED_DB} and step ${SHARE_FROM}'s ${SHOWN_ENTERPRISE_DB} (they only add; those steps keep working)`,
  `Connector password: NOT changed (steps ${SHARED_FROM} and ${SHARE_FROM} keep working)`,
  `Hyperdrive: NO new config. HYPERDRIVE is step ${SHARED_FROM}'s, TENANT_DB_ENTERPRISE is step ${SHARE_FROM}'s, both unchanged`,
  "wrangler.jsonc: put the ids in place of the REPLACE_WITH_... placeholders",
] : [
  hasBranch ? `Neon branch ${names.branch}: already there, kept` : `Neon branch ${names.branch}: CREATE from ${names.parentBranch}`,
  SHARE_ENTERPRISE
    ? `.dev.vars.production: ${existsSync(PROD_VARS_FILE) ? "update" : "create"} DATABASE_URL for ${names.branch}; TENANT_DATABASE_URL_ENTERPRISE is step ${SHARE_FROM}'s (shared)`
    : `.dev.vars.production: ${existsSync(PROD_VARS_FILE) ? "update" : "create"} DATABASE_URL and TENANT_DATABASE_URL_ENTERPRISE for ${names.branch} (other lines from step ${PREV})`,
  ...d1Plan,
  kvExisting ? `KV ${names.kv}: already there, kept` : `KV ${names.kv}: CREATE`,
  ...queueNames.map((name) => (newQueues.includes(name) ? `Queue ${name}: CREATE` : `Queue ${name}: already there, kept`)),
  SHARE_ENTERPRISE
    ? `Neon: run the migrations on ${names.branch}/${SHARED_DB} and on step ${SHARE_FROM}'s ${ENTERPRISE_DB} (shared with step ${SHARE_FROM})`
    : `Neon ${names.branch}: run the migrations on ${SHARED_DB} and ${ENTERPRISE_DB}`,
  `Neon ${names.branch}: NEW password for stockroom_app (only this branch; earlier steps keep theirs)`,
  ...(Object.keys(names.hyperdrive) as (keyof typeof names.hyperdrive)[]).map((binding) =>
    SHARE_ENTERPRISE && binding === "TENANT_DB_ENTERPRISE"
      ? `Hyperdrive for TENANT_DB_ENTERPRISE: SHARE step ${SHARE_FROM}'s config (no new one, its password unchanged)`
      : newHyperdrives.includes(binding)
      ? `Hyperdrive ${names.hyperdrive[binding]}: CREATE, caching off`
      : `Hyperdrive ${names.hyperdrive[binding]}: already there, UPDATE to the new password`,
  ),
  "wrangler.jsonc: put the new ids in place of the REPLACE_WITH_... placeholders",
];
// Step 13 on: Workflows need nothing made here. `wrangler deploy` creates
// (or updates) each one wrangler.jsonc names, so the plan only says so.
const workflowNames = [...wranglerText.matchAll(/"workflows"\s*:\s*\[([\s\S]*?)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"name":\s*"([^"]+)"/g)].map((n) => n[1]!));
for (const name of workflowNames) plan.push(`Workflow ${name}: nothing to do now; \`npm run deploy\` creates it`);
console.log("Plan:");
for (const line of plan) console.log(`  - ${line}`);
console.log(`\nCounts now: Neon branches ${branches.length}/${NEON_BRANCH_LIMIT}, D1 ${d1List.length}/${D1_LIMIT}, Hyperdrive ${hyperdriveRows.length}/${HYPERDRIVE_LIMIT} (free plan)`);

// Free plan limits: stop before creating anything, so nothing is half done.
const full: string[] = [];
if (!SHARE_SHARED && !hasBranch && branches.length >= NEON_BRANCH_LIMIT) full.push(`Neon has ${branches.length} branches. Delete an old -dev branch (or a graded step's branch) in the Neon Console.`);
if (!SHARE_D1 && !d1Existing && d1List.length >= D1_LIMIT) full.push(`D1 has ${d1List.length} databases. Delete a graded step's learn-mcp-step-XX-auth (npx wrangler d1 delete <name>).`);
if (hyperdriveRows.length + newHyperdrives.length > HYPERDRIVE_LIMIT) {
  full.push(`Hyperdrive has ${hyperdriveRows.length} configs and needs ${newHyperdrives.length} more. Delete a graded step's configs (npx wrangler hyperdrive list, then npx wrangler hyperdrive delete <id>); that step's live server stops reaching Neon. If only one slot is free, run with --share-enterprise instead; with none, add --share-shared too (see the top of this script).`);
}
if (full.length > 0) stop(`a free plan limit is reached, so nothing was created:\n  - ${full.join("\n  - ")}`);

if (DRY_RUN) {
  console.log("\nDry run: nothing was changed.");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question("\nType y to do this, anything else to stop: ");
rl.close();
if (answer.trim().toLowerCase() !== "y") {
  console.log("Nothing was changed.");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 3. Do it, one resource at a time. Each part is skipped if already done, so
//    after a failure, fix the cause and run the script again.

/** Writes an id into wrangler.jsonc in place of its placeholder. */
function putId(placeholder: string, id: string, what: string): void {
  if (!needs(placeholder)) return;
  wranglerText = wranglerText.replace(placeholder, id);
  writeFileSync(WRANGLER_FILE, wranglerText);
  console.log(`  wrangler.jsonc: ${what} id written`);
}

console.log("\n1. Neon branch");
if (SHARE_SHARED) console.log(`  none: the databases are step ${SHARED_FROM}'s and step ${SHARE_FROM}'s`);
else if (!hasBranch) {
  neonctl(["branches", "create", "--project-id", PROJECT_ID, "--name", names.branch, "--parent", names.parentBranch, "--output", "json"]);
  console.log(`  created ${names.branch} from ${names.parentBranch}`);
}

console.log("2. .dev.vars.production");
const ownerString = (database: string) =>
  neonctl(["connection-string", names.branch, "--project-id", PROJECT_ID, "--role-name", OWNER_ROLE, "--database-name", database]).trim();
const base = existsSync(PROD_VARS_FILE) ? readFileSync(PROD_VARS_FILE, "utf8") : readFileSync(PREV_PROD_VARS_FILE, "utf8");
writeFileSync(
  PROD_VARS_FILE,
  setVars(base, {
    DATABASE_URL: SHARE_SHARED ? sharedSharedUrl! : ownerString(SHARED_DB),
    TENANT_DATABASE_URL_ENTERPRISE: SHARE_ENTERPRISE ? sharedEnterpriseUrl! : ownerString(ENTERPRISE_DB),
  }),
);
console.log(`  written (owner strings; not shown)${SHARE_ENTERPRISE ? `: enterprise database shared with step ${SHARE_FROM}` : ""}`);
const prodVars = readVars(PROD_VARS_FILE);

console.log("3. D1");
let d1Id = d1Existing?.uuid;
if (!d1Id) {
  wrangler(["d1", "create", names.d1, "--no-update-config"]);
  d1Id = (JSON.parse(wrangler(["d1", "list", "--json"])) as { uuid: string; name: string }[]).find((d) => d.name === names.d1)?.uuid;
  if (!d1Id) stop(`created ${names.d1} but couldn't read its id. Copy it from "npx wrangler d1 list" into wrangler.jsonc, then run this again.`);
  console.log(`  created ${names.d1}`);
}
putId(placeholders.d1, d1Id, "D1");
wrangler(["d1", "migrations", "apply", names.d1, "--remote"], { show: true });

console.log("4. KV");
let kvId = kvExisting?.id;
if (!kvId) {
  wrangler(["kv", "namespace", "create", names.kv, "--no-update-config"]);
  kvId = (JSON.parse(wrangler(["kv", "namespace", "list"])) as { id: string; title: string }[]).find((k) => k.title === names.kv)?.id;
  if (!kvId) stop(`created ${names.kv} but couldn't read its id. Copy it from "npx wrangler kv namespace list" into wrangler.jsonc, then run this again.`);
  console.log(`  created ${names.kv}`);
}
putId(placeholders.kv, kvId, "KV");

if (queueNames.length > 0) {
  console.log("4b. Queues");
  for (const name of newQueues) {
    wrangler(["queues", "create", name]);
    console.log(`  created ${name}`);
  }
  if (newQueues.length === 0) console.log("  all there already");
}

console.log("5. Neon migrations");
await migrateAll(tenantDatabases(prodVars as NodeJS.ProcessEnv));

console.log("6. Connector password");
// Shared or not, only THIS step's branch gets a new password.
// With --share-shared there is no branch of this step's own, so none changes.
let sharedApp: string | undefined;
let enterpriseApp: string | undefined;
if (SHARE_SHARED) console.log(`  not changed (the databases are older steps')`);
else {
  [sharedApp, enterpriseApp] = await setAppPassword(prodVars.DATABASE_URL!, SHARE_ENTERPRISE ? [] : [ENTERPRISE_DB]);
  console.log(`  new password set for stockroom_app on ${names.branch} (not shown)`);
}

console.log("7. Hyperdrive");
const appStrings = { HYPERDRIVE: sharedApp!, TENANT_DB_ENTERPRISE: enterpriseApp! };
for (const binding of Object.keys(names.hyperdrive) as (keyof typeof names.hyperdrive)[]) {
  const name = names.hyperdrive[binding];
  if (sharedBinding(binding)) {
    const from = binding === "HYPERDRIVE" ? SHARED_FROM : SHARE_FROM;
    putId(placeholders[binding], binding === "HYPERDRIVE" ? sharedSharedHyperdrive! : sharedEnterpriseHyperdrive!, `Hyperdrive ${binding} (step ${from}'s, shared)`);
    console.log(`  ${binding}: sharing step ${from}'s config, left unchanged`);
    continue;
  }
  const known = needs(placeholders[binding]) ? hyperdriveIdFor(name) : undefined;
  // The id already in wrangler.jsonc, if this script (or you) put it there.
  const inConfig = needs(placeholders[binding]) ? undefined : findHyperdriveIdInConfig(binding);
  const id = known ?? inConfig;
  if (id) {
    wrangler(["hyperdrive", "update", id, `--connection-string=${appStrings[binding]}`]);
    console.log(`  ${name}: updated to the new password`);
    putId(placeholders[binding], id, `Hyperdrive ${binding}`);
  } else {
    const out = wrangler(["hyperdrive", "create", name, "--caching-disabled", "--no-update-config", `--connection-string=${appStrings[binding]}`]);
    const created = /"id":\s*"([0-9a-f]{32})"/.exec(out)?.[1] ?? /\b([0-9a-f]{32})\b/.exec(out)?.[1];
    if (!created) stop(`created ${name} but couldn't read its id. Copy it from "npx wrangler hyperdrive list" into wrangler.jsonc.`);
    console.log(`  ${name}: created, caching off`);
    putId(placeholders[binding], created, `Hyperdrive ${binding}`);
  }
}

/** The Hyperdrive id wrangler.jsonc already has for a binding. */
function findHyperdriveIdInConfig(binding: string): string | undefined {
  const match = new RegExp(`"binding":\\s*"${binding}",\\s*"id":\\s*"([0-9a-f]{32})"`).exec(wranglerText);
  return match?.[1];
}

console.log(`
Done.${SHARE_D1 ? ` Sign-in is shared with step ${D1_FROM} (${names.d1}).` : ""} ${SHARE_SHARED ? `Step ${NN} has its own ${SHARE_D1 ? "" : "D1, "}KV and queues; its shared database and config are step ${SHARED_FROM}'s and its enterprise ones step ${SHARE_FROM}'s (now with step ${NN}'s migrations, which only add).` : SHARE_ENTERPRISE ? `Step ${NN} has its own branch, ${SHARE_D1 ? "" : "D1, "}KV and shared-database Hyperdrive; its enterprise company uses step ${SHARE_FROM}'s database and config (now with step ${NN}'s migrations, which only add).` : `Step ${NN} has its own branch, databases and configs; step ${PREV} was not touched.`}
Next, by hand:
  1. npm test                                   (runs on step-08-dev, as before)
  2. npx wrangler secret put BETTER_AUTH_SECRET (${SHARE_D1 ? `the SAME value as step ${D1_FROM}'s: the shared D1's signing keys are encrypted with it` : "any new long random value"})
  3. npm run deploy
  4. Connect in Claude and ChatGPT, then seed (and embed) each company as in NOTES.md.`);
