// Step 17: the eval set (evals/tool-choice.json) checked against this
// server's REAL tools/list, so a renamed tool, a removed argument or a moved
// widget breaks this test before it quietly breaks the evals. Also the
// scoring that `npm run evals` uses (scripts/evals-lib.ts).
import { beforeAll, describe, expect, it } from "vitest";
import { asClaudeTools, checkEvalSet, EvalSetSchema, resultsMarkdown, scoreChoice, type EvalSet, type ListedTool } from "../../scripts/evals-lib.ts";
import { signUpAndConnect } from "../helpers.js";

const files = import.meta.glob("../../evals/tool-choice.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const set: EvalSet = EvalSetSchema.parse(JSON.parse(Object.values(files)[0]!));

describe("the eval set", () => {
  let tools: ListedTool[];
  beforeAll(async () => {
    const user = await signUpAndConnect("EvalChecker");
    tools = (await user.rpc("tools/list", {})).result.tools;
  });

  it("has 30 prompts from managers and staff, with unique ids", () => {
    expect(set.prompts).toHaveLength(30);
    expect(new Set(set.prompts.map((e) => e.id)).size).toBe(30);
    expect(set.prompts.some((e) => e.persona === "manager")).toBe(true);
    expect(set.prompts.some((e) => e.persona === "staff")).toBe(true);
  });

  it("names only real tools, real arguments and the widget each tool really shows; the connector run is read-only", () => {
    expect(checkEvalSet(set, tools)).toEqual([]);
  });

  it("covers most of the tool set (the rest are listed in evals/README.md)", () => {
    const covered = new Set(set.prompts.map((e) => e.expected_tool));
    expect(covered.size).toBeGreaterThanOrEqual(25);
  });

  it("turns every tool into a Claude API tool definition with an object schema", () => {
    const defs = asClaudeTools(tools);
    expect(defs).toHaveLength(tools.length);
    for (const d of defs) {
      expect(d.input_schema.type).toBe("object");
      expect(d.input_schema).not.toHaveProperty("$schema");
      expect(d.description.length).toBeGreaterThan(20);
    }
  });
});

describe("scoring a choice", () => {
  const e = set.prompts.find((p) => p.id === "E04")!; // list_orders for Karachi Foods, September 2026
  const alt = set.prompts.find((p) => p.id === "E21")!; // list_recent_events, list_orders also fine

  it("passes the expected tool with matching arguments (case and spaces ignored)", () => {
    expect(scoreChoice(e, [{ name: "list_orders", input: { customer: "karachi  foods", from: "2026-09-01", to: "2026-09-30" } }]).verdict).toBe("pass");
  });

  it("fails a wrong tool, a missing or wrong argument, and no tool at all", () => {
    expect(scoreChoice(e, [{ name: "get_sales_summary", input: {} }]).verdict).toBe("wrong_tool");
    expect(scoreChoice(e, [{ name: "list_orders", input: { customer: "Karachi Foods" } }]).verdict).toBe("wrong_args");
    expect(scoreChoice(e, [{ name: "list_orders", input: { customer: "Lahore Traders", from: "2026-09-01", to: "2026-09-30" } }]).verdict).toBe("wrong_args");
    expect(scoreChoice(e, []).verdict).toBe("no_tool");
  });

  it("counts an acceptable other tool as alt, so overlaps show in the results", () => {
    expect(scoreChoice(alt, [{ name: "list_orders", input: {} }]).verdict).toBe("alt");
  });

  it("writes a results table with totals", () => {
    const md = resultsMarkdown("t", [{ id: "E01", persona: "manager", expected: "x", verdict: "pass", detail: "x({})", model: "m" }], { Model: "m" });
    expect(md).toContain("1 of 1 passed");
    expect(md).toContain("| E01 | manager | `x` | pass |");
  });
});

// Step 19: the dashboard intents, checked the same way.
const dashboardFiles = import.meta.glob("../../evals/dashboard-intents.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const dashboardSet: EvalSet = EvalSetSchema.parse(JSON.parse(Object.values(dashboardFiles)[0]!));

describe("the dashboard eval set (step 19)", () => {
  let tools: ListedTool[];
  beforeAll(async () => {
    const user = await signUpAndConnect("DashboardEvalChecker");
    tools = (await user.rpc("tools/list", {})).result.tools;
  });

  it("has 20 unique prompts, most of them for the dashboard, some for the screens it must not replace", () => {
    expect(dashboardSet.prompts).toHaveLength(20);
    expect(new Set(dashboardSet.prompts.map((e) => e.id)).size).toBe(20);
    const dashboard = dashboardSet.prompts.filter((e) => e.expected_tool === "show_sales_dashboard");
    expect(dashboard.length).toBeGreaterThanOrEqual(12);
    expect(dashboard.length).toBeLessThan(20);
  });

  it("names only real tools, real arguments and the widget each tool really shows", () => {
    expect(checkEvalSet(dashboardSet, tools)).toEqual([]);
  });
});
