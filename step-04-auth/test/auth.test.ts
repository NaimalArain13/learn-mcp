// Tests for sign-in, tenants and roles: who may call /mcp, whose notes they
// see, and what a member may not do.
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, refuseReason } from "../src/cimd-fetch.js";
import { BASE, RESOURCE, mcpRequest, readJsonRpc, signUpAndConnect, type Connected } from "./helpers.js";

const sample = { account: "Lahore Traders", title: "Private pricing", body: "Only for Ali.", tags: ["pricing"] };

describe("discovery and the 401 that starts sign-in", () => {
  it("answers /mcp without a token with 401 and a pointer to the metadata", async () => {
    const res = await mcpRequest(null, 1, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("refuses a token that isn't ours", async () => {
    const forged = `${btoa('{"alg":"none"}')}.${btoa(`{"sub":"x","org_id":"y","aud":"${RESOURCE}"}`)}.`;
    const res = await mcpRequest(forged, 1, "tools/list");
    expect(res.status).toBe(401);
  });

  it("publishes protected-resource metadata naming our auth server", async () => {
    const res = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    const meta = (await res.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(RESOURCE);
    expect(meta.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("advertises CIMD, public clients and PKCE, and no machine-only grant", async () => {
    const res = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
    const meta = (await res.json()) as Record<string, unknown>;
    // Claude picks CIMD only when both of these are present.
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.token_endpoint_auth_methods_supported).toContain("none");
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(meta.grant_types_supported).not.toContain("client_credentials");
  });

  it("serves the sign-in, choose-company and consent pages with a strict CSP", async () => {
    for (const path of ["/sign-in", "/choose-company", "/consent"]) {
      const res = await exports.default.fetch(`${BASE}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
  });
});

describe("tenants: each user sees only their own notes", () => {
  let ali: Connected;
  let sara: Connected;
  let noteId: string;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    sara = await signUpAndConnect("Sara");
    const created = await ali.call("create_note", sample);
    noteId = created.structuredContent.id;
  });

  it("gives every new user their own company, with the token naming it", () => {
    expect(ali.orgId).toBeTruthy();
    expect(sara.orgId).toBeTruthy();
    expect(ali.orgId).not.toBe(sara.orgId);
  });

  it("stores notes under the company and user", async () => {
    const keys = await env.NOTES.list({ prefix: `org:${ali.orgId}:user:${ali.userId}:note:` });
    expect(keys.keys.some((k) => k.name.endsWith(`:${noteId}`))).toBe(true);
  });

  it("doesn't let another user read, list, attach or delete the note, even with its id", async () => {
    const read = await sara.call("get_note", { id: noteId });
    expect(read.isError).toBe(true);
    const listed = await sara.call("list_notes", {});
    expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(noteId);
    const resource = await sara.rpc("resources/read", { uri: `note://${noteId}` });
    expect(resource.result).toBeUndefined();
    const deleted = await sara.call("delete_note", { id: noteId });
    expect(deleted.isError).toBe(true);
    // And it is still there for its owner.
    expect((await ali.call("get_note", { id: noteId })).structuredContent.body).toBe(sample.body);
  });
});

describe("roles: list_company_members is for admins only", () => {
  let ali: Connected;
  let sara: Connected;
  let saraInAlisCompany: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    sara = await signUpAndConnect("Sara");
    // Ali's company adds Sara as a member. (Inviting people is a later step;
    // here the row is written directly, as Better Auth would store it.)
    await env.DB.prepare(`INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)`)
      .bind(crypto.randomUUID(), ali.orgId, sara.userId, "member", new Date().toISOString())
      .run();
    // Sara now has two companies, so connecting asks her to choose one.
    saraInAlisCompany = await signUpAndConnect("Sara", { existing: sara, chooseOrgId: ali.orgId });
  });

  it("lets an admin list the members of their company", async () => {
    const result = await ali.call("list_company_members");
    expect(result.isError).toBeFalsy();
    const roles = Object.fromEntries(result.structuredContent.members.map((m: { email: string; role: string }) => [m.email, m.role]));
    expect(roles).toEqual({ [ali.email]: "admin", [sara.email]: "member" });
  });

  it("puts the chosen company in the token", () => {
    expect(saraInAlisCompany.orgId).toBe(ali.orgId);
  });

  it("refuses a member with a clear 403 error", async () => {
    const result = await saraInAlisCompany.call("list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden/);
    expect(result.structuredContent).toBeUndefined();
  });

  it("keeps Sara's notes apart in each of her companies", async () => {
    await saraInAlisCompany.call("create_note", { ...sample, title: "Written in Ali's company" });
    const own = await sara.call("list_notes", {});
    expect(own.structuredContent.notes.map((n: { title: string }) => n.title)).not.toContain("Written in Ali's company");
  });

  it("re-checks membership on every request, so removal works at once", async () => {
    await env.DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(ali.orgId, sara.userId).run();
    const res = await mcpRequest(saraInAlisCompany.token, 99, "tools/list");
    expect(res.status).toBe(403);
    expect((await readJsonRpc(res)).error.message).toContain("no longer a member");
  });
});

describe("the CIMD fetcher (client metadata documents)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses URLs that aren't https on a public host name", () => {
    expect(refuseReason("https://chatgpt.com/oauth/client.json")).toBeNull();
    for (const url of ["http://chatgpt.com/x.json", "https://localhost/x", "https://10.0.0.1/x", "https://[::1]/x", "https://a:b@chatgpt.com/x", "https://intranet/x", "https://db.internal/x"]) {
      expect(refuseReason(url), url).not.toBeNull();
    }
  });

  it.each([301, 302, 303, 307, 308])("never follows a %i redirect", async (status) => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status, headers: { location: "https://169.254.169.254/" } }));
    const res = await fetchClientMetadataResource("https://chatgpt.com/oauth/client.json");
    expect(res.status).toBe(status);
    expect(res.headers.get("location")).toBeNull();
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const res = await fetchClientMetadataResource("https://chatgpt.com/oauth/client.json", { headers: { "if-none-match": '"v1"' } });
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"v1"');
  });

  it("throws before fetching a refused URL", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(fetchClientMetadataResource("https://127.0.0.1/client.json")).rejects.toThrow(/IP addresses/);
    expect(spy).not.toHaveBeenCalled();
  });
});
