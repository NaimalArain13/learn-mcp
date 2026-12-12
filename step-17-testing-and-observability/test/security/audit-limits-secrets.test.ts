// Step 16, SECURITY.md risks A1 (audit), L1 (abuse and cost) and S1 (secrets).
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AUTH_LIMITED_PATHS, rateLimited } from "../../src/index.js";
import { asOwner, joinCompany, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

const srcFiles = import.meta.glob("../../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("A1. the audit log: who called which tool, when, with what outcome; never arguments or secrets", () => {
  let admin: Connected;
  let member: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("AuditAdmin");
    await seedDemoSales(admin.orgId);
    member = await joinCompany(admin, "AuditMember", "member");
  });

  it("records ok, refused (a member's 403), confirm (asked to confirm) and error, per user", async () => {
    await admin.call("list_orders", { limit: 2 });
    await member.call("list_company_members"); // 403 for a member: refused
    await admin.call("remove_member", { email: member.email }); // asks to confirm: confirm
    await admin.call("get_order", { order_ref: "SR-999999999" }); // not found: error
    const res = await admin.call("list_audit_log", { limit: 50 });
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
    const calls = res.structuredContent.calls as Array<{ tool: string; outcome: string; user_id: string }>;
    const find = (tool: string, user: string) => calls.find((c) => c.tool === tool && c.user_id === user);
    expect(find("list_orders", admin.userId)?.outcome).toBe("ok");
    expect(find("list_company_members", member.userId)?.outcome).toBe("refused");
    expect(find("remove_member", admin.userId)?.outcome).toBe("confirm");
    expect(find("get_order", admin.userId)?.outcome).toBe("error");
  });

  it("holds no arguments, names, emails or tokens: the table has only id, tool and outcome columns", async () => {
    const columns = await asOwner<{ column_name: string }>(
      null,
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_log' ORDER BY ordinal_position",
    );
    expect(columns.map((c) => c.column_name)).toEqual(["org_id", "seq", "at", "user_id", "client_id", "request_id", "tool", "outcome", "duration_ms"]);
    const rows = await asOwner(admin.orgId, "SELECT * FROM audit_log WHERE org_id = $1", [admin.orgId]);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(member.email);
    expect(dump).not.toContain(admin.email);
    expect(dump).not.toContain(admin.token);
  });

  it("only an admin reads it, and only their own company's", async () => {
    const refused = await member.call("list_audit_log", {});
    expect(refused.content[0].text).toMatch(/^403 Forbidden/);
    const other = await signUpAndConnect("AuditOutsider");
    const theirs = await other.call("list_audit_log", { limit: 100 });
    expect(JSON.stringify(theirs)).not.toContain(admin.userId);
    expect(JSON.stringify(theirs)).not.toContain(member.userId);
  });
});

describe("L1. rate limits", () => {
  it("answers 429 with Retry-After when the limiter says no, and lets the call through when it says yes", async () => {
    const no = await rateLimited({ limit: async () => ({ success: false }) } as RateLimit, "org:x:user:y:mcp");
    expect(no?.status).toBe(429);
    expect(no?.headers.get("retry-after")).toBe("60");
    expect(await rateLimited({ limit: async () => ({ success: true }) } as RateLimit, "k")).toBeNull();
  });

  it("limits sign-in, sign-up and client registration per IP address", () => {
    expect(AUTH_LIMITED_PATHS).toEqual(["/api/auth/sign-in/email", "/api/auth/sign-up/email", "/api/auth/oauth2/register"]);
    // Both limiters are bound to the Worker (wrangler.jsonc, "ratelimits").
    expect(typeof env.MCP_CALLS.limit).toBe("function");
    expect(typeof env.AUTH_ATTEMPTS.limit).toBe("function");
  });

  it("keeps the exact per-person write limit (step 11) on top: 20 changes a minute", async () => {
    const busy = await signUpAndConnect("BusyWriter");
    // All 25 at once: one after another, a slow database (Neon from far away)
    // can stretch them past the 60-second window, and the limit is never hit.
    const results: any[] = await Promise.all(
      Array.from({ length: 25 }, () => busy.call("add_to_draft", { customer: "nobody@example.com" })),
    );
    const refused = results.filter((res) => res.content?.[0]?.text?.startsWith("Rate limit reached"));
    expect(refused).toHaveLength(5);
    expect(refused[0].content[0].text).toMatch(/at most 20 changes per 60 seconds/);
  });
});

describe("S1. secrets never appear in code, logs or tool results", () => {
  afterEach(() => vi.restoreAllMocks());

  it("no source file holds a secret value or a connection string", () => {
    expect(Object.keys(srcFiles).length).toBeGreaterThan(20);
    for (const [file, source] of Object.entries(srcFiles)) {
      expect(source, file).not.toMatch(/postgres(ql)?:\/\/[^\s"'`]*:[^\s"'`@]+@/);
      expect(source, file).not.toMatch(/whsec_[A-Za-z0-9+/=]{20,}/);
      expect(source, file).not.toContain(env.BETTER_AUTH_SECRET);
      expect(source, file).not.toContain(env.REQUEST_STATE_SECRET);
    }
  });

  it("a session of calls (reads, writes, refusals, confirmations, a failed database call) logs no token, password or secret", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }
    const user = await signUpAndConnect("LogWatcher");
    await seedDemoSales(user.orgId);
    const results = [
      await user.call("list_orders", { limit: 3 }),
      await user.call("add_to_draft", { customer: "nobody@example.com" }),
      await user.call("clear_draft"),
      await user.confirmCall("clear_draft"),
      await user.call("get_order", { order_ref: "SR-1" }),
      await user.call("remove_member", { email: "ghost@example.com", confirmation: { token: "v1.bad.bad", typed: "x" } }),
    ];
    expect(lines.some((l) => l.includes('"event":"tool_call"'))).toBe(true);
    const everything = lines.join("\n") + JSON.stringify(results);
    for (const secret of [user.token, user.password, env.BETTER_AUTH_SECRET, env.REQUEST_STATE_SECRET]) {
      expect(everything).not.toContain(secret);
    }
  });
});
