// Logs and traces (step 17): the ONE place the server writes a tool call's
// log line and opens a custom trace span.
//
// Three things, each for a different question (OBSERVABILITY.md):
// - A structured LOG LINE per tool call (Workers Logs): one JSON object with
//   the tool, company, user, AI app, request id, outcome, error type and
//   duration. Search and count them in the dashboard ("every error for this
//   company today", "the slowest tools this week").
// - Custom TRACE SPANS (Workers traces) around the parts a tool call waits
//   on: the database transaction, a queue send, a Workflow call. One trace
//   shows where the time went (book lesson 17.10, field guide F7).
// - METRICS (requests, errors, CPU time) come from Cloudflare itself; there
//   is no code for them.
//
// What never goes in a log line or a span attribute: tokens, secrets,
// passwords, tool arguments, results, customer names, emails or any other
// personal data. Only ids (company, user, client, request) and the shape of
// the outcome. The company and user ids are opaque ids, not names, so a log
// search can find one company's calls without the log being a copy of its
// data (book lesson 18.16).

import { tracing } from "cloudflare:workers";
import type { AuditOutcome } from "./audit.js";
import type { TenantContext } from "./tenant.js";

/**
 * Why a tool call failed, as a short fixed word a log search can count.
 * null when the call didn't fail (ok, or a confirmation question).
 */
export const ERROR_TYPES = [
  "database", // Neon (through Hyperdrive) didn't answer or refused a query
  "rate_limit", // the per-user write limit (step 11)
  "durable_object", // the user's UserState object couldn't be reached
  "queue", // a queue send failed
  "workflow", // starting or signalling a Workflow failed
  "ai", // Workers AI (embeddings) didn't answer
  "refused", // a 403 for the role, or a confirmation that failed
  "tool_error", // any other clear, recoverable error the tool returned
  "exception", // the tool threw: a bug, since tools return errors, not throw
] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];

// A WeakMap, like MARKED in src/refused.ts: it labels the result object
// itself, keeps nothing alive, and adds no field the client would see.
const LABELS = new WeakMap<object, ErrorType>();

/** Labels an error result with why it failed, for the log line. Returns it unchanged. */
export function markError<T extends object>(result: T, type: ErrorType): T {
  LABELS.set(result, type);
  return result;
}

/** The error type of one call, from its outcome and (if any) the label on its result. */
export function errorTypeOf(outcome: AuditOutcome, result: unknown): ErrorType | null {
  if (outcome === "ok" || outcome === "confirm") return null;
  if (outcome === "refused") return "refused";
  if (result === undefined) return "exception";
  return LABELS.get(result as object) ?? "tool_error";
}

/** The fields of one tool-call log line. Ids and counts only. */
export interface ToolCallLine {
  event: "tool_call";
  tool: string;
  org: string;
  user: string;
  client: string;
  request_id: string;
  tier: TenantContext["tier"];
  outcome: AuditOutcome;
  error_type: ErrorType | null;
  duration_ms: number;
}

export function toolCallLine(
  tenant: Pick<TenantContext, "orgId" | "userId" | "clientId" | "requestId" | "tier">,
  call: { tool: string; outcome: AuditOutcome; errorType: ErrorType | null; durationMs: number },
): ToolCallLine {
  return {
    event: "tool_call",
    tool: call.tool,
    org: tenant.orgId,
    user: tenant.userId,
    // The AI app's client id is a URL (CIMD) or a registered id: not personal.
    client: tenant.clientId.slice(0, 200),
    request_id: tenant.requestId,
    tier: tenant.tier,
    outcome: call.outcome,
    error_type: call.errorType,
    duration_ms: Math.max(0, Math.round(call.durationMs)),
  };
}

/**
 * Writes the line. ONE object, not a message plus an object: Workers Logs
 * then stores each field on its own, so the dashboard can filter on
 * `tool`, `outcome` or `error_type` and group by them.
 */
export function logToolCall(line: ToolCallLine): void {
  if (line.outcome === "error") console.error(line);
  else console.log(line);
}

/** Span attributes: plain values only, so nothing nested (and nothing personal) slips in. */
export type SpanAttributes = Record<string, string | number | boolean>;

/**
 * Runs `work` inside a custom span named `name`. Spans the runtime makes by
 * itself inside it (fetch, Durable Object calls, Hyperdrive) nest under it.
 * The span ends when `work` settles; a throw is recorded on the span and
 * thrown on unchanged.
 *
 * Where tracing isn't on (a runtime without the API), it just runs `work`:
 * a span must never be the reason a tool call fails.
 */
export async function traced<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  if (typeof tracing?.enterSpan !== "function") return work();
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work();
    } catch (error) {
      // The error's class and code only: a message can quote a row.
      const e = error as { name?: string; code?: string | number };
      span.recordException({ name: e.name ?? "Error", code: e.code ?? "unknown" });
      span.setAttribute("error", true);
      throw error;
    }
  });
}

/** Adds attributes to the span that is active now (the tool call's), if any. */
export function annotateSpan(attributes: SpanAttributes): void {
  if (typeof tracing?.getActiveSpan !== "function") return;
  tracing.getActiveSpan()?.setAttributes(attributes);
}
