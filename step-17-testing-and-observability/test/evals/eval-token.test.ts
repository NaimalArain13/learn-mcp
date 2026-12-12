// The evals' sign-in (scripts/eval-token.ts) run against this Worker, so a
// change to the server's OAuth rules that would stop `npm run evals` fails
// here first. (Its first version registered a web client with an http
// loopback redirect, which the server rightly refuses.)
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { evalToken } from "../../scripts/eval-token.ts";
import { mcpRequest, readJsonRpc, RESOURCE, signUpAndConnect } from "../helpers.js";

const viaWorker = ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch;

describe("eval sign-in", () => {
  it("gets a read-only token for the eval account's company", async () => {
    const person = await signUpAndConnect("EvalAccount");
    const token = await evalToken(RESOURCE, person.email, person.password, undefined, viaWorker);
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { org_id: string; scope?: string };
    expect(claims.org_id).toBe(person.orgId);

    // It can list the tools and run a read-only tool.
    const list = await readJsonRpc(await mcpRequest(token, 1, "tools/list"));
    expect(list.result.tools.length).toBeGreaterThan(20);
    const read = await readJsonRpc(await mcpRequest(token, 2, "tools/call", { name: "list_orders", arguments: {} }));
    expect(read.result.isError ?? false).toBe(false);
  });

  it("can't write: the server refuses a write tool for this token", async () => {
    const person = await signUpAndConnect("EvalNoWrite");
    const token = await evalToken(RESOURCE, person.email, person.password, undefined, viaWorker);
    const res = await mcpRequest(token, 1, "tools/call", { name: "update_company_settings", arguments: { sales_threshold: 1 } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("insufficient_scope");
  });
});
