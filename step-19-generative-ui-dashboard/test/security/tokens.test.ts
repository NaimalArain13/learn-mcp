// Step 16, SECURITY.md risks T1 to T3: tokens and scopes.
//
// - A token is accepted only if OUR authorization server signed it, for THIS
//   server (its audience), and it hasn't expired. Each wrong one is refused
//   with 401 before any tool, tenant lookup or database call.
// - Each tool needs a scope, checked by MCP SDK v2's requireScopes. A token
//   without it gets 403 insufficient_scope naming the scope, so the client
//   can ask the person for it (step-up). The role in the database is checked
//   on top, by the tool itself.
// - The server never passes a user's token on: nothing in src/ sends an
//   Authorization header anywhere.
import { env } from "cloudflare:workers";
import indexSource from "../../src/index.ts?raw";
import webhooksSource from "../../src/webhooks.ts?raw";
import eventHubSource from "../../src/event-hub.ts?raw";
import eventConsumerSource from "../../src/event-consumer.ts?raw";
import cimdSource from "../../src/cimd-fetch.ts?raw";
import importConsumerSource from "../../src/import-consumer.ts?raw";
import workflowSource from "../../src/report-workflow.ts?raw";
import embeddingSource from "../../src/embedding.ts?raw";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth, type AuthEnv } from "../../src/auth.js";
import { RESOURCE_SCOPES, TOOL_SCOPES } from "../../src/scopes.js";
import { BASE, RESOURCE, joinCompany, mcpRequest, readJsonRpc, signUpAndConnect, type Connected } from "../helpers.js";

/** A token signed with the server's REAL signing key, with any claims we like. */
async function forge(claims: Record<string, unknown>): Promise<string> {
  const auth = createAuth(env as unknown as AuthEnv);
  // The jwt plugin's server-only endpoint signs with the same key (JWKS) as
  // real access tokens, so only the claims can make /mcp refuse it.
  const { token } = (await auth.api.signJWT({ body: { payload: claims } })) as { token: string };
  return token;
}

const payloadOf = (token: string) => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

describe("T1. only tokens our server issued, for this server, still valid", () => {
  let ali: Connected;
  let real: Record<string, unknown>;
  beforeAll(async () => {
    ali = await signUpAndConnect("TokenAli");
    real = payloadOf(ali.token);
  });

  it("accepts the real token (the control)", async () => {
    const res = await mcpRequest(ali.token, 1, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(200);
    // The audience names this /mcp resource (Better Auth adds its own userinfo URL beside it).
    expect([real.aud].flat()).toContain(RESOURCE);
    expect(real.iss).toBe(`${BASE}/api/auth`);
  });

  it("refuses a token our server signed for ANOTHER audience (the billing service, say) with 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await forge({ ...real, aud: "https://billing.example.com/api", iat: now, exp: now + 600 });
    expect(payloadOf(token).aud).toBe("https://billing.example.com/api");
    const res = await mcpRequest(token, 2, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer /);
  });

  it("refuses a token with no audience at all", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { aud: _aud, ...rest } = real;
    const res = await mcpRequest(await forge({ ...rest, iat: now, exp: now + 600 }), 3, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(401);
  });

  it("refuses an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await forge({ ...real, iat: now - 7200, exp: now - 3600 });
    const res = await mcpRequest(token, 4, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(401);
  });

  it("refuses a token from another issuer, even signed with our key", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await forge({ ...real, iss: "https://evil.example.com", iat: now, exp: now + 600 });
    const res = await mcpRequest(token, 5, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(401);
  });

  it("refuses a token whose signature was tampered with (claims changed after signing)", async () => {
    const [h, , sig] = ali.token.split(".");
    const changed = btoa(JSON.stringify({ ...real, org_id: "someone-elses-company" })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await mcpRequest(`${h}.${changed}.${sig}`, 6, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(res.status).toBe(401);
  });

  it("the 401 tells a client which scopes to ask for, and the metadata lists them", async () => {
    const res = await mcpRequest(null, 7, "tools/list");
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    for (const scope of RESOURCE_SCOPES) expect(challenge).toContain(scope);
    const meta = (await (await fetchMeta()).json()) as { scopes_supported?: string[] };
    expect(meta.scopes_supported).toEqual(expect.arrayContaining([...RESOURCE_SCOPES]));
  });
});

async function fetchMeta() {
  const { exports } = await import("cloudflare:workers");
  return exports.default!.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
}

describe("T2. scopes per tool (requireScopes), and the role on top", () => {
  let admin: Connected;
  beforeAll(async () => {
    admin = await signUpAndConnect("ScopeAdmin");
  });

  it("every tool has a scope decision, and nothing else is in the table", async () => {
    const { result } = await admin.rpc("tools/list");
    const names = result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("read-only connection: reads work, a write gets 403 insufficient_scope naming stockroom:write, and nothing is written", async () => {
    const reader = await signUpAndConnect("ReadOnlyApp", { scope: "openid profile email stockroom:read" });
    expect(payloadOf(reader.token).scope).toBe("openid profile email stockroom:read");
    const read = await mcpRequest(reader.token, 1, "tools/call", { name: "view_draft", arguments: {} });
    expect(read.status).toBe(200);

    const write = await mcpRequest(reader.token, 2, "tools/call", { name: "add_to_draft", arguments: { customer: "anyone@example.com" } });
    expect(write.status).toBe(403);
    expect(write.headers.get("www-authenticate")).toMatch(/error="insufficient_scope"/);
    expect(write.headers.get("www-authenticate")).toMatch(/scope="stockroom:write"/);
    expect(write.headers.get("www-authenticate")).toMatch(/resource_metadata="http:\/\/localhost\/.well-known\/oauth-protected-resource\/mcp"/);
    // Nothing happened: the draft is still empty.
    const draft = await readJsonRpc(await mcpRequest(reader.token, 3, "tools/call", { name: "view_draft", arguments: {} }));
    expect(draft.result.structuredContent.draft).toBeNull();
  });

  it("an admin's connection without stockroom:admin can't use admin tools, though the person is an admin", async () => {
    const app = await signUpAndConnect("NoAdminScope", { scope: "openid stockroom:read stockroom:write" });
    const res = await mcpRequest(app.token, 1, "tools/call", { name: "list_company_members", arguments: {} });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toMatch(/scope="stockroom:admin"/);
  });

  it("a MEMBER with every scope still gets the role's 403 from the tool: the scope is not the role", async () => {
    const member = await joinCompany(admin, "ScopedMember", "member");
    expect(payloadOf(member.token).scope).toContain("stockroom:admin");
    const res = await member.call("list_company_members");
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^403 Forbidden: only an admin/);
  });

  it("methods registered by hand (Events) need a scope too", async () => {
    const writeOnly = await signUpAndConnect("WriteOnlyApp", { scope: "openid stockroom:write" });
    const res = await mcpRequest(writeOnly.token, 1, "events/list");
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toMatch(/scope="stockroom:read"/);
  });
});

describe("T3. no token passthrough", () => {
  it("no source file sends an Authorization header or the caller's token anywhere", () => {
    // The Worker calls other services (webhooks, DNS-over-HTTPS, client
    // metadata documents) with its own identity only. A user's token is for
    // this server; forwarding it would hand it to whoever is at the other end.
    const files = {
      "index.ts": indexSource, "webhooks.ts": webhooksSource, "event-hub.ts": eventHubSource, "event-consumer.ts": eventConsumerSource,
      "cimd-fetch.ts": cimdSource, "import-consumer.ts": importConsumerSource, "report-workflow.ts": workflowSource, "embedding.ts": embeddingSource,
    };
    for (const [file, source] of Object.entries(files)) {
      expect(source, file).not.toMatch(/["']authorization["']\s*:/i);
      expect(source, file).not.toMatch(/headers\.(set|append)\(\s*["']authorization["']/i);
    }
  });
});
