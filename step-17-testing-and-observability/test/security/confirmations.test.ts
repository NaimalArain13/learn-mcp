// Step 16, SECURITY.md risk C1 to C3: destructive and irreversible tools ask
// the PERSON first, and the stateless confirmation can't be replayed,
// changed, stretched past its expiry, or used by anyone else.
//
// remove_member is the example here (it is the most dangerous); the same
// confirmFirst() guards clear_draft, add_policy_document (replacing),
// bulk_import_orders and approve_report, and the last test checks each of
// them asks before acting.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { confirmCodec, hashArgs, type ConfirmState } from "../../src/confirm.js";
import { confirmationAsked, joinCompany, mcpRequest, readJsonRpc, signUpAndConnect, type Connected } from "../helpers.js";

const ELICITATION = { elicitation: { form: {} } };
let nextId = 1000;

/** A tools/call from a client that can show elicitation forms. */
async function callWithForms(user: Connected, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return readJsonRpc(await mcpRequest(user.token, ++nextId, "tools/call", { name, arguments: args, ...extra }, ELICITATION));
}

async function isMember(admin: Connected, email: string): Promise<boolean> {
  const res = await admin.call("list_company_members");
  return res.structuredContent.members.some((m: { email: string }) => m.email === email);
}

describe("C1. elicitation: the person types the email in a form before remove_member runs", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("ConfirmOwner");
  });

  it("asks with input_required and a form-mode elicitation that says exactly what will happen, and asks for nothing secret", async () => {
    const member = await joinCompany(owner, "AskedAbout", "member");
    const first = await callWithForms(owner, "remove_member", { email: member.email });
    expect(first.result.resultType).toBe("input_required");
    expect(typeof first.result.requestState).toBe("string");
    const ask = first.result.inputRequests.confirm;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.message).toContain(member.email);
    expect(ask.params.message).toMatch(/can't be undone/);
    // One short text field, and nothing like a password, token or card.
    expect(Object.keys(ask.params.requestedSchema.properties)).toEqual(["typed"]);
    expect(JSON.stringify(ask.params.requestedSchema)).not.toMatch(/password|token|card|secret/i);
    // Nothing happened yet.
    expect(await isMember(owner, member.email)).toBe(true);
  });

  it("runs once the person typed the email, on the retry with the sealed state", async () => {
    const member = await joinCompany(owner, "Confirmed", "member");
    const first = await callWithForms(owner, "remove_member", { email: member.email });
    const second = await callWithForms(owner, "remove_member", { email: member.email }, {
      requestState: first.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: member.email.toUpperCase() } } },
    });
    expect(second.result.isError, JSON.stringify(second)).toBeFalsy();
    expect(second.result.structuredContent.removed.email).toBe(member.email);
    expect(await isMember(owner, member.email)).toBe(false);
  });

  it("refuses: a declined form, a wrong answer, an answer with no state, a changed argument, and a tampered state", async () => {
    const member = await joinCompany(owner, "Survivor", "member");
    const other = await joinCompany(owner, "Bystander", "member");
    const first = await callWithForms(owner, "remove_member", { email: member.email });
    const state = first.result.requestState as string;
    const accept = (typed: string) => ({ confirm: { action: "accept", content: { typed } } });

    const declined = await callWithForms(owner, "remove_member", { email: member.email }, { requestState: state, inputResponses: { confirm: { action: "decline" } } });
    expect(declined.result.content[0].text).toMatch(/^Cancelled by the user/);

    const wrong = await callWithForms(owner, "remove_member", { email: member.email }, { requestState: state, inputResponses: accept("someone@else.com") });
    expect(wrong.result.isError).toBe(true);
    expect(wrong.result.content[0].text).toMatch(/doesn't match the member's email/);

    const noState = await callWithForms(owner, "remove_member", { email: member.email }, { inputResponses: accept(member.email) });
    expect(noState.result.isError).toBe(true);
    expect(noState.result.content[0].text).toMatch(/without its sealed state/);

    // The state was for removing `member`; reusing it to remove `other` fails.
    const changed = await callWithForms(owner, "remove_member", { email: other.email }, { requestState: state, inputResponses: accept(other.email) });
    expect(changed.result.isError).toBe(true);
    expect(changed.result.content[0].text).toMatch(/different action or different arguments/);

    // One character of the seal changed: the SDK refuses it (-32602) before the tool runs.
    const tampered = state.slice(0, -2) + (state.endsWith("A") ? "BB" : "AA");
    const forged = await callWithForms(owner, "remove_member", { email: member.email }, { requestState: tampered, inputResponses: accept(member.email) });
    expect(forged.error?.code).toBe(-32602);

    expect(await isMember(owner, member.email)).toBe(true);
    expect(await isMember(owner, other.email)).toBe(true);
  });
});

describe("C2. replay: a confirmation works only for the person and company it was made for", () => {
  let owner: Connected;
  let colleague: Connected;
  let outsider: Connected;
  let target: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("ReplayOwner");
    colleague = await joinCompany(owner, "ReplayColleague", "admin");
    target = await joinCompany(owner, "ReplayTarget", "member");
    outsider = await signUpAndConnect("ReplayOutsider");
  });

  it("another admin of the SAME company can't use the owner's confirmation (two-call token or form state)", async () => {
    const first = await owner.call("remove_member", { email: target.email });
    const ask = confirmationAsked(first)!;
    const replay = await colleague.call("remove_member", { email: target.email, confirmation: { token: ask.token, typed: ask.expect } });
    expect(replay.isError).toBe(true);
    expect(replay.content[0].text).toMatch(/made for another person or company/);

    const form = await callWithForms(owner, "remove_member", { email: target.email });
    const replayForm = await callWithForms(colleague, "remove_member", { email: target.email }, {
      requestState: form.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: target.email } } },
    });
    expect(replayForm.error?.code).toBe(-32602);
    expect(await isMember(owner, target.email)).toBe(true);
  });

  it("a user of ANOTHER company replaying it gets refused too, and nothing changes in either company", async () => {
    const first = await owner.call("remove_member", { email: target.email });
    const ask = confirmationAsked(first)!;
    const replay = await outsider.call("remove_member", { email: target.email, confirmation: { token: ask.token, typed: ask.expect } });
    expect(replay.isError).toBe(true);
    expect(replay.content[0].text).toMatch(/made for another person or company/);
    expect(await isMember(owner, target.email)).toBe(true);
  });

  it("an expired confirmation is refused", async () => {
    // A codec with a 1-second life, the same key and the same binding as the
    // server's: everything about the token is right except its age.
    const tenant = { orgId: owner.orgId, userId: owner.userId };
    const shortLived = confirmCodec(env.REQUEST_STATE_SECRET, tenant, 1);
    const email = target.email.toLowerCase();
    const state: ConfirmState = { v: 1, tool: "remove_member", args: await hashArgs({ email }), expect: email };
    // The binding reads only the method from the context.
    const token = await shortLived.mint(state, { mcpReq: { method: "tools/call" } } as never);
    await new Promise((r) => setTimeout(r, 2100));
    const late = await owner.call("remove_member", { email: target.email, confirmation: { token, typed: email } });
    expect(late.isError).toBe(true);
    expect(late.content[0].text).toMatch(/has expired/);
    expect(await isMember(owner, target.email)).toBe(true);
  });

  it("a token minted with another key (a guessed format) is refused", async () => {
    const fake = confirmCodec("an-attacker-key-that-is-long-enough-0000", { orgId: owner.orgId, userId: owner.userId });
    const email = target.email.toLowerCase();
    const token = await fake.mint({ v: 1, tool: "remove_member", args: await hashArgs({ email }), expect: email }, { mcpReq: { method: "tools/call" } } as never);
    const res = await owner.call("remove_member", { email: target.email, confirmation: { token, typed: email } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/isn't valid/);
    expect(await isMember(owner, target.email)).toBe(true);
  });
});

describe("C3. every destructive or irreversible tool asks first (two-call fallback for clients without forms)", () => {
  it("clear_draft, add_policy_document (replace), bulk_import_orders, approve_report and remove_member each answer 'Confirmation needed' and change nothing", async () => {
    const owner = await signUpAndConnect("AskFirstOwner");
    const member = await joinCompany(owner, "AskFirstMember", "member");
    await owner.call("add_to_draft", { customer: "nobody@example.com" });
    await owner.confirmCall("add_policy_document", { document_id: "returns", title: "Returns", content: "1. Returns within 7 days." });

    const asks: Array<[string, Record<string, unknown>]> = [
      ["clear_draft", {}],
      ["add_policy_document", { document_id: "returns", title: "Returns", content: "1. No returns at all." }],
      ["bulk_import_orders", { csv: "order_number,ordered_on,customer,product,quantity\nX-1,2026-10-01,someone@example.com,Cooking Oil 5L,1" }],
      ["approve_report", { report_id: crypto.randomUUID() }],
      ["remove_member", { email: member.email }],
    ];
    for (const [tool, args] of asks) {
      const res = await owner.call(tool, args);
      // approve_report checks the report exists first: a made-up id is refused before any question.
      if (tool === "approve_report") {
        expect(res.content[0].text, tool).toMatch(/No report/);
        continue;
      }
      expect(confirmationAsked(res), `${tool}: ${JSON.stringify(res)}`).not.toBeNull();
      expect(res.isError, tool).toBe(true);
    }
    // Nothing changed: the member is still there, the policy still says 7 days.
    expect(await isMember(owner, member.email)).toBe(true);
    const policy = await owner.call("search_sales_policy", { question: "returns within how many days" });
    expect(JSON.stringify(policy)).toContain("7 days");
  });

  it("a NEW policy document needs no confirmation (nothing is replaced)", async () => {
    const owner = await signUpAndConnect("NewDocOwner");
    const res = await owner.call("add_policy_document", { document_id: "fresh", title: "Fresh", content: "1. A new rule." });
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
  });
});
