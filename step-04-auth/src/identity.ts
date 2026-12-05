// Who is calling: turns a verified access token into an identity tools trust.
//
// The token has already been checked (signature, issuer, audience, expiry) by
// requireMcpAuth before this runs. It names the user (sub) and the company
// chosen when they connected (org_id). The role is NOT read from the token:
// it's looked up in the member table on every request, so removing someone
// from a company, or demoting them, takes effect on their very next call.

import { z } from "zod";
import { ROLES, type Role } from "./auth.js";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
  /** The AI app that holds the token, for example ChatGPT's metadata URL. */
  clientId: string;
}

// Only the claims we rely on, checked rather than trusted for their shape.
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  org_id: z.string().min(1),
  azp: z.string().min(1),
});

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; status: 403; message: string };

export async function resolveIdentity(db: D1Database, claims: unknown): Promise<IdentityResult> {
  const parsed = ClaimsSchema.safeParse(claims);
  if (!parsed.success) {
    return { ok: false, status: 403, message: "This token doesn't name a user and a company. Remove the connector and connect it again." };
  }
  const { sub: userId, org_id: orgId, azp: clientId } = parsed.data;
  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    return { ok: false, status: 403, message: "You are no longer a member of the company this connection is for. Ask its admin, or connect again with another company." };
  }
  // Better Auth stores roles as text (several can be comma-separated). Anything
  // that isn't admin is treated as the least-privileged role, member.
  const roles = row.role.split(",").map((r) => r.trim());
  const role: Role = roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
  return { ok: true, identity: { userId, orgId, role, clientId } };
}

/**
 * The KV prefix that holds one user's notes inside one company. Built only from
 * the verified identity, never from tool input, so a caller can't name another
 * user's or another company's keys.
 */
export function noteScope(identity: Pick<Identity, "orgId" | "userId">): string {
  return `org:${identity.orgId}:user:${identity.userId}:`;
}

export { ROLES };
