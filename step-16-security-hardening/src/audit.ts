// The audit log (step 16): one row per tool call, in the company's own
// database (migration 017_audit_log.sql), plus one structured log line.
//
// What is recorded: the company, the user id, the AI app's client id, the
// request id, the tool, the outcome and how long it took. What is NEVER
// recorded: the token, any secret, the arguments (customer names, emails,
// CSV rows) and the result. A security team can answer "who did what, for
// which company, when?" without the log becoming a second copy of the data.

import { z } from "zod";
import type { Db } from "./db.js";
import type { TenantContext } from "./tenant.js";

export const AUDIT_OUTCOMES = ["ok", "error", "refused", "confirm"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
}

/** The outcome of a tool's answer, from its shape only (never its text). */
export function outcomeOf(result: unknown, marked?: "refused" | "confirm"): AuditOutcome {
  const r = result as { resultType?: string; isError?: boolean } | null;
  if (r?.resultType === "input_required") return "confirm";
  if (marked) return marked;
  if (r?.isError) return "error";
  return "ok";
}

/**
 * The structured log line (Workers Logs). Ids only: the same fields as the
 * table, so a line can be matched to a row. Never arguments or results.
 */
export function auditLogLine(tenant: Pick<TenantContext, "orgId" | "userId" | "clientId" | "requestId">, entry: AuditEntry) {
  return {
    audit: true,
    org: tenant.orgId,
    user: tenant.userId,
    client: tenant.clientId,
    requestId: tenant.requestId,
    tool: entry.tool,
    outcome: entry.outcome,
    ms: entry.durationMs,
  };
}

/** Writes one row. Runs inside forTenant, so row-level security checks the company. */
export async function writeAudit(db: Db, tenant: Pick<TenantContext, "orgId" | "userId" | "clientId" | "requestId">, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (org_id, user_id, client_id, request_id, tool, outcome, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [tenant.orgId, tenant.userId, tenant.clientId.slice(0, 500), tenant.requestId, entry.tool, entry.outcome, Math.max(0, Math.round(entry.durationMs))],
  );
}

export const AuditRowSchema = z.object({
  at: z.string(),
  user_id: z.string(),
  client_id: z.string(),
  tool: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES),
  duration_ms: z.number(),
});
export type AuditRow = z.infer<typeof AuditRowSchema>;

/** The company's newest calls first (list_audit_log). */
export async function readAudit(db: Db, orgId: string, opts: { tool?: string; limit: number }): Promise<AuditRow[]> {
  const { rows } = await db.query<{ at: Date; user_id: string; client_id: string; tool: string; outcome: AuditOutcome; duration_ms: number }>(
    `SELECT at, user_id, client_id, tool, outcome, duration_ms
       FROM audit_log
      WHERE org_id = $1 AND ($2::text IS NULL OR tool = $2)
      ORDER BY at DESC, seq DESC
      LIMIT $3`,
    [orgId, opts.tool ?? null, opts.limit],
  );
  return rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
}
