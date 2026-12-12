// Skills over MCP (step 10): the know-how that goes with the tools.
//
// The server offers two skills through the Skills extension
// (io.modelcontextprotocol/skills), which MCP SDK v2 ships as
// @modelcontextprotocol/server/ext/skills:
//
// - monthly-sales-review (shared): the same playbook for every company, from
//   the versioned folder skills/monthly-sales-review/ next to this code. It
//   holds no company's data and only names company-scoped tools.
// - company-playbook (per company): built on every request for the CALLER's
//   company from its row in company_playbook (src/playbook.ts), using the
//   tenant context from the verified token. There is no company id in its
//   URI or in any input, so no request can name another company's playbook.
//
// What the SDK does for us: the skills/list and skills/get methods, serving
// the files through resources/read (the skill:// resource template), the
// SHA-256 digests and sizes of every file (skillEntry), the checks on names
// and frontmatter, and declaring the extension in the server's capabilities.
//
// What we still decide:
// - which skills this caller may see (the SkillSource below is built per
//   request with the caller's tenant), and
// - the cache scope: "private" with no time to live, because the list and
//   the playbook depend on who is asking, so no shared cache may ever hand
//   one company's answer to another.
//
// Approval: the extension has no version field. A client knows a skill
// changed because a file's digest changed. The playbook's text includes its
// data and revision, so every saved change gives new digests, and a client
// that approved the old playbook sees new content and asks again.

import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { TenantContext } from "./tenant.js";
import { getPlaybook, type Playbook } from "./playbook.js";
// The skill files, bundled as text: "?raw" makes Vite import each one as a string.
import reviewSkill from "../skills/monthly-sales-review/SKILL.md?raw";
import reviewScreens from "../skills/monthly-sales-review/references/choosing-screens.md?raw";
import playbookTemplate from "../skills/company-playbook/TEMPLATE.md?raw";

/** Every skill URI starts with this: skill://stockroom/<skill>/<file>. */
export const SKILLS_BASE_URI = "skill://stockroom/";

/** The two skills, by name. */
export const SKILL_NAMES = ["monthly-sales-review", "company-playbook"] as const;

/** The SKILL.md URI of a skill. */
export const skillUri = (name: (typeof SKILL_NAMES)[number]) => `${SKILLS_BASE_URI}${name}/SKILL.md`;

/** The shared skill's files, keyed by their path inside the skill's folder. */
const REVIEW_FILES: Record<string, string> = {
  "SKILL.md": reviewSkill,
  "references/choosing-screens.md": reviewScreens,
};

/**
 * The company's data as a fenced JSON block: quoted data, never prose the
 * model could read as part of the instructions. The tool's schema forbids
 * backticks and line breaks in every line, so a line can't close the fence.
 */
export function playbookData(playbook: Playbook): string {
  const data = {
    sales_targets: playbook.sales_targets,
    product_terms: playbook.product_terms,
    sign_off_steps: playbook.sign_off_steps,
  };
  const empty = data.sales_targets.length + data.product_terms.length + data.sign_off_steps.length === 0;
  const note = empty ? "No playbook has been set for this company yet. A company admin can set one with update_company_playbook.\n\n" : "";
  return `${note}\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

/** The company-playbook SKILL.md for one company: the fixed template with its data filled in. */
export function renderPlaybook(playbook: Playbook): string {
  return playbookTemplate
    .replace("{{revision}}", String(playbook.revision))
    .replace("{{updated_at}}", playbook.updated_at ?? "never")
    .replace("{{data}}", () => playbookData(playbook));
}

/**
 * The skills one caller may see, built per request from their tenant
 * context. Nothing here reads a company from the request: the tenant was
 * resolved from the verified token before the server was built.
 */
export function companySkills(tenant: TenantContext): SkillSource {
  // Built once per request, and only when a skills call needs it.
  let entries: Promise<{ skills: Skill[]; files: Map<string, string> }> | undefined;
  const load = () =>
    (entries ??= (async () => {
      const playbookFiles = { "SKILL.md": renderPlaybook(await getPlaybook(tenant)) };
      const skills = [
        await skillEntry("monthly-sales-review", REVIEW_FILES, { baseUri: SKILLS_BASE_URI }),
        await skillEntry("company-playbook", playbookFiles, { baseUri: SKILLS_BASE_URI }),
      ];
      const files = new Map<string, string>();
      for (const [path, text] of Object.entries(REVIEW_FILES)) files.set(`${SKILLS_BASE_URI}monthly-sales-review/${path}`, text);
      for (const [path, text] of Object.entries(playbookFiles)) files.set(`${SKILLS_BASE_URI}company-playbook/${path}`, text);
      return { skills, files };
    })());

  return {
    async list() {
      return { skills: (await load()).skills };
    },
    async get(uri) {
      return (await load()).skills.find((s) => s.uri === uri);
    },
    async read(uri) {
      // Only the files listed above. Any other URI (a guessed one with
      // another company's id in it, say) is "not found", the same answer
      // as for a file that never existed.
      const text = (await load()).files.get(uri);
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/**
 * The Skills extension for one request. attach() it to the request's server
 * before it connects. Private and never cached, because what it lists
 * depends on the caller.
 */
export function skillsFor(tenant: TenantContext): SkillsExtension {
  return new SkillsExtension({
    source: companySkills(tenant),
    baseUri: SKILLS_BASE_URI,
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    // Our own skills must always be valid: fail loudly rather than drop one.
    strict: true,
  });
}
