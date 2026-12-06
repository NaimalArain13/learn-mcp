// Measures retrieval with the fixed question set in evals/retrieval.json
// (book lesson 19.16).
//
//   npm run eval:retrieval                   bge-m3 on Workers AI (the measured run)
//   npm run eval:retrieval -- --embedder test    the offline test embedder
//   npm run eval:retrieval:ci                the test embedder, failing on a drop (CI)
//
// Options:
//   --check            compare with evals/baseline.json and exit 1 if any number dropped
//   --update-baseline  write this run's numbers as the new baseline (do it on purpose,
//                      after a change you meant, and say why in NOTES.md)
//   --sweep            also show the numbers at other thresholds, to tune them
//
// It uses DATABASE_URL (the OWNER role on your dev branch, or the CI
// database), with every migration applied. Everything happens inside ONE
// transaction that is rolled back at the end: two made-up companies get the
// policies from db/policies/, the demo company's products get embeddings,
// the questions are asked through the same queries the tools run
// (src/policies.ts), and then nothing is kept.
//
// What it reports:
// - found in top 3: answerable questions whose expected document and line is
//   among the passages returned (after the threshold);
// - abstained correctly: "abstain" questions that returned nothing;
// - false abstentions: answerable questions that returned nothing.
// - products, both ways: search by meaning only, and hybrid (meaning plus
//   codes by words), so the numbers decide which mode find_products uses.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Embedder } from "../src/embedding.ts";
import { THRESHOLDS, findProducts, searchPolicies, type PolicyHit } from "../src/policies.ts";
import { embedProducts, loadPolicies } from "./embed.ts";
import { scriptEmbedder } from "./embedders.ts";

const EVALS = path.join(import.meta.dirname, "..", "evals");
const DEMO_COMPANY = "org_demo_stockroom";

type Expect = { document: string; line: number } | "abstain";
interface QuestionSet {
  policies: Record<string, { q: string; expect: Expect }[]>;
  products: { q: string; kind: "meaning" | "code"; expect: string }[];
}

export interface Scores {
  policies: { found_in_top3: number; answerable: number; abstained_correctly: number; should_abstain: number; false_abstentions: number };
  products: { meaning_only: number; hybrid: number; questions: number };
}

interface PolicyRun {
  company: string;
  q: string;
  expect: Expect;
  /** The three nearest passages, before any threshold. */
  raw: PolicyHit[];
}

/** Scores the policy questions at a threshold, from the raw nearest passages. */
export function scorePolicies(runs: PolicyRun[], threshold: number): Scores["policies"] {
  const s = { found_in_top3: 0, answerable: 0, abstained_correctly: 0, should_abstain: 0, false_abstentions: 0 };
  for (const run of runs) {
    const kept = run.raw.filter((p) => p.similarity >= threshold);
    if (run.expect === "abstain") {
      s.should_abstain++;
      if (kept.length === 0) s.abstained_correctly++;
    } else {
      s.answerable++;
      const want = run.expect;
      if (kept.some((p) => p.document_id === want.document && p.line === want.line)) s.found_in_top3++;
      if (kept.length === 0) s.false_abstentions++;
    }
  }
  return s;
}

export async function runEval(databaseUrl: string, embedder: Embedder, log: (line: string) => void, sweep = false): Promise<Scores> {
  const set = JSON.parse(await readFile(path.join(EVALS, "retrieval.json"), "utf8")) as QuestionSet;
  const threshold = THRESHOLDS[embedder.model];
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query("BEGIN");
  try {
    const setCompany = (orgId: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    // Policies: each folder becomes a made-up company, then its questions.
    const runs: PolicyRun[] = [];
    for (const [folder, questions] of Object.entries(set.policies)) {
      const orgId = `org_eval_${folder.replaceAll("-", "_")}`;
      await setCompany(orgId);
      await loadPolicies(client, orgId, folder, embedder, () => {});
      const vectors = await embedder.embed(questions.map((q) => q.q));
      for (const [i, question] of questions.entries()) {
        const { passages } = await searchPolicies(client, orgId, vectors[i]!, embedder.model, -1);
        runs.push({ company: folder, ...question, raw: passages });
      }
    }

    // Products: the demo company's catalog, both ways.
    await setCompany(DEMO_COMPANY);
    await embedProducts(client, DEMO_COMPANY, embedder);
    const productVectors = await embedder.embed(set.products.map((p) => p.q));
    const products = { meaning_only: 0, hybrid: 0, questions: set.products.length };
    log(`\nProducts (demo company), threshold ${threshold.products}:`);
    for (const [i, question] of set.products.entries()) {
      const results: Record<"meaning" | "hybrid", string[]> = { meaning: [], hybrid: [] };
      for (const mode of ["meaning", "hybrid"] as const) {
        const hits = await findProducts(client, DEMO_COMPANY, question.q, productVectors[i]!, embedder.model, 3, mode);
        results[mode] = hits.map((h) => h.name);
        const ok = question.expect === "abstain" ? hits.length === 0 : results[mode].includes(question.expect);
        if (ok) products[mode === "meaning" ? "meaning_only" : "hybrid"]++;
      }
      const show = (names: string[]) => (names.length ? names.join(", ") : "(abstained)");
      log(`  [${question.kind}] "${question.q}" -> expect ${question.expect}\n      meaning: ${show(results.meaning)}\n      hybrid:  ${show(results.hybrid)}`);
    }

    log(`\nPolicies, threshold ${threshold.policies}:`);
    for (const run of runs) {
      const kept = run.raw.filter((p) => p.similarity >= threshold.policies);
      const want = run.expect === "abstain" ? "abstain" : `${run.expect.document} line ${run.expect.line}`;
      const got = kept.length ? kept.map((p) => `${p.document_id}:${p.line} (${p.similarity.toFixed(3)})`).join(", ") : `(abstained; best ${run.raw[0]?.similarity.toFixed(3) ?? "none"})`;
      log(`  [${run.company}] "${run.q}"\n      expect ${want}; got ${got}`);
    }

    if (sweep) {
      log("\nThreshold sweep (policies): threshold | found in top 3 | abstained correctly | false abstentions");
      for (let t = 0.2; t <= 0.801; t += 0.05) {
        const s = scorePolicies(runs, t);
        log(`  ${t.toFixed(2)} | ${s.found_in_top3}/${s.answerable} | ${s.abstained_correctly}/${s.should_abstain} | ${s.false_abstentions}`);
      }
    }
    return { policies: scorePolicies(runs, threshold.policies), products };
  } finally {
    // Nothing from the eval is kept.
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** Every number in `now` that is lower than in `baseline`. */
export function drops(baseline: Scores, now: Scores): string[] {
  const out: string[] = [];
  const check = (name: string, before: number, after: number) => {
    if (after < before) out.push(`${name}: ${before} -> ${after}`);
  };
  check("policies found in top 3", baseline.policies.found_in_top3, now.policies.found_in_top3);
  check("policies abstained correctly", baseline.policies.abstained_correctly, now.policies.abstained_correctly);
  check("products (hybrid)", baseline.products.hybrid, now.products.hybrid);
  // Fewer false abstentions is better, so a RISE is the drop here.
  if (now.policies.false_abstentions > baseline.policies.false_abstentions) {
    out.push(`policies false abstentions: ${baseline.policies.false_abstentions} -> ${now.policies.false_abstentions}`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const embedderArg = args.includes("--embedder") ? args[args.indexOf("--embedder") + 1] : undefined;
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Put your dev branch's OWNER string in .dev.vars (the eval keeps nothing: it rolls everything back).");
    process.exit(1);
  }
  const main = async () => {
    const embedder = scriptEmbedder(embedderArg ?? process.env.EMBEDDER);
    console.log(`Retrieval eval with ${embedder.model}`);
    const scores = await runEval(url, embedder, console.log, args.includes("--sweep"));
    const p = scores.policies;
    console.log(
      `\nRESULT (${embedder.model})\n` +
        `  policies: found in top 3 ${p.found_in_top3}/${p.answerable}, abstained correctly ${p.abstained_correctly}/${p.should_abstain}, false abstentions ${p.false_abstentions}\n` +
        `  products: meaning only ${scores.products.meaning_only}/${scores.products.questions}, hybrid ${scores.products.hybrid}/${scores.products.questions}`,
    );
    const baselineFile = path.join(EVALS, "baseline.json");
    const baselines = JSON.parse(await readFile(baselineFile, "utf8").catch(() => "{}")) as Record<string, Scores>;
    if (args.includes("--update-baseline")) {
      baselines[embedder.model] = scores;
      await writeFile(baselineFile, JSON.stringify(baselines, null, 2) + "\n");
      console.log(`Baseline for ${embedder.model} written to evals/baseline.json.`);
    }
    if (args.includes("--check")) {
      const baseline = baselines[embedder.model];
      if (!baseline) throw new Error(`No baseline for ${embedder.model} in evals/baseline.json. Run with --update-baseline once, on purpose.`);
      const dropped = drops(baseline, scores);
      if (dropped.length) {
        console.error(`\nFAIL: retrieval got worse than the baseline:\n  ${dropped.join("\n  ")}`);
        process.exit(1);
      }
      console.log("\nPASS: no number dropped below the baseline.");
    }
  };
  main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
