// The tenant module: which company, which person, which role and which
// database a request is for, resolved once per request (book lessons 18.10
// and 18.12).
//
// - The company (org_id) comes only from the verified access token. The user
//   chose it on the choose-company page when they connected, and a token
//   speaks for that one company for its whole life. No tool, resource or
//   prompt takes a company or user id as input.
// - Membership and role are read from the member table on EVERY request, not
//   from the token. A token stays valid until it expires (up to an hour), so
//   reading the role from it would let a removed member keep working, or a
//   demoted admin keep admin rights, until then. Here the next call fails.
// - The tier (shared or dedicated) and the database binding come from the
//   tenant table (D1 migration 0002). A company with no row is shared-tier.
//
// Everything that names company data later (KV keys, Durable Object names,
// queue messages, Workflow params, tasks, events) is built from this context
// with the helpers at the end of this file, never by hand.

import { z } from "zod";
import type { Role } from "./auth.js";

export type Tier = "shared" | "dedicated";

/** One request's tenant: who, for which company, with which rights, where. */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /**
   * The Hyperdrive binding that reaches this company's database: HYPERDRIVE
   * (the shared database) or TENANT_DB_<NAME> (a dedicated one). Only the
   * tenant router (src/db.ts) reads it; tools never look at it.
   */
  database: string;
  /** The AI app that holds the token, for example ChatGPT's metadata URL. */
  clientId: string;
  /** A fresh id per request, carried into logs and background work. */
  requestId: string;
}

export type TenantResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 403; message: string };

/** The shared database's binding. Every company without a tenant row uses it. */
export const SHARED_DATABASE = "HYPERDRIVE";
/** Dedicated databases are bindings named TENANT_DB_<NAME>, nothing else. */
export const DEDICATED_DATABASE = /^TENANT_DB_[A-Z0-9_]{1,40}$/;

// Only the claims we rely on, checked rather than trusted for their shape.
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  org_id: z.string().min(1),
  azp: z.string().min(1),
});

const REMOVED =
  "403 Forbidden: you are no longer a member of the company this connection is for. " +
  "Ask its admin to invite you again, or reconnect and choose another company.";

/**
 * Looks up the user's CURRENT membership, role and the company's tier in one
 * query. Used for every /mcp request, and again by background work before
 * each consequential action (resumeFromEnvelope below).
 */
async function lookUp(
  db: D1Database,
  ids: { orgId: string; userId: string; clientId: string; requestId: string },
): Promise<TenantResult> {
  const row = await db
    .prepare(
      `SELECT m."role" AS role, t."tier" AS tier, t."databaseBinding" AS database
         FROM "member" m
         LEFT JOIN "tenant" t ON t."organizationId" = m."organizationId"
        WHERE m."userId" = ? AND m."organizationId" = ?
        LIMIT 1`,
    )
    .bind(ids.userId, ids.orgId)
    .first<{ role: string; tier: string | null; database: string | null }>();
  if (!row) return { ok: false, status: 403, message: REMOVED };

  // Better Auth stores roles as text (several can be comma-separated). Anything
  // that isn't admin (or owner) is treated as the least-privileged role, member.
  const roles = row.role.split(",").map((r) => r.trim());
  const role: Role = roles.includes("admin") || roles.includes("owner") ? "admin" : "member";

  // No tenant row: the shared database. A dedicated row must name a
  // TENANT_DB_ binding; anything else is a broken row, and we refuse rather
  // than quietly send the company's queries to the shared database.
  let tier: Tier = "shared";
  let database = SHARED_DATABASE;
  if (row.tier === "dedicated") {
    if (!row.database || !DEDICATED_DATABASE.test(row.database)) {
      return { ok: false, status: 403, message: "403 Forbidden: this company's database isn't set up correctly. Ask the server's operator." };
    }
    tier = "dedicated";
    database = row.database;
  }
  return { ok: true, tenant: { ...ids, role, tier, database } };
}

/** Resolves the tenant for one /mcp request from the verified token's claims. */
export async function resolveTenant(db: D1Database, claims: unknown, requestId: string = crypto.randomUUID()): Promise<TenantResult> {
  const parsed = ClaimsSchema.safeParse(claims);
  if (!parsed.success) {
    return { ok: false, status: 403, message: "403 Forbidden: this token doesn't name a user and a company. Remove the connector and connect it again." };
  }
  const { sub: userId, org_id: orgId, azp: clientId } = parsed.data;
  return lookUp(db, { orgId, userId, clientId, requestId });
}

// ---------------------------------------------------------------------------
// Tenant-scoped names. Later steps use these, and only these, to name things.

// A part of a key may not contain ":" (the separator), so no part can pretend
// to be another level of the key, such as "x:org:<other company>".
const KeyPart = z.string().min(1).max(200).regex(/^[^:\s]+$/, "A key part can't be empty or contain ':' or spaces.");

/**
 * A KV key (or cache key, or log prefix) that starts with the company:
 *   tenantKey(ctx, "settings")          -> "org:<orgId>:settings"
 *   tenantKey(ctx, "user", id, "draft") -> "org:<orgId>:user:<id>:draft"
 * Two companies can never share an entry, because the company is always first.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  for (const part of [ctx.orgId, ...parts]) KeyPart.parse(part);
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * The name of a Durable Object (step 11): one per person in a company, or one
 * for the whole company. Built from the verified context, never tool input.
 *   tenantObjectName(ctx)            -> "org:<orgId>:user:<userId>"
 *   tenantObjectName(ctx, "company") -> "org:<orgId>"
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  KeyPart.parse(ctx.orgId);
  if (scope === "company") return `org:${ctx.orgId}`;
  KeyPart.parse(ctx.userId);
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15), so the code that handles it later knows whose work it is. It holds ids
 * only, never a role: rights are re-checked when the work runs.
 */
export const TenantEnvelopeSchema = z.object({
  orgId: KeyPart,
  userId: KeyPart,
  requestId: z.string().min(1).max(100),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/**
 * Background work calls this right before each consequential action (a write,
 * a send, a payment). The person may have been removed or demoted since the
 * work started, so it reads their membership and role again, now. If the
 * right is gone, it returns ok: false with a reason to record, and the work
 * must stop.
 */
export async function resumeFromEnvelope(db: D1Database, envelope: unknown): Promise<TenantResult> {
  const parsed = TenantEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) return { ok: false, status: 403, message: "403 Forbidden: this work doesn't carry a valid company and user." };
  return lookUp(db, { ...parsed.data, clientId: "background" });
}

/**
 * Step 12: where a company's rows live, WITHOUT checking any person. Only
 * background bookkeeping uses it: when an import is stopped because the
 * person who started it was removed, the consumer still records WHY in that
 * company's own database (the import's status rows), and it can't get the
 * route from resumeFromEnvelope, which refuses a removed person. It never
 * writes orders or any other business data with this route.
 */
export async function routeForCompany(db: D1Database, orgId: string): Promise<{ ok: true; route: Pick<TenantContext, "orgId" | "database"> } | { ok: false; message: string }> {
  if (!KeyPart.safeParse(orgId).success) return { ok: false, message: "Not a company id." };
  const row = await db.prepare(`SELECT "tier" AS tier, "databaseBinding" AS database FROM "tenant" WHERE "organizationId" = ? LIMIT 1`)
    .bind(orgId)
    .first<{ tier: string | null; database: string | null }>();
  if (!row || row.tier !== "dedicated") return { ok: true, route: { orgId, database: SHARED_DATABASE } };
  if (!row.database || !DEDICATED_DATABASE.test(row.database)) return { ok: false, message: "This company's database isn't set up correctly." };
  return { ok: true, route: { orgId, database: row.database } };
}
