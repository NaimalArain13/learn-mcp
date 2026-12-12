// Step 14: sales reports as MCP tasks (the Tasks extension), backed by the
// step 13 Workflow.
//
// 1. The pieces: periods of months, and how a row (plus the Workflow's
//    status) becomes a task in each state.
// 2. The lifecycle through /mcp, as a client that declares Tasks: a task
//    handle at once, tasks/get with real progress, completed with the report
//    as the tool's result; input_required with a form that states the size,
//    answered with tasks/update; a "no" cancels it.
// 3. The fallback for clients without Tasks: a report_id and get_report_status,
//    a two-call confirmation for a long period, and -32021 on every task method.
// 4. Cancellation terminates the Workflow run, and nothing written later can
//    bring the report back.
// 5. Ownership: a colleague's task, another company's task, a year-end report
//    and a made-up id all get the same "Task not found", from tasks/get,
//    tasks/update and tasks/cancel, and nothing changes.
// 6. Authority at run time: the person is removed while the task waits in
//    input_required, and the task is cancelled instead of continuing; an
//    answer that names someone else cancels it too.
import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db.js";
import { CONFIRM_KEY, TASKS_EXTENSION_ID, TASK_POLL_MS, taskFor } from "../../src/report-tasks.js";
import { CONFIRMATION_EVENT, endReport, mergePages, monthsIn, periodDates, recordReport, saveReport, type ReportRow } from "../../src/reports.js";
import { acceptInvitation, asOwner, seedDemoSales, signUpAndConnect, verifyEmail, type Connected } from "../helpers.js";

const PASSWORD = "correct-horse-battery";
/** Six months: no confirmation needed. */
const SHORT = { from_month: "2026-01", to_month: "2026-06" };
/** Eighteen months (the demo data is Dec 2025 to Nov 2026): asks first. */
const LONG = { from_month: "2025-07", to_month: "2026-12" };
const NOT_FOUND = -32602;
const MISSING_CAPABILITY = -32021;

/** Polls tasks/get until the task reaches one of `statuses`. */
async function waitForTask(user: Connected, taskId: string, statuses: string[], seen: string[] = [], timeoutMs = 120_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await user.tasksRpc("tasks/get", { taskId });
    expect(res.error, JSON.stringify(res)).toBeUndefined();
    if (res.result.statusMessage) seen.push(res.result.statusMessage);
    if (statuses.includes(res.result.status)) return res.result;
    if (Date.now() > deadline) throw new Error(`task ${taskId} never reached ${statuses.join("/")}: ${JSON.stringify(res.result)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The period's totals worked out another way: one plain SQL sum, as the owner. */
async function expectedTotals(orgId: string, from: string, to: string) {
  const { start, end } = periodDates({ from, to });
  const [row] = await asOwner<{ orders: number; revenue: string }>(
    orgId,
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0)::text AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.ordered_on >= $2::date AND o.ordered_on < $3::date`,
    [orgId, start, end],
  );
  return { orders: row!.orders, revenue: Number(row!.revenue) };
}

async function reportRow(orgId: string, reportId: string) {
  const [row] = await asOwner<{ state: string; kind: string; ended_reason: string | null; report: any; orders_total: number | null }>(
    orgId,
    "SELECT state, kind, ended_reason, report, orders_total FROM sales_reports WHERE org_id = $1 AND report_id = $2",
    [orgId, reportId],
  );
  return row;
}

/** Starts a task as a Tasks client and returns the CreateTaskResult. */
async function startTask(user: Connected, args: Record<string, unknown>): Promise<any> {
  const res = await user.tasksRpc("tools/call", { name: "generate_sales_report", arguments: args });
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  expect(res.result.resultType, JSON.stringify(res.result)).toBe("task");
  return res.result;
}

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

// ---------------------------------------------------------------------------

describe("1. the pieces", () => {
  it("walks months across a year end, gives SQL dates with an exclusive end, and fills every month of the report", () => {
    expect(monthsIn({ from: "2025-11", to: "2026-02" })).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(monthsIn({ from: "2025-07", to: "2026-12" })).toHaveLength(18);
    expect(periodDates({ from: "2025-11", to: "2025-12" })).toEqual({ start: "2025-11-01", end: "2026-01-01" });
    const report = mergePages({ from: "2025-11", to: "2026-02" }, []);
    expect(report.by_month.map((m) => m.month)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(report).toMatchObject({ year: 2025, period: { from: "2025-11", to: "2026-02" }, orders: 0 });
    // A calendar year still gives step 13's twelve months.
    expect(mergePages(2026, []).by_month).toHaveLength(12);
  });

  const row = (over: Partial<ReportRow>): ReportRow => ({
    report_id: "6b1f2c4e-0000-4000-8000-000000000001",
    kind: "task",
    period: { from: "2025-07", to: "2026-12" },
    orders_total: 1180,
    updated_at: "2026-12-08T10:00:05Z",
    started_by: "u1",
    year: 2025,
    state: "building",
    current_step: "reading orders, page 3",
    pages_read: 2,
    orders_read: 500,
    report: null,
    approved_by: null,
    published_at: null,
    ended_reason: null,
    started_at: "2026-12-08T10:00:00Z",
    ...over,
  });
  const running = { status: "running" as const, error: undefined };

  it("maps each state to a task: working with real progress, input_required with a form, completed with the result, failed and cancelled with reasons", () => {
    const working = taskFor(row({}), running);
    expect(working).toMatchObject({ taskId: row({}).report_id, status: "working", createdAt: "2026-12-08T10:00:00Z", lastUpdatedAt: "2026-12-08T10:00:05Z", pollIntervalMs: TASK_POLL_MS });
    expect(working.statusMessage).toBe("reading orders, page 3: 500 of 1,180 orders read (42%).");

    const asking = taskFor(row({ state: "waiting_for_confirmation" }), running) as any;
    expect(asking.status).toBe("input_required");
    const request = asking.inputRequests[CONFIRM_KEY];
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain("18 months (2025-07 to 2026-12), 1,180 orders");
    expect(request.params.requestedSchema.properties.confirm.type).toBe("boolean");

    const report = mergePages({ from: "2025-07", to: "2026-12" }, []);
    const done = taskFor(row({ state: "ready", report }), null) as any;
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent).toMatchObject({ state: "ready", report: { period: { from: "2025-07" } } });
    expect(done.result.content[0].text).toContain("is ready");

    expect(taskFor(row({ state: "cancelled", ended_reason: "Cancelled at your request." }), null)).toMatchObject({ status: "cancelled", statusMessage: "Cancelled at your request." });
  });

  it("a run that died in Cloudflare is failed; only messages written for users are shown", () => {
    const db = taskFor(row({}), { status: "errored", error: { name: "Error", message: 'relation "orders" timed out at 10.0.0.5' } }) as any;
    expect(db.status).toBe("failed");
    expect(JSON.stringify(db)).not.toContain("10.0.0.5");
    expect(db.error.message).toMatch(/kept failing after 5 retries/);
    const own = taskFor(row({}), { status: "errored", error: { name: "ReportError", message: "Too many orders for one run." } }) as any;
    expect(own.error.message).toBe("Too many orders for one run.");
    expect(taskFor(row({}), null)).toMatchObject({ status: "failed" });
    expect(taskFor(row({}), { status: "terminated", error: undefined })).toMatchObject({ status: "failed" });
  });

  it("a cancelled task stays cancelled: a late save (a step already running) changes nothing", async () => {
    const owner = await signUpAndConnect("PiecesTaskOwner");
    const reportId = crypto.randomUUID();
    const route = { orgId: owner.orgId, database: "HYPERDRIVE" };
    await forTenant(route, (db) => recordReport(db, owner.orgId, { reportId, userId: owner.userId, requestId: "t", year: 2026, kind: "task", period: { from: "2026-01", to: "2026-03" } }));
    expect(await forTenant(route, (db) => endReport(db, owner.orgId, reportId, "cancelled", "Cancelled at your request."))).toBe("cancelled");
    await forTenant(route, (db) => saveReport(db, owner.orgId, reportId, mergePages({ from: "2026-01", to: "2026-03" }, [])));
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "cancelled", report: null, kind: "task" });
  });
});

describe("2. the task lifecycle, as a client that speaks Tasks", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("TaskOwner");
    await seedDemoSales(owner.orgId);
  });

  it("declares the Tasks extension in its capabilities", async () => {
    const res = await owner.tasksRpc("server/discover");
    expect(res.result.capabilities.extensions).toHaveProperty(TASKS_EXTENSION_ID);
  });

  it("returns a task handle at once, shows real progress, then completes with the report as the tool's result", async () => {
    const created = await startTask(owner, SHORT);
    expect(created.taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created).toMatchObject({ status: "working", pollIntervalMs: TASK_POLL_MS });
    expect(typeof created.ttlMs).toBe("number");
    // No tool output in a handle (the SDK may add an empty content list).
    expect(created.content ?? []).toEqual([]);

    // tasks/get finds it straight away (the row exists before the answer).
    const first = await owner.tasksRpc("tasks/get", { taskId: created.taskId });
    expect(first.result).toMatchObject({ resultType: "complete", taskId: created.taskId });

    const seen: string[] = [];
    const done = await waitForTask(owner, created.taskId, ["completed", "failed", "cancelled"], seen);
    expect(done.status, JSON.stringify(done)).toBe("completed");
    const expected = await expectedTotals(owner.orgId, SHORT.from_month, SHORT.to_month);
    expect(done.result.structuredContent.report).toMatchObject({ orders: expected.orders, period: { from: "2026-01", to: "2026-06" } });
    expect(done.result.structuredContent.report.revenue).toBeCloseTo(expected.revenue, 2);
    expect(done.result.structuredContent.report.by_month).toHaveLength(6);
    expect(done.result.content[0].text).toContain("2026-01 to 2026-06");
    // Progress was real: counted orders, never a made-up percentage.
    for (const message of seen.filter((m) => m.includes("orders read"))) expect(message).toMatch(new RegExp(`of ${expected.orders} orders read`));
    expect(await reportRow(owner.orgId, created.taskId)).toMatchObject({ kind: "task", state: "ready", orders_total: expected.orders });

    // Polling a finished task again gives the same answer.
    const again = await owner.tasksRpc("tasks/get", { taskId: created.taskId });
    expect(again.result.status).toBe("completed");
  });

  it("asks before a period longer than a year: input_required with a form stating the size; yes runs it", async () => {
    const created = await startTask(owner, LONG);
    const asking = await waitForTask(owner, created.taskId, ["input_required"]);
    const total = (await expectedTotals(owner.orgId, LONG.from_month, LONG.to_month)).orders;
    const request = asking.inputRequests[CONFIRM_KEY];
    expect(request.method).toBe("elicitation/create");
    expect(request.params.message).toContain(`18 months (2025-07 to 2026-12), ${total.toLocaleString("en-US")} orders`);
    // Nothing is read while it waits.
    expect(await reportRow(owner.orgId, created.taskId)).toMatchObject({ state: "waiting_for_confirmation", report: null });

    // A response to a key that was never asked is ignored (still waiting).
    const stray = await owner.tasksRpc("tasks/update", { taskId: created.taskId, inputResponses: { not_asked: { action: "accept", content: { confirm: true } } } });
    expect(stray.result).toEqual(expect.objectContaining({ resultType: "complete" }));
    expect((await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result.status).toBe("input_required");

    const answered = await owner.tasksRpc("tasks/update", { taskId: created.taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect(answered.error, JSON.stringify(answered)).toBeUndefined();
    const done = await waitForTask(owner, created.taskId, ["completed", "failed", "cancelled"]);
    expect(done.status, JSON.stringify(done)).toBe("completed");
    expect(done.result.structuredContent.report.by_month).toHaveLength(18);
    expect(done.result.structuredContent.report.orders).toBe(total);
  });

  it("a 'no' (or a declined form) cancels it with a clear reason, and nothing is read", async () => {
    for (const response of [{ action: "accept", content: { confirm: false } }, { action: "decline" }]) {
      const created = await startTask(owner, LONG);
      await waitForTask(owner, created.taskId, ["input_required"]);
      await owner.tasksRpc("tasks/update", { taskId: created.taskId, inputResponses: { [CONFIRM_KEY]: response } });
      const ended = await waitForTask(owner, created.taskId, ["cancelled", "completed"]);
      expect(ended.status).toBe("cancelled");
      expect(ended.statusMessage).toMatch(/chose not to run this report/);
      expect(await reportRow(owner.orgId, created.taskId)).toMatchObject({ state: "cancelled", report: null });
    }
  });

  it("refuses bad periods before anything is recorded", async () => {
    const before = await asOwner(owner.orgId, "SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1", [owner.orgId]);
    for (const [args, words] of [
      [{ from_month: "2026-06", to_month: "2026-01" }, /after to_month/],
      [{ from_month: "2026-01", to_month: "2099-01" }, /hasn't finished yet/],
      [{ from_month: "2023-01", to_month: "2026-01" }, /more than one report covers/],
    ] as const) {
      const res = await owner.tasksRpc("tools/call", { name: "generate_sales_report", arguments: args });
      expect(res.result.isError, JSON.stringify(res)).toBe(true);
      expect(res.result.content[0].text).toMatch(words);
    }
    expect(await asOwner(owner.orgId, "SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1", [owner.orgId])).toEqual(before);
  });
});

describe("3. the fallback for clients without Tasks", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("FallbackOwner");
    await seedDemoSales(owner.orgId);
  });

  it("gives a report_id (never a task) and get_report_status follows it to ready, with the report", async () => {
    const res = await owner.call("generate_sales_report", SHORT);
    expect(res.resultType).not.toBe("task");
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
    const reportId = res.structuredContent.report_id;
    expect(res.structuredContent).toMatchObject({ started: true, state: "building" });
    expect(res.content[0].text).toContain("get_report_status");
    const deadline = Date.now() + 120_000;
    let status: any;
    for (;;) {
      status = (await owner.call("get_report_status", { report_id: reportId })).structuredContent.reports[0];
      if (status.state !== "building") break;
      if (Date.now() > deadline) throw new Error("never finished");
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(status).toMatchObject({ kind: "task", state: "ready", period: { from: "2026-01", to: "2026-06" }, problem: null });
    expect(status.report.by_month).toHaveLength(6);
    expect(status.orders_total).toBe(status.orders_read);
  });

  it("a long period takes two calls: first the size and nothing started, then confirm_large runs it without asking", async () => {
    const first = await owner.call("generate_sales_report", LONG);
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ started: false, months: 18 });
    expect(first.content[0].text).toMatch(/Nothing was started yet.*Ask the person/s);
    expect(await asOwner(owner.orgId, "SELECT 1 FROM sales_reports WHERE org_id = $1", [owner.orgId]).then((r) => r.length)).toBe(1); // only the test above

    const second = await owner.call("generate_sales_report", { ...LONG, confirm_large: true });
    expect(second.structuredContent.started).toBe(true);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, second.structuredContent.report_id);
    await instance.waitForStatus("complete");
    expect(await reportRow(owner.orgId, second.structuredContent.report_id)).toMatchObject({ state: "ready", report: { orders: first.structuredContent.orders } });
  });

  it("answers every task method with -32021 (missing capability) when the client didn't declare Tasks", async () => {
    const task = await startTask(owner, SHORT);
    for (const [method, params] of [
      ["tasks/get", { taskId: task.taskId }],
      ["tasks/update", { taskId: task.taskId, inputResponses: {} }],
      ["tasks/cancel", { taskId: task.taskId }],
    ] as const) {
      const res = await owner.rpc(method, params);
      expect(res.error?.code, `${method} ${JSON.stringify(res)}`).toBe(MISSING_CAPABILITY);
    }
  });
});

describe("4. cancellation stops the work", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("CancelOwner");
    await seedDemoSales(owner.orgId);
  });

  it("tasks/cancel marks the task cancelled and terminates its Workflow run", async () => {
    const created = await startTask(owner, LONG);
    await waitForTask(owner, created.taskId, ["input_required"]);
    const cancelled = await owner.tasksRpc("tasks/cancel", { taskId: created.taskId });
    expect(cancelled.result).toEqual(expect.objectContaining({ resultType: "complete" }));

    const instance = await env.SALES_REPORTS.get(created.taskId);
    expect((await instance.status()).status).toBe("terminated");
    const task = (await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result;
    expect(task).toMatchObject({ status: "cancelled", statusMessage: "Cancelled at your request." });
    expect(await reportRow(owner.orgId, created.taskId)).toMatchObject({ state: "cancelled", report: null });

    // An answer arriving after the cancel changes nothing.
    await owner.tasksRpc("tasks/update", { taskId: created.taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect((await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result.status).toBe("cancelled");
    // Cancelling again is acknowledged and changes nothing.
    expect((await owner.tasksRpc("tasks/cancel", { taskId: created.taskId })).result.resultType).toBe("complete");
  });

  it("cancelling a finished task leaves it completed", async () => {
    const created = await startTask(owner, SHORT);
    await waitForTask(owner, created.taskId, ["completed"]);
    await owner.tasksRpc("tasks/cancel", { taskId: created.taskId });
    expect((await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result.status).toBe("completed");
  });
});

describe("5. ownership: only the person who started a task can see or touch it", () => {
  let owner: Connected;
  let colleague: Connected;
  let stranger: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("OwnTaskOwner");
    await seedDemoSales(owner.orgId);
    colleague = await join(owner, "OwnTaskAdmin", "admin");
    stranger = await signUpAndConnect("OwnTaskStranger");
  });

  it("another company, a colleague (even an admin), a year-end report and a made-up id all get the same Task not found", async () => {
    const created = await startTask(owner, LONG);
    await waitForTask(owner, created.taskId, ["input_required"]);
    const yearEnd = (await owner.call("start_year_end_report", { year: 2026 })).structuredContent.report_id;

    const tries: [Connected, string][] = [
      [stranger, created.taskId],
      [colleague, created.taskId],
      [owner, yearEnd],
      [owner, crypto.randomUUID()],
      [owner, "not-a-task-id"],
    ];
    const answers = new Set<string>();
    for (const [who, taskId] of tries) {
      for (const [method, params] of [
        ["tasks/get", { taskId }],
        ["tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }],
        ["tasks/cancel", { taskId }],
      ] as const) {
        const res = await who.tasksRpc(method, params);
        expect(res.error?.code, `${method} ${JSON.stringify(res)}`).toBe(NOT_FOUND);
        answers.add(res.error.message);
      }
    }
    expect([...answers]).toEqual(["Task not found"]);
    // None of it changed the task: still waiting for its owner's answer.
    expect((await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result.status).toBe("input_required");
    expect((await (await env.SALES_REPORTS.get(created.taskId)).status()).status).not.toBe("terminated");
    // A task report is private: not in the admin colleague's list either.
    const listed = await colleague.call("get_report_status", {});
    expect(JSON.stringify(listed)).not.toContain(created.taskId);
    await owner.tasksRpc("tasks/cancel", { taskId: created.taskId });
  });
});

describe("6. authority at run time", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("AuthorityTaskOwner");
    await seedDemoSales(owner.orgId);
  });

  it("the person is removed while the task waits in input_required: the task is cancelled with a clear reason, never built", async () => {
    const member = await join(owner, "LeavingMember", "member");
    const created = await startTask(member, LONG);
    await waitForTask(member, created.taskId, ["input_required"]);

    // Their answer is in flight when they are removed from the company.
    const removed = await owner.confirmCall("remove_member", { email: member.email });
    expect(removed.isError, JSON.stringify(removed)).toBeFalsy();
    // They can't reach the task any more (their company access is gone)...
    const late = await member.tasksRpc("tasks/update", { taskId: created.taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect(late.result).toBeUndefined();
    // ...and an answer that was already on its way (sent straight to the run
    // here) doesn't let it continue: the run checks membership NOW.
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, created.taskId);
    await (await env.SALES_REPORTS.get(created.taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload: { user_id: member.userId, request_id: "in-flight", confirmed: true } });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ state: "cancelled", reason: expect.stringMatching(/removed from the company while it waited/) });
    expect(await reportRow(owner.orgId, created.taskId)).toMatchObject({
      state: "cancelled",
      report: null,
      ended_reason: "The person who asked for this report was removed from the company while it waited for their answer, so it was cancelled.",
    });
  });

  it("an answer that names someone else cancels the task instead of running it", async () => {
    const created = await startTask(owner, LONG);
    await waitForTask(owner, created.taskId, ["input_required"]);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, created.taskId);
    await (await env.SALES_REPORTS.get(created.taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload: { user_id: "someone-else", request_id: "forged", confirmed: true } });
    await instance.waitForStatus("complete");
    const task = (await owner.tasksRpc("tasks/get", { taskId: created.taskId })).result;
    expect(task).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/didn't come from the person who asked/) });
    expect((await reportRow(owner.orgId, created.taskId))!.report).toBeNull();
  });

  it("nobody answers in time: cancelled, with what to do next", async () => {
    const reportId = crypto.randomUUID();
    await forTenant({ orgId: owner.orgId, database: "HYPERDRIVE" }, (db) =>
      recordReport(db, owner.orgId, { reportId, userId: owner.userId, requestId: "t", year: 2025, kind: "task", period: { from: LONG.from_month, to: LONG.to_month } }),
    );
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for confirmation" });
    });
    await env.SALES_REPORTS.create({
      id: reportId,
      params: { envelope: { orgId: owner.orgId, userId: owner.userId, requestId: "t" }, report_id: reportId, year: 2025, kind: "task", period: { from: LONG.from_month, to: LONG.to_month }, confirm: true },
    });
    await instance.waitForStatus("complete");
    expect(await reportRow(owner.orgId, reportId)).toMatchObject({ state: "cancelled", ended_reason: expect.stringMatching(/Nobody confirmed it within 1 day/), report: null });
  });
});
