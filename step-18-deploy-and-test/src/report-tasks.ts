// Sales reports as MCP tasks (step 14): the Tasks extension
// (io.modelcontextprotocol/tasks) in front of the step 13 Workflow.
//
// The task lifecycle, as a client that speaks Tasks sees it:
//
//   tools/call generate_sales_report   -> a task handle at once (resultType
//                                         "task", status working)
//   tasks/get  (every pollIntervalMs)  -> working, with real progress in
//                                         statusMessage ("page 3, 750 of
//                                         1,180 orders")
//                                      -> input_required, for a period longer
//                                         than a year: an elicitation form
//                                         that states the size
//   tasks/update (the person's answer) -> the Workflow resumes, or cancels
//   tasks/get                          -> completed, with the report as the
//                                         tool's result; or failed (with a
//                                         plain reason) or cancelled
//   tasks/cancel (any time)            -> the row is marked cancelled and
//                                         the Workflow run is terminated
//
// Where the state lives: nowhere in this Worker. A task id IS the report id,
// which IS the Workflow instance id, and the row in sales_reports (Neon) says
// who owns it and where it is. So any copy of this stateless Worker can
// answer any tasks/get: it reads the row and, for a run still going, the
// Workflow's own status. Nothing is kept in memory between requests.
//
// Ownership: every tasks/get, tasks/update and tasks/cancel first finds the
// row inside the caller's company transaction (row-level security), then
// requires that the caller is the person who started it. Another company's
// task, a colleague's task, a step 13 year-end report and an id that doesn't
// exist all get the same "Task not found" (-32602), and the Workflow
// instance behind a foreign id is never looked up.
//
// MCP SDK v2 serves the core protocol but has no Tasks runtime (it says so:
// "task methods ... have no SDK runtime"), so this file registers the three
// task methods on each request's server by hand, with a Zod schema for each
// method's params, and declares the extension in the server's capabilities.
// The spec: https://modelcontextprotocol.io/extensions/tasks/overview

import { env } from "cloudflare:workers";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  acceptedContent,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db.js";
import { REPORT_ERROR, type Confirmation } from "./report-workflow.js";
import { CONFIRMATION_EVENT, answerReceived, endReport, findReport, monthsIn, periodLabel, reportAsText, type ReportRow } from "./reports.js";
import type { TenantContext } from "./tenant.js";

/** The extension's id, in capabilities on both sides. */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/** How long a task handle is good for. The row itself is kept for good. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How often the client should ask (tasks/get). */
export const TASK_POLL_MS = 2_000;
/** The one input request a report task can make. Unique for the task's life. */
export const CONFIRM_KEY = "confirm_report_size";

/** The confirmation form: one yes/no question. */
export const ConfirmFormSchema = z.object({
  confirm: z.boolean().describe("Yes, build this report"),
});

/** Did the client declare the Tasks extension on THIS request? */
export function clientSupportsTasks(ctx: Pick<ServerContext, "mcpReq">): boolean {
  // On the 2026-07-28 protocol, client capabilities travel in every
  // request's _meta, so the answer can differ from request to request.
  // (The SDK types the envelope as an open object, so read the key by name.)
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION_ID in caps.extensions);
}

// ---------------------------------------------------------------------------
// A row (plus the Workflow's status) as a task

type InstanceView = Pick<InstanceStatus, "status" | "error"> | null;

/** The task fields every status carries. */
function taskBase(row: ReportRow) {
  return {
    taskId: row.report_id,
    createdAt: row.started_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
  };
}

/** "page 3: 500 of 1,180 orders read (42%)". */
export function progressMessage(row: Pick<ReportRow, "current_step" | "orders_read" | "orders_total">): string {
  const total = row.orders_total;
  if (total === null) return `${row.current_step}.`;
  const pct = total === 0 ? 100 : Math.min(100, Math.floor((row.orders_read / total) * 100));
  return `${row.current_step}: ${row.orders_read.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} orders read (${pct}%).`;
}

/** The confirmation question, with the size stated. */
export function confirmationMessage(row: Pick<ReportRow, "period" | "orders_total" | "year">): string {
  const months = monthsIn(row.period).length;
  const orders = row.orders_total === null ? "an unknown number of" : row.orders_total.toLocaleString("en-US");
  return (
    `This sales report covers ${months} months (${row.period.from} to ${row.period.to}), ${orders} orders, more than a year of data, ` +
    "so it takes longer to build. Build it?"
  );
}

/** What the finished task returns: exactly what the tool would have returned. */
export function completedResult(row: ReportRow) {
  const report = row.report!;
  return {
    content: [{ type: "text" as const, text: `Sales report ${row.report_id} is ready.\n${reportAsText(report)}` }],
    structuredContent: { report_id: row.report_id, state: "ready", period: row.period, report },
  };
}

/**
 * The task for a row. The row says what our code knows; for a run that the
 * row says is still going, the Workflow's own status says whether it died
 * (errored after its retries, or stopped by an operator).
 */
export function taskFor(row: ReportRow, engine: InstanceView) {
  const base = taskBase(row);
  if (row.state === "building" || row.state === "waiting_for_confirmation") {
    if (!engine || engine.status === "errored" || engine.status === "terminated") {
      // Only messages written for users are shown (as in get_report_status).
      const reason = !engine
        ? "The run behind this report can't be found any more."
        : engine.status === "terminated"
          ? "The run was stopped by the server's operator."
          : engine.error?.name === REPORT_ERROR
            ? engine.error.message
            : "A step kept failing after 5 retries, usually because the sales database didn't answer.";
      return {
        ...base,
        status: "failed" as const,
        statusMessage: `Failed while ${row.current_step}. ${reason} Ask for the report again.`,
        error: { code: ProtocolErrorCode.InternalError, message: reason },
      };
    }
  }
  switch (row.state) {
    case "building":
      return { ...base, status: "working" as const, statusMessage: progressMessage(row) };
    case "waiting_for_confirmation":
      return {
        ...base,
        status: "input_required" as const,
        statusMessage: "Waiting for you to confirm the size of the report.",
        inputRequests: {
          [CONFIRM_KEY]: inputRequired.elicit({ message: confirmationMessage(row), requestedSchema: ConfirmFormSchema }),
        },
      };
    case "ready":
      return { ...base, status: "completed" as const, statusMessage: `Ready: ${periodLabel(row.report ?? row)}.`, result: completedResult(row) };
    case "failed":
      return {
        ...base,
        status: "failed" as const,
        statusMessage: row.ended_reason ?? "The report couldn't be built.",
        error: { code: ProtocolErrorCode.InternalError, message: row.ended_reason ?? "The report couldn't be built." },
      };
    default:
      // cancelled (and refused / expired, which a task never uses).
      return { ...base, status: "cancelled" as const, statusMessage: row.ended_reason ?? "Cancelled." };
  }
}

// ---------------------------------------------------------------------------
// The three task methods, on one request's server

const TaskIdSchema = z.string().min(1).max(100);
const GetTaskParams = z.object({ taskId: TaskIdSchema });
// inputResponses is read from ctx.mcpReq.inputResponses: the SDK lifts it out
// of params (it is the same field multi-round-trip requests use).
const UpdateTaskParams = z.object({ taskId: TaskIdSchema });
const CancelTaskParams = z.object({ taskId: TaskIdSchema });

/** The Workflow's status for a run, or null if it can't be found. */
async function engineStatus(reportId: string): Promise<InstanceView> {
  try {
    return await (await env.SALES_REPORTS.get(reportId)).status();
  } catch {
    return null;
  }
}

/**
 * Declares the Tasks extension and registers tasks/get, tasks/update and
 * tasks/cancel. Call it before the server connects, once per request (the
 * server is built per request, for one tenant).
 */
export function attachReportTasks(server: McpServer, tenant: TenantContext): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  /** The spec: a client that didn't declare Tasks gets -32021 on every task method. */
  function requireTasksClient(ctx: ServerContext) {
    if (!clientSupportsTasks(ctx)) {
      throw new MissingRequiredClientCapabilityError(
        { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
        "This method needs the Tasks extension (io.modelcontextprotocol/tasks) in the request's client capabilities.",
      );
    }
  }

  /**
   * The caller's own task, or "Task not found": the same words for another
   * company's task, a colleague's, a non-task report and a made-up id.
   */
  async function ownTask(taskId: string): Promise<ReportRow> {
    const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
    if (!z.uuid().safeParse(taskId).success) throw notFound();
    let row: ReportRow | null;
    try {
      // Inside the caller's company transaction: row-level security hides
      // every other company's rows, and the query filters by org_id too.
      row = await forTenant(tenant, (db) => findReport(db, tenant.orgId, taskId));
    } catch (error) {
      console.error("Task lookup failed", { org: tenant.orgId, requestId: tenant.requestId, code: (error as { code?: string }).code ?? "unknown" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database didn't answer just now. Ask again in a few seconds.");
    }
    if (!row || row.kind !== "task" || row.started_by !== tenant.userId) throw notFound();
    return row;
  }

  low.setRequestHandler("tasks/get", { params: GetTaskParams }, async ({ taskId }, ctx) => {
    requireTasksClient(ctx);
    const row = await ownTask(taskId);
    const going = row.state === "building" || row.state === "waiting_for_confirmation";
    return { resultType: "complete", ...taskFor(row, going ? await engineStatus(row.report_id) : null) };
  });

  low.setRequestHandler("tasks/update", { params: UpdateTaskParams }, async ({ taskId }, ctx) => {
    requireTasksClient(ctx);
    // Ownership first: only the person who started the task, in the same
    // company, can answer for it. Their user id goes in the event from
    // THEIR token, and the Workflow checks it again, and checks that they
    // are still a member, before it reads a single order.
    const row = await ownTask(taskId);
    // The spec: ignore responses for keys that aren't outstanding (already
    // answered, never asked), and acknowledge.
    const inputResponses = ctx.mcpReq.inputResponses;
    const view = inputResponse(inputResponses, CONFIRM_KEY);
    if (row.state !== "waiting_for_confirmation" || view.kind !== "elicit") return { resultType: "complete" };
    const confirmed = acceptedContent(inputResponses, CONFIRM_KEY, ConfirmFormSchema)?.confirm === true;
    const answer: Confirmation = { user_id: tenant.userId, request_id: tenant.requestId, confirmed };
    try {
      await (await env.SALES_REPORTS.get(row.report_id)).sendEvent({ type: CONFIRMATION_EVENT, payload: answer });
    } catch (error) {
      console.error("Couldn't deliver the confirmation", { org: tenant.orgId, requestId: tenant.requestId, report: row.report_id, message: (error as Error).message });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Your answer couldn't be delivered just now. Send it again in a few seconds.");
    }
    // Shown as working (not input_required) while the Workflow checks it.
    // Best effort: the Workflow does the same move itself.
    await forTenant(tenant, (db) => answerReceived(db, tenant.orgId, row.report_id)).catch(() => {});
    return { resultType: "complete" };
  });

  low.setRequestHandler("tasks/cancel", { params: CancelTaskParams }, async ({ taskId }, ctx) => {
    requireTasksClient(ctx);
    const row = await ownTask(taskId);
    if (row.state === "building" || row.state === "waiting_for_confirmation") {
      // 1. Mark it cancelled. From now on every write of the run is refused
      //    (each is guarded by state = 'building'), so even a step already
      //    running can't finish the report.
      try {
        await forTenant(tenant, (db) => endReport(db, tenant.orgId, row.report_id, "cancelled", "Cancelled at your request."));
      } catch {
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be cancelled just now. Try again in a few seconds.");
      }
      // 2. Stop the work itself: terminate the Workflow run.
      try {
        await (await env.SALES_REPORTS.get(row.report_id)).terminate();
      } catch (error) {
        // Already finished (or gone): nothing left to stop, and the row is
        // cancelled either way.
        console.warn("Terminate after cancel failed", { org: tenant.orgId, requestId: tenant.requestId, report: row.report_id, message: (error as Error).message });
      }
    }
    // Cancelling an ended task changes nothing; the spec asks for an ack.
    return { resultType: "complete" };
  });
}
