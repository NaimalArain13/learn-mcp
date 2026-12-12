// Step 13: year-end sales reports as a Cloudflare Workflow.
//
// 1. The pieces on their own: the totals (pure) and the writes (each safe to
//    run twice).
// 2. Through /mcp and the REAL Workflow: start_year_end_report answers at once,
//    the run reads the year in pages and waits for approval, get_report_status
//    follows it, approve_report publishes it. Who may see and approve what.
// 3. Durability: a step that fails is retried and the run still finishes; a
//    step that keeps failing ends the run with a plain reason and a next step.
// 4. Authority at run time: the approver demoted between approval and
//    publish, the starter removed before the run starts, and nobody approving
//    in time. Plus a forged run that names another company's report.
//
// The Workflow runs in the same local runtime as the Worker. The test APIs
// (introspectWorkflow, introspectWorkflowInstance) can make a step fail,
// deliver or time out an event, and wait for a run's status, so each test
// controls the order of events.
import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db.js";
import { APPROVAL_EVENT, ORDERS_PER_PAGE, endReport, mergePages, publishReport, readOrdersPage, recordReport, saveReport, type PageTotals } from "../../src/reports.js";
import type { ReportParams } from "../../src/report-workflow.js";
import { acceptInvitation, asOwner, seedDemoSales, setRole, signUpAndConnect, verifyEmail, type Connected } from "../helpers.js";

const PASSWORD = "correct-horse-battery";
const YEAR = 2026;

/** Polls get_report_status until the report reaches one of `states`. */
async function waitForReport(user: Connected, reportId: string, states: string[], timeoutMs = 120_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await user.call("get_report_status", { report_id: reportId });
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
    const report = res.structuredContent.reports[0];
    if (states.includes(report.state)) return { report, text: res.content[0].text as string };
    if (Date.now() > deadline) throw new Error(`report ${reportId} never reached ${states.join("/")}: ${JSON.stringify(report)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** The year's totals worked out another way: one plain SQL sum, as the owner. */
async function expectedTotals(orgId: string, year = YEAR) {
  const [row] = await asOwner<{ orders: number; revenue: string }>(
    orgId,
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0)::text AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.ordered_on >= $2::date AND o.ordered_on < $3::date`,
    [orgId, `${year}-01-01`, `${year + 1}-01-01`],
  );
  return { orders: row!.orders, revenue: Number(row!.revenue) };
}

/** A report row recorded as the tool does, for runs a test starts itself. */
async function recordDirect(user: Connected, year = YEAR): Promise<{ reportId: string; params: ReportParams }> {
  const reportId = crypto.randomUUID();
  await forTenant({ orgId: user.orgId, database: "HYPERDRIVE" }, (db) => recordReport(db, user.orgId, { reportId, userId: user.userId, requestId: "test-request", year }));
  return { reportId, params: { envelope: { orgId: user.orgId, userId: user.userId, requestId: "test-request" }, report_id: reportId, year } };
}

async function reportRow(orgId: string, reportId: string) {
  const [row] = await asOwner<{ state: string; ended_reason: string | null; approved_by: string | null; report: unknown }>(
    orgId,
    "SELECT state, ended_reason, approved_by, report FROM sales_reports WHERE org_id = $1 AND report_id = $2",
    [orgId, reportId],
  );
  return row;
}

describe("1. the pieces", () => {
  const page = (key: string, orders: number, months: [string, number][], products: [string, string, number][]): PageTotals => ({
    last_order_id: key,
    orders,
    months: months.map(([m, cents]) => ({ key: m, name: m, orders: 1, units: 1, cents })),
    products: products.map(([k, name, cents]) => ({ key: k, name, orders: 1, units: 2, cents })),
    customers: [{ key: "c1", name: "Karachi Foods", orders, units: 2, cents: months.reduce((s, [, c]) => s + c, 0) }],
  });

  it("adds pages up exactly (in paisa), fills all twelve months, ranks the best first, and gives the same report for the same pages", () => {
    const pages = [page("250", 2, [["2026-01", 10_001], ["2026-03", 5_000]], [["1", "Oil", 10_001], ["2", "Rice", 5_000]]), page("251", 1, [["2026-03", 20_002]], [["2", "Rice", 20_002]])];
    const report = mergePages(2026, pages);
    expect(report.orders).toBe(3);
    expect(report.revenue).toBe(350.03);
    expect(report.by_month).toHaveLength(12);
    expect(report.by_month[0]).toEqual({ month: "2026-01", orders: 1, revenue: 100.01 });
    expect(report.by_month[1]).toEqual({ month: "2026-02", orders: 0, revenue: 0 });
    expect(report.by_month[2]!.revenue).toBe(250.02);
    expect(report.top_products.map((p) => p.name)).toEqual(["Rice", "Oil"]);
    expect(report.top_customers[0]).toMatchObject({ name: "Karachi Foods", orders: 3, revenue: 350.03 });
    // Deterministic: a replayed "compute totals" step saves the same thing.
    expect(mergePages(2026, structuredClone(pages))).toEqual(report);
  });

  it("every write is safe to run twice, and a later write never undoes a published report", async () => {
    const owner = await signUpAndConnect("PiecesOwner");
    const { reportId } = await recordDirect(owner);
    const route = { orgId: owner.orgId, database: "HYPERDRIVE" };
    const report = mergePages(YEAR, []);
    await forTenant(route, (db) => saveReport(db, owner.orgId, reportId, report));
    await forTenant(route, (db) => saveReport(db, owner.orgId, reportId, { ...report, orders: 999 }));
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "waiting_for_approval", report: { orders: 0 } });

    expect(await forTenant(route, (db) => publishReport(db, owner.orgId, reportId, owner.userId))).toBe("published");
    // A retried publish, a late refusal and a late expiry all leave it published.
    expect(await forTenant(route, (db) => publishReport(db, owner.orgId, reportId, "someone-else"))).toBe("published");
    expect(await forTenant(route, (db) => endReport(db, owner.orgId, reportId, "refused", "late"))).toBe("published");
    expect(await forTenant(route, (db) => endReport(db, owner.orgId, reportId, "expired", "late"))).toBe("published");
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "published", approved_by: owner.userId, ended_reason: null });
  });

  it("reads a page of orders as totals only, and pages by order id until a short page", async () => {
    const owner = await signUpAndConnect("PagesOwner");
    await seedDemoSales(owner.orgId);
    const route = { orgId: owner.orgId, database: "HYPERDRIVE" };
    const pages: PageTotals[] = [];
    let after = "0";
    for (;;) {
      const p = await forTenant(route, (db) => readOrdersPage(db, owner.orgId, YEAR, after));
      pages.push(p);
      expect(p.orders).toBeLessThanOrEqual(ORDERS_PER_PAGE);
      if (p.orders < ORDERS_PER_PAGE || !p.last_order_id) break;
      after = p.last_order_id;
    }
    expect(pages.length).toBeGreaterThan(1);
    const expected = await expectedTotals(owner.orgId);
    const report = mergePages(YEAR, pages);
    expect(report.orders).toBe(expected.orders);
    expect(report.revenue).toBeCloseTo(expected.revenue, 2);
    // No raw order rows in a page's saved result: only months, products, customers.
    expect(Object.keys(pages[0]!).sort()).toEqual(["customers", "last_order_id", "months", "orders", "products"]);
  });
});

describe("2. through /mcp and the real Workflow", () => {
  let admin: Connected;
  let member: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("ReportAdmin");
    await seedDemoSales(admin.orgId);
    member = await join(admin, "ReportMember", "member");
  });

  it("starts at once with a report id, builds in pages, waits for approval with the right totals, and publishes when an admin approves", async () => {
    const started = await admin.call("start_year_end_report", { year: YEAR });
    expect(started.isError, JSON.stringify(started)).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ year: YEAR, already_running: false, state: "building" });
    const reportId = started.structuredContent.report_id;

    const { report: waiting, text } = await waitForReport(admin, reportId, ["waiting_for_approval"]);
    const expected = await expectedTotals(admin.orgId);
    expect(waiting.report.orders).toBe(expected.orders);
    expect(waiting.report.revenue).toBeCloseTo(expected.revenue, 2);
    expect(waiting.orders_read).toBe(expected.orders);
    expect(waiting.pages_read).toBe(Math.floor(expected.orders / ORDERS_PER_PAGE) + 1);
    expect(waiting.current_step).toBe("waiting for an admin to approve it");
    expect(text).toMatch(/Ready for approval/);

    // Asking again while it waits returns the same run, not a second one.
    const again = await admin.call("start_year_end_report", { year: YEAR });
    expect(again.structuredContent).toMatchObject({ report_id: reportId, already_running: true, state: "waiting_for_approval" });

    // A member may not approve; the admin may.
    const refused = await member.confirmCall("approve_report", { report_id: reportId });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/403 Forbidden: only an admin/);
    const approved = await admin.confirmCall("approve_report", { report_id: reportId });
    expect(approved.isError, JSON.stringify(approved)).toBeFalsy();
    const { report: published } = await waitForReport(admin, reportId, ["published", "refused"]);
    expect(published.state).toBe("published");
    expect(published.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((await reportRow(admin.orgId, reportId))!.approved_by).toBe(admin.userId);

    // Approving again changes nothing; a new start begins a new run.
    expect((await admin.confirmCall("approve_report", { report_id: reportId })).content[0].text).toMatch(/already published/);
    const next = await admin.call("start_year_end_report", { year: YEAR });
    expect(next.structuredContent.already_running).toBe(false);
    expect(next.structuredContent.report_id).not.toBe(reportId);
    await waitForReport(admin, next.structuredContent.report_id, ["waiting_for_approval"]);
  });

  it("a colleague sees an unpublished report only once it is published, with the same words as a report that doesn't exist", async () => {
    const started = await admin.call("start_year_end_report", { year: 2025 });
    const reportId = started.structuredContent.report_id;
    await waitForReport(admin, reportId, ["waiting_for_approval"]);

    const hidden = await member.call("get_report_status", { report_id: reportId });
    const missing = await member.call("get_report_status", { report_id: "00000000-0000-4000-8000-000000000000" });
    expect(hidden.isError).toBe(true);
    expect(hidden.content[0].text.replace(reportId, "X")).toBe(missing.content[0].text.replace("00000000-0000-4000-8000-000000000000", "X"));
    expect(JSON.stringify((await member.call("get_report_status")).structuredContent.reports)).not.toContain(reportId);

    await admin.confirmCall("approve_report", { report_id: reportId });
    await waitForReport(admin, reportId, ["published"]);
    const seen = await member.call("get_report_status", { report_id: reportId });
    expect(seen.isError, JSON.stringify(seen)).toBeFalsy();
    expect(seen.structuredContent.reports[0]).toMatchObject({ state: "published", started_by_you: false, year: 2025 });
  });

  it("refuses a future year before anything is recorded, and only an admin can approve", async () => {
    const future = await admin.call("start_year_end_report", { year: new Date().getUTCFullYear() + 1 });
    expect(future.isError).toBe(true);
    expect(future.content[0].text).toMatch(/hasn't happened yet/);
    // Any member may start one: it reads only what members can already read.
    const mine = await member.call("start_year_end_report", { year: 2024 });
    expect(mine.isError, JSON.stringify(mine)).toBeFalsy();
    const { report } = await waitForReport(member, mine.structuredContent.report_id, ["waiting_for_approval"]);
    expect(report.report.orders).toBe(0); // the demo data has no 2024 orders
    expect((await member.confirmCall("approve_report", { report_id: report.report_id })).content[0].text).toMatch(/403 Forbidden/);
  });
});

describe("3. durability: retries and failures", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("DurableOwner");
    await seedDemoSales(owner.orgId);
  });

  it("a step that fails twice (a Neon timeout, say) is retried, and the run finishes with the right totals", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORTS);
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 2" }, new Error("Neon timeout"), 2);
    });
    const started = await owner.call("start_year_end_report", { year: YEAR });
    const { report } = await waitForReport(owner, started.structuredContent.report_id, ["waiting_for_approval", "failed"]);
    expect(report.state).toBe("waiting_for_approval");
    expect(report.report.orders).toBe((await expectedTotals(owner.orgId)).orders);
    // Approve, so the next test's "already running" check doesn't find this one.
    await owner.confirmCall("approve_report", { report_id: report.report_id });
    await waitForReport(owner, report.report_id, ["published"]);
  });

  it("a step that keeps failing ends the run: the status names the step, a plain reason (no internals) and what to do next", async () => {
    await using introspector = await introspectWorkflow(env.SALES_REPORTS);
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("connect ECONNREFUSED secret-host.neon.tech"));
    });
    const started = await owner.call("start_year_end_report", { year: YEAR });
    const reportId = started.structuredContent.report_id;
    const [instance] = await introspector.get();
    await instance!.waitForStatus("errored");
    const { report, text } = await waitForReport(owner, reportId, ["failed"]);
    expect(report.problem).toEqual({
      step: "reading orders, page 1",
      reason: expect.stringMatching(/kept failing after 5 retries/),
      next: expect.stringMatching(/Start a new report with start_year_end_report/),
    });
    expect(report.current_step).toBe("failed while reading orders, page 1");
    expect(text).not.toContain("secret-host");
    // A failed run doesn't block a new one.
    const again = await owner.call("start_year_end_report", { year: YEAR });
    expect(again.structuredContent.already_running).toBe(false);
    expect((await owner.confirmCall("approve_report", { report_id: reportId })).content[0].text).toMatch(/can't be approved: it is failed/);
  });
});

describe("4. authority at run time and the tenant envelope", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("AuthorityOwner");
    await seedDemoSales(owner.orgId);
  });

  it("an approver demoted between approval and publish: the report is refused, not published", async () => {
    const approver = await join(owner, "LateApprover", "admin");
    await using introspector = await introspectWorkflow(env.SALES_REPORTS);
    // The first attempt of "publish" fails, so the run waits 10 seconds (the
    // step's real retry delay) before it tries again. The demotion lands in
    // that gap: after the approval was accepted, before the publish runs.
    await introspector.modifyAll(async (m) => {
      await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
    });
    const started = await owner.call("start_year_end_report", { year: YEAR });
    const reportId = started.structuredContent.report_id;
    await waitForReport(owner, reportId, ["waiting_for_approval"]);

    const approved = await approver.confirmCall("approve_report", { report_id: reportId });
    expect(approved.isError, JSON.stringify(approved)).toBeFalsy();
    await setRole(owner.orgId, approver.userId, "member");

    const [instance] = await introspector.get();
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toEqual({ state: "refused", reason: expect.stringMatching(/no longer an admin/) });
    const { report } = await waitForReport(owner, reportId, ["refused", "published"]);
    expect(report.state).toBe("refused");
    expect(report.problem.reason).toMatch(/no longer an admin of the company, so it was not published/);
    expect(report.published_at).toBeNull();
    expect((await reportRow(owner.orgId, reportId))!.approved_by).toBeNull();
  }, 180_000);

  it("a starter who left the company before the run started: refused at the first step, nothing read", async () => {
    const { reportId, params } = await recordDirect(owner);
    // The envelope names a person who is not (any more) a member.
    const gone = { ...params, envelope: { ...params.envelope, userId: "user-who-left" } };
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await env.SALES_REPORTS.create({ id: reportId, params: gone });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ state: "refused", reason: "The person who started this report is no longer a member of the company." });
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "refused", report: null });
  });

  it("nobody approves in time: the run records it as expired and ends", async () => {
    const { reportId, params } = await recordDirect(owner);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ state: "expired" });
    const row = await reportRow(owner.orgId, reportId);
    expect(row).toMatchObject({ state: "expired", ended_reason: expect.stringMatching(/Nobody approved it within 7 days/) });
    // The totals were saved before the wait, so the expired report still has them.
    expect(row!.report).toMatchObject({ year: YEAR });
  });

  it("a forged run naming another company's report can't touch it: every query runs as the envelope's own company", async () => {
    const other = await signUpAndConnect("OtherCompany");
    await seedDemoSales(other.orgId);
    const { reportId } = await recordDirect(owner);
    // Other's real envelope, owner's report id.
    const forged: ReportParams = { envelope: { orgId: other.orgId, userId: other.userId, requestId: "forged" }, report_id: reportId, year: YEAR };
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approver_id: other.userId, request_id: "forged" } });
    });
    await env.SALES_REPORTS.create({ id: reportId, params: forged });
    await instance.waitForStatus("complete");
    // Owner's report was never saved, approved or published...
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "building", report: null, approved_by: null });
    // ...and nothing was written under the other company either.
    expect(await asOwner(other.orgId, "SELECT 1 FROM sales_reports WHERE org_id = $1 AND report_id = $2", [other.orgId, reportId])).toEqual([]);
  });
});

/** Invites someone into `owner`'s company with a role, and connects them to it. */
async function join(owner: Connected, name: string, role: "member" | "admin"): Promise<Connected> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const invited = await owner.call("invite_member", { email, role });
  expect(invited.isError, JSON.stringify(invited)).toBeFalsy();
  await acceptInvitation(invited.structuredContent.invitation.accept_url, { name, email, password: PASSWORD }).catch(() => {});
  await verifyEmail(email);
  const accepted = await acceptInvitation(invited.structuredContent.invitation.accept_url, { email, password: PASSWORD });
  expect(accepted.status).toBe(200);
  return signUpAndConnect(name, { existing: { email, password: PASSWORD }, chooseOrgId: owner.orgId });
}
