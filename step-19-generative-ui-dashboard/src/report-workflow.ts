// The year-end sales report as a Cloudflare Workflow (step 13).
//
// A Workflow is a job written as named steps. Each finished step's result is
// SAVED by Cloudflare. If the job is interrupted (a crash, a redeploy, a step
// that throws), Cloudflare runs run() again from the top, but every step that
// already finished is NOT run again: step.do() hands back its saved result.
// So a job of many steps picks up where it left off. This is called durable
// execution. (https://developers.cloudflare.com/workflows/)
//
// Two rules follow (https://developers.cloudflare.com/workflows/build/rules-of-workflows/):
// - Anything with an effect (a query, a write) goes INSIDE a step. Code
//   between steps may run again on every replay, so it only decides which
//   step comes next, from params and saved results.
// - A step can run more than once (its first attempt may have done its work
//   and then timed out), so every step must be safe to repeat: idempotent.
//
// The steps, in order:
//   check who started it    re-reads the starter's membership in D1 now;
//                            refuses the run if they left the company
//   read orders page 1..n   one page of the year's orders, added up in
//                            Neon; returns only the page's totals
//   compute totals          adds the pages up (pure: no I/O at all)
//   save report             stores the totals, state waiting_for_approval
//   wait for approval       step.waitForEvent: the instance sleeps, using no
//                            CPU, until approve_report sends the event (or 7
//                            days pass)
//   publish                 re-checks the approver (still an admin?) and the
//                            starter (still a member?) NOW, then publishes,
//                            or records why not
//   record expiry           only when nobody approved in time
//
// Every run carries the tenant envelope (company, starter, request) in its
// params, from the verified token, never a role, and every query runs
// through the tenant router (forTenant) for that company.
//
// Step 14: the same class runs generate_sales_report's MCP TASKS
// (src/report-tasks.ts). A task run has kind "task" and a period of months.
// It differs in three places:
//   - "check who started it" also counts the period's orders, so progress is
//     real and a confirmation can state the size;
//   - a period longer than a year, from a client that speaks Tasks, stops at
//     "ask for confirmation" and waits (step.waitForEvent, type
//     report-confirmation, 1 day) for the person's answer, which tasks/update
//     sends. "check the answer" then re-reads the starter's membership NOW:
//     a person removed while the task waited gets a cancelled task with a
//     clear reason, never a report. "No" or no answer cancels it too;
//   - "save report" makes it ready (the task is completed). No approval, no
//     publishing: the report is for the person who asked.
// Cancelling a task (tasks/cancel) marks the row cancelled and terminates
// the run. Every later write is guarded by state = 'building', so even a
// step already running when the cancel arrives can't bring the report back.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { forTenant } from "./db.js";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  MAX_PAGES,
  ORDERS_PER_PAGE,
  PeriodSchema,
  answerReceived,
  askForConfirmation,
  countOrders,
  endReport,
  mergePages,
  periodLabel,
  publishReport,
  readOrdersPage,
  recordOrdersTotal,
  recordProgress,
  saveReport,
  yearPeriod,
  type PageTotals,
  type Report,
} from "./reports.js";
import { TenantEnvelopeSchema, resumeFromEnvelope, routeForCompany, type TenantEnvelope } from "./tenant.js";

/** What start_year_end_report gives each run. Ids only, never a role. */
export const ReportParamsSchema = z.object({
  envelope: TenantEnvelopeSchema,
  report_id: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  // Step 14 (all optional, so step 13's runs read the same):
  /** "task": a generate_sales_report run (no approval). */
  kind: z.enum(["year_end", "task"]).optional(),
  /** The months a task covers. A year-end run covers `year`. */
  period: PeriodSchema.optional(),
  /** Ask the person before reading (a task over more than a year). */
  confirm: z.boolean().optional(),
});
export type ReportParams = z.infer<typeof ReportParamsSchema>;

/** What approve_report sends: the approver, from THEIR verified token. */
export const ApprovalSchema = z.object({
  approver_id: z.string().min(1).max(200),
  request_id: z.string().min(1).max(100),
});
export type Approval = z.infer<typeof ApprovalSchema>;

/** What tasks/update sends: the person's answer, and who gave it (from THEIR token). */
export const ConfirmationSchema = z.object({
  user_id: z.string().min(1).max(200),
  request_id: z.string().min(1).max(100),
  confirmed: z.boolean(),
});
export type Confirmation = z.infer<typeof ConfirmationSchema>;

/** The run's result, also what get_report_status reads for a finished run. */
export type ReportOutcome = { state: "published" | "refused" | "expired" | "ready" | "cancelled"; reason: string | null };

/**
 * The name of errors whose message is written for the user (and so may be
 * shown by get_report_status). Any other error's message stays in the logs.
 */
export const REPORT_ERROR = "ReportError";

// Retries for the steps that talk to Neon or D1: a sleeping Neon branch or a
// network blip usually passes within a minute. 10 s, 20 s, 40 s, 80 s, 160 s.
const DATABASE_STEP = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Checked outside any step: it reads only the params, so running it again
    // on a replay gives the same answer. Bad params can never succeed, so the
    // run fails at once instead of retrying.
    const parsed = ReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("This report run doesn't carry a valid company, person and year.", REPORT_ERROR);
    const { envelope, report_id: reportId, year } = parsed.data;
    const isTask = parsed.data.kind === "task";
    const period = parsed.data.period ?? yearPeriod(year);
    // A task that loses its person ends cancelled; a year-end run, refused.
    const endedBy = isTask ? ("cancelled" as const) : ("refused" as const);
    const env = this.env;

    // 1. Authority at run time: is the person who asked for it still in the
    //    company? Read now, not trusted from when they asked.
    const start = await step.do("check who started it", DATABASE_STEP, async () => {
      const resumed = await resumeFromEnvelope(env.DB, envelope);
      if (!resumed.ok) {
        const reason = "The person who started this report is no longer a member of the company.";
        await refuse(env, envelope, reportId, reason, endedBy);
        return { ok: false as const, reason, database: null };
      }
      await forTenant(resumed.tenant, async (db) => {
        // Step 14: count the orders once, for real progress (task runs only:
        // step 13's year-end runs stay exactly as they were).
        if (isTask) await recordOrdersTotal(db, envelope.orgId, reportId, await countOrders(db, envelope.orgId, period));
        await recordProgress(db, envelope.orgId, reportId, { currentStep: "reading orders, page 1", pagesRead: 0, ordersRead: 0 });
      });
      // Only the database binding is carried on, never the role: rights are
      // read again before the step that needs them.
      return { ok: true as const, reason: null, database: resumed.tenant.database };
    });
    if (!start.ok) return { state: endedBy, reason: start.reason };
    const route = { orgId: envelope.orgId, database: start.database };

    // Step 14: a long task asks first. The task shows input_required with a
    // form stating the size until tasks/update sends the person's answer.
    if (isTask && parsed.data.confirm) {
      await step.do("ask for confirmation", DATABASE_STEP, async () => {
        await forTenant(route, (db) => askForConfirmation(db, envelope.orgId, reportId));
        return true;
      });
      let answer: Confirmation | null = null;
      try {
        const received = await step.waitForEvent<Confirmation>("wait for confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
        const checked = ConfirmationSchema.safeParse(received.payload);
        answer = checked.success ? checked.data : null;
      } catch {
        answer = null; // timed out: nobody answered
      }
      // Authority at run time: check the answer and the person NOW, in a
      // step (it reads D1), right before any order is read.
      const verdict = await step.do("check the answer", DATABASE_STEP, async () => {
        let reason: string | null = null;
        if (!answer) reason = `Nobody confirmed it within ${CONFIRMATION_TIMEOUT}, so it was cancelled. Ask for the report again if it is still needed.`;
        else if (answer.user_id !== envelope.userId) reason = "The answer didn't come from the person who asked for the report, so it was cancelled.";
        else if (!(await resumeFromEnvelope(env.DB, envelope)).ok) {
          reason = "The person who asked for this report was removed from the company while it waited for their answer, so it was cancelled.";
        } else if (!answer.confirmed) reason = "You chose not to run this report, so it was cancelled.";
        if (reason) {
          await refuse(env, envelope, reportId, reason, "cancelled");
          return { go: false as const, reason };
        }
        await forTenant(route, async (db) => {
          // Working again (tasks/update usually did this already; doing it
          // twice changes nothing), before any page is read.
          await answerReceived(db, envelope.orgId, reportId);
          await recordProgress(db, envelope.orgId, reportId, { currentStep: "reading orders, page 1", pagesRead: 0, ordersRead: 0 });
        });
        return { go: true as const, reason: null };
      });
      if (!verdict.go) return { state: "cancelled", reason: verdict.reason };
    }

    // 2. The year's orders, a page per step. Each page's totals are saved by
    //    the Workflow, so after a crash on page 3, pages 1 and 2 are not read
    //    again. The loop decides the next page only from saved results, so a
    //    replay walks the same pages with the same names.
    const pages: PageTotals[] = [];
    let after = "0";
    for (let n = 1; ; n++) {
      if (n > MAX_PAGES) {
        throw new NonRetryableError(
          `${periodLabel({ year, period })} has more than ${(MAX_PAGES * ORDERS_PER_PAGE).toLocaleString("en-US")} orders, more than one report run reads. Ask the server's operator to raise the limit.`,
          REPORT_ERROR,
        );
      }
      const readSoFar = pages.reduce((s, p) => s + p.orders, 0);
      const page = await step.do(`read orders page ${n}`, DATABASE_STEP, async () =>
        // Reading is naturally safe to repeat. The progress line it writes
        // sets fixed values (pages n, orders so far), so a repeat writes the
        // same thing again.
        forTenant(route, async (db) => {
          const totals = await readOrdersPage(db, envelope.orgId, period, after);
          const done = totals.orders < ORDERS_PER_PAGE;
          await recordProgress(db, envelope.orgId, reportId, {
            currentStep: done ? "computing the totals" : `reading orders, page ${n + 1}`,
            pagesRead: n,
            ordersRead: readSoFar + totals.orders,
          });
          return totals;
        }),
      );
      pages.push(page);
      if (page.orders < ORDERS_PER_PAGE || page.last_order_id === null) break;
      after = page.last_order_id;
    }

    // 3. Pure arithmetic on saved results: the same pages give the same report.
    const report: Report = await step.do("compute totals", async () => mergePages(isTask ? period : year, pages));

    // 4. Store it. Guarded by state = 'building', so a repeat changes nothing.
    await step.do("save report", DATABASE_STEP, async () => {
      await forTenant(route, (db) => saveReport(db, envelope.orgId, reportId, report));
      return true;
    });

    // Step 14: a task report is finished here (ready: the task is completed).
    if (isTask) return { state: "ready", reason: null };

    // 5. Wait for an admin's approval. The instance is paused: no CPU, no
    //    connection, nothing in memory. It can wait days and survive any
    //    number of redeploys. If nobody approves in time, waitForEvent throws.
    let approval: Approval;
    try {
      const received = await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      const checked = ApprovalSchema.safeParse(received.payload);
      if (!checked.success) throw new NonRetryableError("The approval didn't name an approver.", REPORT_ERROR);
      approval = checked.data;
    } catch (error) {
      if (error instanceof NonRetryableError) throw error;
      const reason = `Nobody approved it within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.`;
      await step.do("record expiry", DATABASE_STEP, async () => {
        await forTenant(route, (db) => endReport(db, envelope.orgId, reportId, "expired", reason));
        return true;
      });
      return { state: "expired", reason };
    }

    // 6. Publish. Right before the write, in the same step, re-read BOTH
    //    people's rights: the approval may have been sent hours ago, and the
    //    approver may have been demoted (or the starter removed) since. If
    //    either right is gone, the report is refused, not published.
    return step.do("publish", DATABASE_STEP, async (): Promise<ReportOutcome> => {
      const approver = await resumeFromEnvelope(env.DB, { orgId: envelope.orgId, userId: approval.approver_id, requestId: approval.request_id });
      const starter = await resumeFromEnvelope(env.DB, envelope);
      let reason: string | null = null;
      if (!approver.ok) reason = "The admin who approved it is no longer a member of the company, so it was not published.";
      else if (approver.tenant.role !== "admin") reason = "The person who approved it is no longer an admin of the company, so it was not published.";
      else if (!starter.ok) reason = "The person who started it is no longer a member of the company, so it was not published.";
      if (reason) {
        const state = await refuse(env, envelope, reportId, reason);
        // A retry after an earlier attempt already published it: say so.
        return state === "published" ? { state: "published", reason: null } : { state: "refused", reason };
      }
      const state = await forTenant(route, (db) => publishReport(db, envelope.orgId, reportId, approval.approver_id));
      if (state === "published") return { state: "published", reason: null };
      // Ended some other way meanwhile (it can't be in this state normally).
      return { state: "refused", reason: `The report was ${state ?? "missing"}, so it was not published.` };
    });
  }
}

/**
 * Records a refusal in the company's own database. Uses routeForCompany(),
 * which checks no person: the person may be the reason for the refusal, and
 * the company must still learn why. It writes only the report's own row.
 */
async function refuse(env: Env, envelope: TenantEnvelope, reportId: string, reason: string, state: "refused" | "cancelled" = "refused") {
  const route = await routeForCompany(env.DB, envelope.orgId);
  if (!route.ok) throw new NonRetryableError("This company's database isn't set up correctly.", REPORT_ERROR);
  return forTenant(route.route, (db) => endReport(db, envelope.orgId, reportId, state, reason));
}
