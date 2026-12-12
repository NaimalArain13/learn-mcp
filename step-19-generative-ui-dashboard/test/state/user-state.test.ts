// Step 11: per-user state in the UserState Durable Object.
//
// 1. The object itself, called directly through its stub: naming, the draft,
//    the rate limit with truly simultaneous calls, and the clean-up alarm.
// 2. The draft tools and the rate limit through /mcp, the way Claude or
//    ChatGPT call them, against the real test databases.
//
// Every test uses its own user (or its own made-up names), so no test's
// draft or call count can leak into another's: two tests that shared one
// object would share its state.
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { userStateNamespace } from "../../src/durable-objects.js";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db.js";
import { createOrder } from "../../src/orders.js";
import { tenantObjectName, type TenantContext } from "../../src/tenant.js";
import { DRAFT_IDLE_MS, MAX_DRAFT_LINES, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft } from "../../src/user-state.js";
import { asOwner, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

/** A user's object, named exactly the way the server names it. */
const stubFor = (orgId: string, userId: string) => userStateNamespace(env).getByName(tenantObjectName({ orgId, userId }));
const line = (product: string, quantity: number, list_price = 100) => ({ product, quantity, list_price });

const CUSTOMER = { name: "Karachi Foods", email: "orders@karachifoods.pk" };

async function orderCount(orgId: string): Promise<number> {
  const [row] = await asOwner<{ n: number }>(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  return row!.n;
}

describe("1. the UserState object", () => {
  it("the same user id in two companies gets two objects that share nothing", async () => {
    const userId = "same-user-id";
    const nameOne = tenantObjectName({ orgId: "company-one", userId });
    const nameTwo = tenantObjectName({ orgId: "company-two", userId });
    expect(nameOne).toBe("org:company-one:user:same-user-id");
    expect(env.USER_STATE.idFromName(nameOne).equals(env.USER_STATE.idFromName(nameTwo))).toBe(false);

    const one = stubFor("company-one", userId);
    const two = stubFor("company-two", userId);
    await one.changeDraft({ customer: CUSTOMER, lines: [line("Cooking Oil 5L", 3)] });
    expect((await one.getDraft())?.lines).toHaveLength(1);
    expect(await two.getDraft()).toBeNull();

    // Their call counts are separate too.
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await one.takeWriteCall()).ok).toBe(true);
    expect((await one.takeWriteCall()).ok).toBe(false);
    expect((await two.takeWriteCall()).ok).toBe(true);
  });

  it("a quantity replaces the old one, 0 removes the line, and a draft holds at most 20 products", async () => {
    const me = stubFor("company-lines", "user-lines");
    await me.changeDraft({ lines: [line("Cooking Oil 5L", 3), line("Basmati Rice 5kg", 2)] });
    const changed = await me.changeDraft({ lines: [line("cooking oil 5l", 5), line("Basmati Rice 5kg", 0)] });
    expect(changed.ok && changed.draft.lines).toEqual([line("cooking oil 5l", 5)]);

    const many = Array.from({ length: MAX_DRAFT_LINES }, (_, i) => line(`Product ${i}`, 1));
    const tooMany = await me.changeDraft({ lines: many });
    expect(tooMany.ok).toBe(false);
    // Refused as a whole: the draft is as it was.
    expect((await me.getDraft())?.lines).toEqual([line("cooking oil 5l", 5)]);
  });

  it("keeps the draft in storage, not memory: it survives the object being evicted", async () => {
    const me = stubFor("company-evict", "user-evict");
    const changed = await me.changeDraft({ customer: CUSTOMER, lines: [line("Cooking Oil 5L", 4)] });
    expect(changed.ok).toBe(true);
    await evictDurableObject(me);
    const draft = await me.getDraft();
    expect(draft?.customer).toEqual(CUSTOMER);
    expect(draft?.lines).toEqual([line("Cooking Oil 5L", 4)]);
  });

  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous write calls through`, async () => {
    const me = stubFor("company-burst", "user-burst");
    const results = await Promise.all(Array.from({ length: 30 }, () => me.takeWriteCall()));
    expect(results.filter((r) => r.ok)).toHaveLength(WRITE_LIMIT);
    expect(results.filter((r) => !r.ok)).toHaveLength(30 - WRITE_LIMIT);
  });

  it("says when to retry, and frees a slot when the oldest call leaves the window", async () => {
    const me = stubFor("company-window", "user-window");
    const now = Date.now();
    // The oldest call was 50 seconds ago, the other 19 just now: full.
    const calls = [now - 50_000, ...Array.from({ length: WRITE_LIMIT - 1 }, () => now - 1_000)];
    await runInDurableObject(me, (_instance, state) => state.storage.kv.put("write-calls", calls));
    const refused = await me.takeWriteCall();
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      // A slot frees up when the oldest call is WRITE_WINDOW_MS old: in about 10 seconds.
      expect(refused.retry_after_seconds).toBeGreaterThanOrEqual(9);
      expect(refused.retry_after_seconds).toBeLessThanOrEqual(11);
      expect(Date.parse(refused.retry_at)).toBe(now - 50_000 + WRITE_WINDOW_MS);
    }
    // Once the oldest call is more than a window old, one more call fits.
    await runInDurableObject(me, (_instance, state) => state.storage.kv.put("write-calls", [now - WRITE_WINDOW_MS - 1_000, ...calls.slice(1)]));
    expect(await me.takeWriteCall()).toEqual({ ok: true, remaining: 0 });
  });

  it("clearDraft with an id clears only that draft", async () => {
    const me = stubFor("company-clear", "user-clear");
    const changed = await me.changeDraft({ lines: [line("Cooking Oil 5L", 1)] });
    expect(await me.clearDraft("not-this-draft")).toBe(false);
    expect(await me.getDraft()).not.toBeNull();
    expect(await me.clearDraft(changed.ok ? changed.draft.draft_id : "")).toBe(true);
    expect(await me.getDraft()).toBeNull();
    expect(await me.clearDraft()).toBe(false);
  });

  it("sets an alarm a day ahead, keeps a draft that is still fresh, and clears one untouched for 24 hours", async () => {
    const me = stubFor("company-alarm", "user-alarm");
    const before = Date.now();
    await me.changeDraft({ customer: CUSTOMER, lines: [line("Cooking Oil 5L", 2)] });
    const alarm = await runInDurableObject(me, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + DRAFT_IDLE_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + DRAFT_IDLE_MS);

    // The alarm fires early (the draft was changed since): the draft stays,
    // and the alarm is set again for a day after that change.
    expect(await runDurableObjectAlarm(me)).toBe(true);
    expect(await me.getDraft()).not.toBeNull();
    expect(await runInDurableObject(me, (_instance, state) => state.storage.getAlarm())).not.toBeNull();

    // Make the draft a day and a second old, then let the alarm fire.
    await runInDurableObject(me, (_instance, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updated_at: new Date(Date.now() - DRAFT_IDLE_MS - 1_000).toISOString() });
    });
    expect(await runDurableObjectAlarm(me)).toBe(true);
    expect(await me.getDraft()).toBeNull();
    // Nothing else was worth keeping, so the object's storage is empty.
    const keys = await runInDurableObject(me, (_instance, state) => [...state.storage.kv.list()].length);
    expect(keys).toBe(0);
  });
});

describe("2. the draft tools and the rate limit, through /mcp", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("AliDrafts");
    await seedDemoSales(ali.orgId);
  });

  it("builds an order over several calls, then submits it once and clears the draft", async () => {
    const empty = await ali.call("view_draft");
    expect(empty.structuredContent.draft).toBeNull();
    expect(empty.content[0].text).toContain("empty");

    expect((await ali.call("add_to_draft", { customer: "Karachi Foods" })).isError).toBeFalsy();
    expect((await ali.call("add_to_draft", { items: [{ product: "cooking oil 5l", quantity: 3 }] })).isError).toBeFalsy();
    const changed = await ali.call("add_to_draft", {
      items: [
        { product: "Basmati Rice 5kg", quantity: 2 },
        { product: "Cooking Oil 5L", quantity: 5 },
      ],
    });
    expect(changed.isError).toBeFalsy();

    const viewed = await ali.call("view_draft");
    const draft = viewed.structuredContent.draft;
    expect(draft.customer).toEqual(CUSTOMER);
    // Names as the catalog spells them; the second call replaced the oil's 3 with 5.
    expect(draft.lines.map((l: { product: string; quantity: number }) => [l.product, l.quantity])).toEqual([
      ["Cooking Oil 5L", 5],
      ["Basmati Rice 5kg", 2],
    ]);
    expect(viewed.content[0].text).toContain("Karachi Foods");

    const before = await orderCount(ali.orgId);
    const submitted = await ali.call("submit_draft");
    expect(submitted.isError, JSON.stringify(submitted)).toBeFalsy();
    expect(submitted.structuredContent.already_submitted).toBe(false);
    const order = submitted.structuredContent.order;
    expect(order.customer).toBe("Karachi Foods");
    expect(order.lines.map((l: { product: string; quantity: number }) => [l.product, l.quantity]).sort()).toEqual([
      ["Basmati Rice 5kg", 2],
      ["Cooking Oil 5L", 5],
    ]);
    expect(await orderCount(ali.orgId)).toBe(before + 1);
    // The order in Neon remembers which draft it came from.
    const [saved] = await asOwner<{ draft_id: string }>(ali.orgId, "SELECT draft_id::text FROM orders WHERE org_id = $1 AND order_ref = $2", [ali.orgId, order.order_ref]);
    expect(saved!.draft_id).toBe(draft.draft_id);
    // And the draft is gone.
    expect((await ali.call("view_draft")).structuredContent.draft).toBeNull();
  });

  it("is safe to retry: an order saved before the draft was cleared is returned, not made twice", async () => {
    const sara = await signUpAndConnect("SaraRetry");
    await seedDemoSales(sara.orgId);
    await sara.call("add_to_draft", { customer: CUSTOMER.email, items: [{ product: "Cooking Oil 5L", quantity: 7 }] });
    const draft = (await sara.call("view_draft")).structuredContent.draft;

    // The first submit got as far as saving the order, then the connection
    // dropped before the draft was cleared: do just that half by hand.
    const tenant: TenantContext = { orgId: sara.orgId, userId: sara.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test", requestId: "half-done" };
    const firstTry = await forTenant(tenant, (db) =>
      createOrder(db, sara.orgId, { customer: CUSTOMER.email, ordered_on: "2026-12-06", items: [{ product: "Cooking Oil 5L", quantity: 7 }], draftId: draft.draft_id, envelope: { userId: sara.userId, requestId: "test" } }),
    );
    expect(firstTry.ok).toBe(true);
    const count = await orderCount(sara.orgId);

    // The user asks again: the same order comes back, and no second one is made.
    const retry = await sara.call("submit_draft");
    expect(retry.isError, JSON.stringify(retry)).toBeFalsy();
    expect(retry.structuredContent.already_submitted).toBe(true);
    expect(retry.structuredContent.order.order_ref).toBe(firstTry.ok ? firstTry.order.order_ref : "");
    expect(retry.content[0].text).toContain("no new order was made");
    expect(await orderCount(sara.orgId)).toBe(count);
    expect((await sara.call("view_draft")).structuredContent.draft).toBeNull();
  });

  it("refuses an unknown product or customer and leaves the draft as it was", async () => {
    const omar = await signUpAndConnect("OmarMistakes");
    await seedDemoSales(omar.orgId);
    await omar.call("add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const badProduct = await omar.call("add_to_draft", { items: [{ product: "Gold Bars", quantity: 1 }] });
    expect(badProduct.isError).toBe(true);
    expect(badProduct.content[0].text).toContain('No product called "Gold Bars"');
    const badCustomer = await omar.call("add_to_draft", { customer: "nobody@nowhere.test" });
    expect(badCustomer.isError).toBe(true);
    const draft = (await omar.call("view_draft")).structuredContent.draft;
    expect(draft.customer).toBeNull();
    expect(draft.lines).toHaveLength(1);
  });

  it("won't submit a draft with no customer or no products, and keeps it to be fixed", async () => {
    const zara = await signUpAndConnect("ZaraEmpty");
    await seedDemoSales(zara.orgId);
    expect((await zara.call("submit_draft")).content[0].text).toContain("no products yet");
    await zara.call("add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const noCustomer = await zara.call("submit_draft");
    expect(noCustomer.isError).toBe(true);
    expect(noCustomer.content[0].text).toContain("no customer yet");
    expect((await zara.call("view_draft")).structuredContent.draft.lines).toHaveLength(1);
    // clear_draft throws it away.
    expect((await zara.confirmCall("clear_draft")).structuredContent.cleared).toBe(true);
    expect((await zara.call("view_draft")).structuredContent.draft).toBeNull();
  });

  it(`lets exactly ${WRITE_LIMIT} of 25 simultaneous write calls through, with an error that says when to retry`, async () => {
    const bilal = await signUpAndConnect("BilalBurst");
    await seedDemoSales(bilal.orgId);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => bilal.call("add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }] })),
    );
    const refused = results.filter((r) => r.isError);
    expect(results.length - refused.length).toBe(WRITE_LIMIT);
    expect(refused).toHaveLength(25 - WRITE_LIMIT);
    for (const r of refused) {
      expect(r.content[0].text).toMatch(/^Rate limit reached: you can make at most 20 changes per 60 seconds/);
      expect(r.content[0].text).toMatch(/Try again in \d+ second\(s\), after \d{4}-\d\d-\d\dT/);
      expect(r.content[0].text).toContain("Nothing was changed by this call");
    }
    // Read-only tools don't count and still work.
    expect((await bilal.call("view_draft")).isError).toBeFalsy();
    expect((await bilal.call("list_orders", { limit: 1 })).isError).toBeFalsy();
  });

  it("every write tool checks the limit before doing anything else", async () => {
    const hina = await signUpAndConnect("HinaLimits");
    await seedDemoSales(hina.orgId);
    // Use up the limit directly in her object.
    const mine = stubFor(hina.orgId, hina.userId);
    for (let i = 0; i < WRITE_LIMIT; i++) await mine.takeWriteCall();

    // Valid arguments for every tool that writes, so only the limit can refuse them.
    const calls: Record<string, Record<string, unknown>> = {
      create_order: { customer: CUSTOMER.email, items: [{ product: "Cooking Oil 5L", quantity: 1 }] },
      add_to_draft: { customer: CUSTOMER.email },
      clear_draft: {},
      submit_draft: {},
      add_policy_document: { document_id: "limit-probe", title: "Probe", content: "1. A probe rule." },
      update_company_settings: { currency: "USD" },
      update_company_playbook: { sign_off_steps: ["Probe"] },
      // Step 12: a bulk import counts as one change.
      bulk_import_orders: { csv: "order_number,ordered_on,customer,product,quantity\nP-1,2026-10-01,orders@karachifoods.pk,Cooking Oil 5L,1" },
      invite_member: { email: "someone@limits.test" },
      remove_member: { email: "someone@limits.test" },
      // Step 13: starting and approving a report each count as one change.
      start_year_end_report: { year: 2026 },
      approve_report: { report_id: "00000000-0000-4000-8000-000000000000" },
      // Step 14: a report task counts as one change too.
      generate_sales_report: { from_month: "2026-01", to_month: "2026-03" },
    };
    // A tool that writes and isn't in this list fails here until it is.
    const { result } = await hina.rpc("tools/list");
    const writers = result.tools.filter((t: { annotations: { readOnlyHint: boolean } }) => !t.annotations.readOnlyHint).map((t: { name: string }) => t.name);
    expect(writers.sort()).toEqual(Object.keys(calls).sort());

    const before = await orderCount(hina.orgId);
    for (const [tool, args] of Object.entries(calls)) {
      const res = await hina.call(tool, args);
      expect(res.isError, tool).toBe(true);
      expect(res.content[0].text, tool).toContain("Rate limit reached");
    }
    // Nothing changed: no order, settings still the defaults, no draft.
    expect(await orderCount(hina.orgId)).toBe(before);
    expect(await asOwner(hina.orgId, "SELECT 1 FROM imports WHERE org_id = $1", [hina.orgId])).toEqual([]);
    expect(await asOwner(hina.orgId, "SELECT 1 FROM sales_reports WHERE org_id = $1", [hina.orgId])).toEqual([]);
    expect((await hina.call("get_company_settings")).structuredContent.settings.currency).toBe("PKR");
    expect((await hina.call("view_draft")).structuredContent.draft).toBeNull();
  });
});
