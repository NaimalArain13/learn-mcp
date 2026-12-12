// The tenant module and the router on their own: the names every later step
// builds from the tenant context, the per-request lookup, the re-check that
// background work does, and the router refusing to guess a database.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectionStringFor } from "../../src/db.js";
import { envelopeFor, resolveTenant, resumeFromEnvelope, tenantKey, tenantObjectName } from "../../src/tenant.js";
import { setRole, signUpAndConnect, type Connected } from "../helpers.js";

const ctx = { orgId: "orgA", userId: "userA", requestId: "req-1" };

describe("tenant-scoped names", () => {
  it("tenantKey puts the company first", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "user", "userA", "draft")).toBe("org:orgA:user:userA:draft");
  });

  it("tenantKey refuses a part that could pose as another level of the key", () => {
    // "x:org:orgB" would make org:orgA:x:org:orgB, which a careless prefix
    // match could read as company B's.
    expect(() => tenantKey(ctx, "x:org:orgB")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey({ orgId: "org:B" }, "settings")).toThrow();
  });

  it("tenantObjectName names one object per person, or one per company", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:userA");
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA");
  });

  it("the envelope carries ids only, never a role", () => {
    const envelope = envelopeFor({ ...ctx, role: "admin" } as Parameters<typeof envelopeFor>[0]);
    expect(envelope).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });
});

describe("one tenant context per request", () => {
  let admin: Connected;
  const claims = (c: Connected) => ({ sub: c.userId, org_id: c.orgId, azp: "test-client" });
  beforeAll(async () => {
    admin = await signUpAndConnect("Tenant");
  });

  it("resolves company, user, role and tier from the token's claims and the member table", async () => {
    const result = await resolveTenant(env.DB, claims(admin), "req-42");
    expect(result).toEqual({
      ok: true,
      tenant: { orgId: admin.orgId, userId: admin.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "test-client", requestId: "req-42" },
    });
  });

  it("refuses claims that don't name a user and a company", async () => {
    expect((await resolveTenant(env.DB, { sub: admin.userId })).ok).toBe(false);
    expect((await resolveTenant(env.DB, null)).ok).toBe(false);
  });

  it("refuses a company the user doesn't belong to, even with otherwise good claims", async () => {
    const other = await signUpAndConnect("Other");
    const result = await resolveTenant(env.DB, { sub: admin.userId, org_id: other.orgId, azp: "x" });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a dedicated company whose binding name isn't a TENANT_DB_ binding, instead of using the shared one", async () => {
    const odd = await signUpAndConnect("Odd");
    // SQLite's LIKE ignores case, so the D1 check lets this through; the
    // tenant module's own check doesn't.
    await env.DB.prepare(`INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding") VALUES (?, 'dedicated', 'tenant_db_lower')`)
      .bind(odd.orgId)
      .run();
    expect(await resolveTenant(env.DB, claims(odd))).toMatchObject({ ok: false, status: 403 });
    const res = await odd.rpc("tools/list");
    expect(res.error?.message).toMatch(/403/);
  });

  it("background work re-checks the role from the envelope: a demotion counts, a removal stops it", async () => {
    const worker = await signUpAndConnect("Worker");
    const envelope = { orgId: worker.orgId, userId: worker.userId, requestId: "job-1" };
    expect(await resumeFromEnvelope(env.DB, envelope)).toMatchObject({ ok: true, tenant: { role: "admin" } });
    await setRole(worker.orgId, worker.userId, "member");
    expect(await resumeFromEnvelope(env.DB, envelope)).toMatchObject({ ok: true, tenant: { role: "member" } });
    await env.DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(worker.orgId, worker.userId).run();
    expect(await resumeFromEnvelope(env.DB, envelope)).toMatchObject({ ok: false, status: 403 });
    expect(await resumeFromEnvelope(env.DB, { orgId: "x" })).toMatchObject({ ok: false, status: 403 });
  });
});

describe("the tenant router", () => {
  it("knows the shared and the dedicated binding, and they reach different databases", () => {
    const shared = new URL(connectionStringFor("HYPERDRIVE"));
    const dedicated = new URL(connectionStringFor("TENANT_DB_ENTERPRISE"));
    expect(shared.pathname).not.toBe(dedicated.pathname);
  });

  it("refuses a binding that doesn't exist or isn't a tenant database, rather than falling back", () => {
    expect(() => connectionStringFor("TENANT_DB_NOBODY")).toThrow(/no Hyperdrive binding/);
    expect(() => connectionStringFor("DATABASE_URL")).toThrow(/Not a tenant database/);
    expect(() => connectionStringFor("DB")).toThrow(/Not a tenant database/);
  });
});
