// npm run evals (step 17): does the model pick the right tool?
//
// Two parts, both against the DEPLOYED server (EVAL_MCP_URL), signed in with
// a read-only token (scripts/eval-token.ts):
//
// 1. CHOICE-ONLY (all 30 prompts). Reads the server's tools/list, gives those
//    exact tool definitions to the Claude API, sends each prompt, and scores
//    the FIRST tool call the model asks for: tool and arguments. Nothing is
//    run, so write tools (create_order, remove_member...) are safe to test.
// 2. CONNECTOR RUN (the prompts marked connector_run, read-only tools only).
//    Attaches the server through the Claude API's MCP connector, so Anthropic
//    calls it and the tools REALLY run, like in claude.ai. Only read-only
//    tools are switched on in the toolset, and the token can only read, so
//    nothing can change. The connector returns no widgets: those are checked
//    in the manual pass (evals/manual-pass.md).
//
// Results go to evals/results/ as Markdown tables (commit them).
//
// Needs in .dev.vars (git-ignored): ANTHROPIC_API_KEY (or `ant auth login`),
// EVAL_MCP_URL, EVAL_EMAIL, EVAL_PASSWORD, and EVAL_ORG_ID if that account is
// in several companies. Optional: EVAL_MODEL (default claude-opus-5-5).
// It costs a little per run (see NOTES.md, "Evals"); --choice-only or
// --connector-only runs one part, --only=E01,E04 runs some prompts.
//
// Step 18: --min-pass=0.9 turns the run into a release GATE (npm run
// evals:gate, and CI before the production approval): it passes when each
// part's pass rate is at least that share, instead of needing every prompt.
// 0.9 is step 17's accepted result (27/30 choice-only, 9/9 connector), so the
// gate fails only when the pass rate DROPS below what was accepted.
//
//   npm run evals
//   npm run evals -- --choice-only --only=E21,E25

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { asClaudeTools, checkEvalSet, EvalSetSchema, passed, resultsMarkdown, scoreChoice, type Eval, type ListedTool, type ResultRow, type Scored, type ToolCall } from "./evals-lib.ts";
import { evalToken } from "./eval-token.ts";

const STEP_DIR = path.join(import.meta.dirname, "..");
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const PROTOCOL_VERSION = "2026-07-28";
const args = process.argv.slice(2);
const onlyArg = args.find((a) => a.startsWith("--only="));
// Step 19: --set=dashboard-intents runs evals/dashboard-intents.json instead.
const setArg = args.find((a) => a.startsWith("--set="));
const SET_NAME = setArg ? setArg.slice("--set=".length) : "tool-choice";
if (!/^[a-z-]+$/.test(SET_NAME)) {
  console.error("--set takes the name of a file in evals/, like --set=dashboard-intents.");
  process.exit(2);
}
const only = onlyArg ? new Set(onlyArg.slice("--only=".length).split(",")) : null;
const runChoice = !args.includes("--connector-only");
const runConnector = !args.includes("--choice-only");
const minPassArg = args.find((a) => a.startsWith("--min-pass="));
const minPass = minPassArg === undefined ? null : Number(minPassArg.slice("--min-pass=".length));
if (minPass !== null && !(minPass > 0 && minPass <= 1)) {
  console.error("--min-pass takes a share between 0 and 1, like --min-pass=0.9.");
  process.exit(2);
}

/** Did this part fail? With --min-pass, only if its pass rate is below the bar. */
function partFailed(rows: ResultRow[]): boolean {
  const ok = rows.filter((r) => passed(r.verdict)).length;
  if (minPass === null) return ok < rows.length;
  const rate = rows.length === 0 ? 1 : ok / rows.length;
  console.log(`Gate: ${ok}/${rows.length} = ${(rate * 100).toFixed(0)}% (needs ${(minPass * 100).toFixed(0)}%) ${rate >= minPass ? "PASS" : "FAIL"}`);
  return rate < minPass;
}

function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} in .dev.vars (see .dev.vars.example, "Evals").`);
    process.exit(1);
  }
  return value;
}

/** tools/list from the deployed server, as a 2026-07-28 client asks for it. */
async function listTools(mcpUrl: string, token: string): Promise<ListedTool[]> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
        },
      },
    }),
  });
  const text = await res.text();
  // The answer may be JSON or a short SSE stream.
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).at(-1)
    : text;
  const body = JSON.parse(json ?? "null") as { result?: { tools: ListedTool[] }; error?: { message: string } };
  if (!res.ok || !body?.result) throw new Error(`tools/list failed (HTTP ${res.status}): ${body?.error?.message ?? text.slice(0, 200)}`);
  return body.result.tools;
}

function systemPrompt(e: Eval, today: string): string {
  const who = e.persona === "manager" ? "Stockroom's sales manager, an admin of their company" : "a member of Stockroom's sales staff (not an admin)";
  return (
    `You are an AI assistant connected to Stockroom's sales MCP server. Today is ${today}. ` +
    `The user is ${who}. Use the server's tools to help them.`
  );
}

/** The API's typed errors, most specific first, as one short line. */
function apiErrorText(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return "API key or sign-in refused";
  if (error instanceof Anthropic.RateLimitError) return "rate limited";
  if (error instanceof Anthropic.BadRequestError) return `bad request: ${error.message.slice(0, 160)}`;
  if (error instanceof Anthropic.APIError) return `API error ${error.status}: ${error.message.slice(0, 160)}`;
  return (error as Error).message.slice(0, 160);
}

/** Scores one answer: refusals first, then the tool calls it holds. */
function scoreResponse(e: Eval, response: Anthropic.Beta.BetaMessage, calls: ToolCall[]): Scored {
  if (response.stop_reason === "refusal") return { verdict: "refused", detail: `refused (${response.stop_details?.category ?? "no category"})` };
  return scoreChoice(e, calls);
}

const client = new Anthropic();

async function choiceOnly(evals: Eval[], tools: ListedTool[], today: string): Promise<ResultRow[]> {
  const defs = asClaudeTools(tools);
  // The tool definitions are the same for every prompt: cache them, so
  // prompts after the first pay about a tenth for that part.
  const cached = defs.map((d, i) => (i === defs.length - 1 ? { ...d, cache_control: { type: "ephemeral" as const } } : d));
  const rows: ResultRow[] = [];
  for (const e of evals) {
    let scored: Scored;
    let model = MODEL;
    try {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 8000,
        // Server-side fallback: if the model declines, the API retries on a
        // fallback model. The Model column says which one answered.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: systemPrompt(e, today),
        tools: cached,
        tool_choice: { type: "auto" },
        messages: [{ role: "user", content: e.prompt }],
      });
      model = response.model;
      const calls = response.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input }));
      scored = scoreResponse(e, response, calls);
    } catch (error) {
      scored = { verdict: "api_error", detail: apiErrorText(error) };
    }
    console.log(`${e.id} ${scored.verdict.padEnd(10)} ${scored.detail}`);
    rows.push({ id: e.id, persona: e.persona, expected: e.expected_tool, ...scored, model });
  }
  return rows;
}

async function connectorRun(evals: Eval[], tools: ListedTool[], mcpUrl: string, token: string, today: string): Promise<ResultRow[]> {
  // Allow-list: only read-only tools are switched on in the toolset.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const rows: ResultRow[] = [];
  for (const e of evals) {
    let scored: Scored;
    let model = MODEL;
    try {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: systemPrompt(e, today),
        mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: token }],
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: "stockroom",
            default_config: { enabled: false },
            configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
          },
        ],
        messages: [{ role: "user", content: e.prompt }],
      });
      model = response.model;
      const calls = response.content.filter((b) => b.type === "mcp_tool_use").map((b) => ({ name: b.name, input: b.input }));
      const results = response.content.filter((b) => b.type === "mcp_tool_result");
      scored = scoreResponse(e, response, calls);
      // A tool that answered with an error is worth knowing even when the choice was right.
      const failed = results.filter((r) => r.is_error).length;
      if (failed > 0) scored = { ...scored, detail: `${scored.detail}; ${failed} tool result(s) were errors` };
    } catch (error) {
      scored = { verdict: "api_error", detail: apiErrorText(error) };
    }
    console.log(`${e.id} ${scored.verdict.padEnd(10)} ${scored.detail}`);
    rows.push({ id: e.id, persona: e.persona, expected: e.expected_tool, ...scored, model });
  }
  return rows;
}

async function main() {
  const set = EvalSetSchema.parse(JSON.parse(readFileSync(path.join(STEP_DIR, "evals", `${SET_NAME}.json`), "utf8")));
  const mcpUrl = need("EVAL_MCP_URL");
  const token = await evalToken(mcpUrl, need("EVAL_EMAIL"), need("EVAL_PASSWORD"), process.env.EVAL_ORG_ID);
  const tools = await listTools(mcpUrl, token);
  const problems = checkEvalSet(set, tools);
  if (problems.length > 0) {
    console.error(`The eval set doesn't match the server's tools:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  const picked = set.prompts.filter((e) => !only || only.has(e.id));
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const outDir = path.join(STEP_DIR, "evals", "results");
  mkdirSync(outDir, { recursive: true });
  const meta = { Server: mcpUrl, Model: MODEL, Run: new Date().toISOString(), Tools: String(tools.length) };
  let failed = false;

  if (runChoice) {
    console.log(`Choice-only: ${picked.length} prompt(s), ${tools.length} tools, ${MODEL}`);
    const rows = await choiceOnly(picked, tools, set.today);
    const file = path.join(outDir, `${stamp}-choice-only.md`);
    writeFileSync(file, resultsMarkdown("Eval results: choice-only (Claude API, nothing run)", rows, meta));
    console.log(`Wrote ${path.relative(STEP_DIR, file)}: ${rows.filter((r) => passed(r.verdict)).length}/${rows.length} passed`);
    failed ||= partFailed(rows);
  }
  if (runConnector) {
    const subset = picked.filter((e) => e.connector_run);
    console.log(`Connector run: ${subset.length} read-only prompt(s) with ${mcpUrl} attached`);
    const rows = await connectorRun(subset, tools, mcpUrl, token, set.today);
    const file = path.join(outDir, `${stamp}-connector.md`);
    writeFileSync(file, resultsMarkdown("Eval results: MCP connector run (tools really ran, read-only)", rows, meta));
    console.log(`Wrote ${path.relative(STEP_DIR, file)}: ${rows.filter((r) => passed(r.verdict)).length}/${rows.length} passed`);
    failed ||= partFailed(rows);
  }
  // A failing eval is a finding, not a crash: exit 1 so a script can notice.
  process.exit(failed ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(`Evals stopped: ${(error as Error).message}`);
  process.exit(2);
});
