// The eval set's shape and scoring (step 17). Pure functions, no files and
// no network, so the Workers-runtime tests (test/evals/eval-set.test.ts) can
// check the same code `npm run evals` (scripts/run-evals.ts) uses.
//
// One eval = one realistic prompt + the tool a good answer starts with, the
// arguments that tool must get, and the widget it shows. A choice passes when
// the model's FIRST tool call is the expected tool (or one listed in
// also_acceptable, which the results mark as "alt" so overlaps stay visible)
// and every expected argument matches.

import { z } from "zod";

export const EvalSchema = z.object({
  id: z.string().regex(/^[A-Z]\d{2}$/), // E01 (step 17), D01 (step 19 dashboard intents)
  persona: z.enum(["manager", "staff"]),
  prompt: z.string().min(5).max(2000),
  expected_tool: z.string().min(1),
  /** Arguments that must be there with exactly this value (strings: case and spaces ignored). */
  expected_args: z.record(z.string(), z.unknown()),
  /** Arguments that must be there, with any value (a search question, a CSV). */
  args_present: z.array(z.string()),
  /** Other tools that are a reasonable first call too: counted as "alt", a pass that flags an overlap. */
  also_acceptable: z.array(z.string()),
  /** The ui:// widget the expected tool shows, or null. Checked in the manual pass. */
  expected_widget: z.string().startsWith("ui://").nullable(),
  /** In the short MCP connector run (read-only tools only). */
  connector_run: z.boolean(),
  note: z.string().optional(),
});
export type Eval = z.infer<typeof EvalSchema>;

export const EvalSetSchema = z.object({
  description: z.string(),
  /** The date the prompts assume ("this year", "yesterday"), given to the model. */
  today: z.iso.date(),
  // 30 in step 17's tool-choice set, 20 in step 19's dashboard intents (each test checks its own count).
  prompts: z.array(EvalSchema).min(20).max(30),
});
export type EvalSet = z.infer<typeof EvalSetSchema>;

/** One tool as tools/list returns it (only the fields the evals need). */
export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

/** A tool call the model made (a tool_use or mcp_tool_use block). */
export interface ToolCall {
  name: string;
  input: unknown;
}

export type Verdict = "pass" | "alt" | "wrong_tool" | "wrong_args" | "no_tool" | "refused" | "api_error";

export interface Scored {
  verdict: Verdict;
  /** What the model did, in a few words, for the results table. */
  detail: string;
}

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : JSON.stringify(v));

/** Scores the model's first tool call against one eval. */
export function scoreChoice(e: Eval, calls: ToolCall[]): Scored {
  const first = calls[0];
  if (!first) return { verdict: "no_tool", detail: "answered without calling a tool" };
  const called = `${first.name}(${JSON.stringify(first.input).slice(0, 160)})`;
  if (first.name !== e.expected_tool) {
    return e.also_acceptable.includes(first.name) ? { verdict: "alt", detail: called } : { verdict: "wrong_tool", detail: called };
  }
  const input = (first.input ?? {}) as Record<string, unknown>;
  for (const [key, want] of Object.entries(e.expected_args)) {
    if (!(key in input)) return { verdict: "wrong_args", detail: `${called}: no ${key}` };
    if (norm(input[key]) !== norm(want)) return { verdict: "wrong_args", detail: `${called}: ${key} should be ${JSON.stringify(want)}` };
  }
  for (const key of e.args_present) {
    if (input[key] === undefined || input[key] === "") return { verdict: "wrong_args", detail: `${called}: no ${key}` };
  }
  return { verdict: "pass", detail: called };
}

/** True when the verdict counts as a pass in the totals. */
export const passed = (v: Verdict) => v === "pass" || v === "alt";

/**
 * The server's tools as Claude API tool definitions. Only name, description
 * and input schema go over: exactly what a client shows the model. The
 * "$schema" key is dropped (the API doesn't need it).
 */
export function asClaudeTools(tools: ListedTool[]): Array<{ name: string; description: string; input_schema: { type: "object"; [k: string]: unknown } }> {
  return tools.map((t) => {
    const { $schema: _drop, ...schema } = t.inputSchema;
    return { name: t.name, description: t.description ?? "", input_schema: { ...schema, type: "object" as const } };
  });
}

/** Problems with the eval set against the server's real tools (empty = fine). */
export function checkEvalSet(set: EvalSet, tools: ListedTool[]): string[] {
  const problems: string[] = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ids = new Set<string>();
  for (const e of set.prompts) {
    if (ids.has(e.id)) problems.push(`${e.id}: duplicate id`);
    ids.add(e.id);
    const tool = byName.get(e.expected_tool);
    if (!tool) {
      problems.push(`${e.id}: no tool named ${e.expected_tool}`);
      continue;
    }
    for (const alt of e.also_acceptable) if (!byName.has(alt)) problems.push(`${e.id}: no tool named ${alt}`);
    const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    for (const key of [...Object.keys(e.expected_args), ...e.args_present]) {
      if (!(key in props)) problems.push(`${e.id}: ${e.expected_tool} has no argument ${key}`);
    }
    const widget = tool._meta?.ui?.resourceUri ?? null;
    if (widget !== e.expected_widget) problems.push(`${e.id}: ${e.expected_tool} shows ${widget ?? "no widget"}, not ${e.expected_widget ?? "no widget"}`);
    // The connector run really RUNS the tools, so only read-only ones.
    if (e.connector_run && tool.annotations?.readOnlyHint !== true) problems.push(`${e.id}: ${e.expected_tool} writes, so it can't be in the connector run`);
  }
  return problems;
}

export interface ResultRow {
  id: string;
  persona: string;
  expected: string;
  verdict: Verdict;
  detail: string;
  model: string;
}

/** A Markdown results table with totals, for evals/results/. */
export function resultsMarkdown(title: string, rows: ResultRow[], meta: Record<string, string>): string {
  const total = rows.length;
  const pass = rows.filter((r) => r.verdict === "pass").length;
  const alt = rows.filter((r) => r.verdict === "alt").length;
  const lines = [
    `# ${title}`,
    "",
    ...Object.entries(meta).map(([k, v]) => `- **${k}:** ${v}`),
    `- **Result:** ${pass + alt} of ${total} passed (${pass} expected tool, ${alt} another acceptable tool)`,
    "",
    "| Id | Who | Expected | Verdict | What the model did | Model |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.id} | ${r.persona} | \`${r.expected}\` | ${r.verdict} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${r.model} |`),
    "",
  ];
  return lines.join("\n");
}
