// A company's life (book lesson 18.14): which companies a person is in,
// inviting someone, and removing someone.
//
// Better Auth's organization plugin has endpoints for these, but they expect
// a signed-in BROWSER session (a cookie), not the connector's OAuth token. So
// the tools write through Better Auth's own database adapter instead, which
// stores rows exactly as the plugin expects them, and check the caller's
// admin role themselves. Every write is for ctx.orgId, the company from the
// verified token: no tool takes a company or user id as input.
//
// The server sends no email. An invitation is accepted on this server's
// /accept-invitation page by a signed-in user whose VERIFIED email matches it
// (requireEmailVerificationOnInvitation in src/auth.ts). See TENANCY.md.

import { env } from "cloudflare:workers";
import { createAuth, type AuthEnv, type Role } from "./auth.js";
import type { TenantContext, Tier } from "./tenant.js";

/** How long an invitation can be accepted for. */
const INVITATION_HOURS = 48;

export interface Company {
  name: string;
  role: string;
  tier: Tier;
  current: boolean;
}

/** The companies this person belongs to, marking the one this connection is for. */
export async function listMyCompanies(ctx: TenantContext): Promise<Company[]> {
  // Only the caller's own memberships: the user id is from the verified token.
  const { results } = await env.DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role, COALESCE(t."tier", 'shared') AS tier
       FROM "member" m
       JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenant" t ON t."organizationId" = o."id"
      WHERE m."userId" = ?
      ORDER BY o."name" LIMIT 50`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string; tier: Tier }>();
  // The ids of other companies stay on the server: the model has no use for
  // them, because no tool takes a company id.
  return results.map((c) => ({ name: c.name, role: c.role, tier: c.tier, current: c.id === ctx.orgId }));
}

async function adapter() {
  const auth = createAuth(env as unknown as AuthEnv);
  return (await auth.$context).adapter;
}

export type InviteResult =
  | { ok: true; invitation: { email: string; role: Role; expires_at: string; accept_url: string; reused: boolean } }
  | { ok: false; message: string };

/** Creates (or returns the existing) pending invitation to the caller's company. */
export async function inviteMember(ctx: TenantContext, email: string, role: Role, baseUrl: string): Promise<InviteResult> {
  const db = await adapter();
  const address = email.trim().toLowerCase();

  // Already a member? Then there is nothing to accept.
  const existing = await env.DB.prepare(
    `SELECT 1 FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ? LIMIT 1`,
  )
    .bind(ctx.orgId, address)
    .first();
  if (existing) return { ok: false, message: `${address} is already a member of your company. Nothing to do.` };

  const acceptUrl = (id: string) => `${baseUrl.replace(/\/$/, "")}/accept-invitation?id=${encodeURIComponent(id)}`;

  // A pending invitation for the same address is returned again, so calling
  // twice doesn't pile up invitations (the tool is idempotent).
  const pending = await db.findMany<{ id: string; role: string; expiresAt: Date }>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
    limit: 1,
  });
  const current = pending.find((i) => new Date(i.expiresAt) > new Date() && i.role === role);
  if (current) {
    return {
      ok: true,
      invitation: { email: address, role, expires_at: new Date(current.expiresAt).toISOString(), accept_url: acceptUrl(current.id), reused: true },
    };
  }

  const expiresAt = new Date(Date.now() + INVITATION_HOURS * 3_600_000);
  const created = await db.create<{ id: string }>({
    model: "invitation",
    data: { organizationId: ctx.orgId, email: address, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
  });
  return {
    ok: true,
    invitation: { email: address, role, expires_at: expiresAt.toISOString(), accept_url: acceptUrl(created.id), reused: false },
  };
}

export type RemoveResult = { ok: true; removed: { email: string; role: string } } | { ok: false; message: string };

/** Removes a person from the caller's company. They lose access on their next call. */
export async function removeMember(ctx: TenantContext, email: string): Promise<RemoveResult> {
  const address = email.trim().toLowerCase();
  const target = await env.DB.prepare(
    `SELECT m."id" AS memberId, m."userId" AS userId, m."role" AS role
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ? LIMIT 1`,
  )
    .bind(ctx.orgId, address)
    .first<{ memberId: string; userId: string; role: string }>();
  // The same words whether the person doesn't exist or belongs to another
  // company, so the answer says nothing about other companies.
  if (!target) return { ok: false, message: `No member ${address} in your company. Check the address with list_company_members.` };
  if (target.userId === ctx.userId) {
    return { ok: false, message: "You can't remove yourself. Ask another admin of your company to do it." };
  }

  const db = await adapter();
  await db.delete({ model: "member", where: [{ field: "id", value: target.memberId }] });
  // Their pending invitations to this company go too, so they can't simply
  // accept an old one to come back.
  await db.deleteMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
    ],
  });
  return { ok: true, removed: { email: address, role: target.role } };
}
