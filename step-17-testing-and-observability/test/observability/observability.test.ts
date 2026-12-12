// Step 17: structured logs and custom spans (src/observability.ts,
// OBSERVABILITY.md). One JSON log line per tool call, with ids, outcome,
// error type and duration, and never arguments, results or personal data.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ERROR_TYPES, errorTypeOf, markError, toolCallLine, traced } from "../../src/observability.js";
import { joinCompany, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

const LINE_FIELDS = ["event", "tool", "org", "user", "client", "request_id", "tier", "outcome", "error_type", "duration_ms"].sort();

/** Captures console output as parsed tool_call lines while `work` runs. */
async function toolCallLines(work: () => Promise<unknown>): Promise<{ lines: Record<string, unknown>[]; raw: string }> {
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      raw.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      for (const a of args) if (a && typeof a === "object" && (a as { event?: unknown }).event === "tool_call") lines.push(a as Record<string, unknown>);
    });
  }
  await work();
  vi.restoreAllMocks();
  return { lines, raw: raw.join("\n") };
}

describe("one structured log line per tool call", () => {
  let admin: Connected;
  let member: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("LogAdmin");
    await seedDemoSales(admin.orgId);
    member = await joinCompany(admin, "LogMember", "member");
  });
  afterEach(() => vi.restoreAllMocks());

  it("an ok call: exactly the agreed fields, the caller's ids, a duration, no error type", async () => {
    const { lines } = await toolCallLines(() => admin.call("list_orders", { limit: 2 }));
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(Object.keys(line).sort()).toEqual(LINE_FIELDS);
    expect(line).toMatchObject({ event: "tool_call", tool: "list_orders", org: admin.orgId, user: admin.userId, tier: "shared", outcome: "ok", error_type: null });
    expect(typeof line.duration_ms).toBe("number");
    expect(line.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("holds no arguments, results, names, emails or tokens", async () => {
    const marker = "Customer-Name-That-Must-Not-Be-Logged";
    const { raw } = await toolCallLines(async () => {
      await admin.call("list_orders", { customer: marker, limit: 2 });
      await admin.call("invite_member", { email: "never-in-logs@example.com", role: "member" });
    });
    expect(raw).toContain('"event":"tool_call"');
    for (const secret of [marker, "never-in-logs@example.com", admin.email, admin.token, "Karachi Foods"]) expect(raw).not.toContain(secret);
  });

  it("a member's 403 is outcome refused, error type refused", async () => {
    const { lines } = await toolCallLines(() => member.call("list_company_members"));
    expect(lines[0]).toMatchObject({ tool: "list_company_members", user: member.userId, outcome: "refused", error_type: "refused" });
  });

  it("a not-found answer is an error of type tool_error", async () => {
    const { lines } = await toolCallLines(() => admin.call("get_order", { order_ref: "SR-999999999" }));
    expect(lines[0]).toMatchObject({ tool: "get_order", outcome: "error", error_type: "tool_error" });
  });

  it("a question to confirm is outcome confirm, with no error type", async () => {
    const { lines } = await toolCallLines(() => admin.call("clear_draft"));
    expect(lines[0]).toMatchObject({ tool: "clear_draft", outcome: "confirm", error_type: null });
  });
});

describe("error types", () => {
  it("label an error result for the log without changing what the client sees", () => {
    const result = { isError: true, content: [{ type: "text", text: "The sales database didn't answer just now." }] };
    const copy = JSON.parse(JSON.stringify(result));
    expect(markError(result, "database")).toBe(result);
    expect(result).toEqual(copy);
    expect(errorTypeOf("error", result)).toBe("database");
  });

  it("follow the outcome: none for ok and confirm, refused, exception for a throw, tool_error otherwise", () => {
    expect(errorTypeOf("ok", {})).toBeNull();
    expect(errorTypeOf("confirm", {})).toBeNull();
    expect(errorTypeOf("refused", {})).toBe("refused");
    expect(errorTypeOf("error", undefined)).toBe("exception");
    expect(errorTypeOf("error", { isError: true })).toBe("tool_error");
    expect(ERROR_TYPES).toContain("rate_limit");
  });

  it("the line cuts a long client id and rounds the duration", () => {
    const line = toolCallLine(
      { orgId: "o", userId: "u", clientId: "x".repeat(500), requestId: "r", tier: "dedicated" },
      { tool: "t", outcome: "ok", errorType: null, durationMs: 12.6 },
    );
    expect(line.client).toHaveLength(200);
    expect(line.duration_ms).toBe(13);
    expect(line.tier).toBe("dedicated");
  });
});

describe("custom spans", () => {
  it("return what the work returns", async () => {
    expect(await traced("test span", { "test.attr": 1 }, async () => 42)).toBe(42);
  });

  it("throw the work's error unchanged", async () => {
    const boom = Object.assign(new Error("boom"), { code: "57P01" });
    await expect(traced("test span", {}, async () => { throw boom; })).rejects.toBe(boom);
  });

  it("nest, and a span never changes a tool's answer (the tools above ran inside one each)", async () => {
    const value = await traced("outer", {}, () => traced("inner", {}, async () => "inner value"));
    expect(value).toBe("inner value");
  });
});
