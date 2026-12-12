// Test helpers: real MCP requests to /mcp, and a real OAuth sign-in.
//
// signUpAndConnect() does what Claude or ChatGPT do when someone adds the
// connector: register a client, start an authorization request with PKCE,
// sign up on our sign-in page's API, choose a company if asked, allow the app
// on the consent page's API, and swap the code for an access token. So the
// tests exercise the same token checks a real client meets.
import { env, exports } from "cloudflare:workers";
import { withDb } from "../src/db.js";
import { TEST_EMBEDDER, testEmbedVector, toVectorLiteral } from "../src/embedding.js";
import { passageText } from "../src/policies.js";

export const BASE = "http://localhost";
export const RESOURCE = `${BASE}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "https://client.example.com/callback";
/** Step 16: the identity scopes plus this server's own (src/scopes.ts). */
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

/**
 * One MCP request. clientCapabilities goes in the request's _meta, as a
 * 2026-07-28 client sends it on every request: { extensions: { [TASKS]: {} } }
 * makes it a client that speaks Tasks (step 14).
 */
export function mcpRequest(token: string | null, id: number, method: string, params: Record<string, unknown> = {}, clientCapabilities: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    // Real clients always send Host, and the handler checks it to block DNS
    // rebinding. A fetch made inside the test runtime has none, so set it.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (typeof params.uri === "string") headers["mcp-name"] = params.uri;
  // The Tasks extension's HTTP binding: tasks/* carry the task id in Mcp-Name.
  if (typeof params.taskId === "string") headers["mcp-name"] = params.taskId;
  return exports.default!.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
}

// A response may be plain JSON or a short SSE stream; read either.
// `any` because the tests poke into JSON-RPC results of several shapes and
// assert on them directly; a typo shows up as a failed expectation.
export async function readJsonRpc(response: Response): Promise<any> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .at(-1);
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

/** A signed-in user as the MCP server sees them. */
export interface Connected {
  token: string;
  userId: string;
  orgId: string;
  email: string;
  password: string;
  /** Calls one tool and returns the JSON-RPC result. */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  /** Step 16: calls a destructive tool and confirms it as the person would (two calls). */
  confirmCall(name: string, args?: Record<string, unknown>): Promise<any>;
  /** Sends any MCP request and returns the parsed JSON-RPC body. */
  rpc(method: string, params?: Record<string, unknown>): Promise<any>;
  /** The same, from a client that declares the Tasks extension (step 14). */
  tasksRpc(method: string, params?: Record<string, unknown>): Promise<any>;
}

/** A tiny browser: keeps cookies between requests to our Worker. */
export function browser() {
  const jar = new Map<string, string>();
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await exports.default!.fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      jar.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    return res;
  };
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const json = { "content-type": "application/json", accept: "application/json" };

async function nextUrl(res: Response, step: string): Promise<string> {
  const body = (await res.json()) as { url?: string; message?: string };
  if (!res.ok || !body.url) throw new Error(`${step} failed (${res.status}): ${JSON.stringify(body)}`);
  return body.url;
}
const signedQuery = (url: string) => new URL(url, BASE).search.slice(1);

/**
 * Connects as a user, signing them up first if `existing` isn't given. If the
 * user is in several companies, `chooseOrgId` picks the one to connect to.
 */
export async function signUpAndConnect(
  name: string,
  // Step 16: scope is what the app asks for when it connects. By default every
  // scope the server uses, as a client that read the 401 or the metadata does.
  opts: { existing?: { email: string; password: string }; chooseOrgId?: string; scope?: string } = {},
): Promise<Connected> {
  const go = browser();

  // 1. Dynamic Client Registration (the fallback; CIMD needs a public URL).
  const reg = await go("/api/auth/oauth2/register", {
    method: "POST",
    headers: json,
    body: JSON.stringify({
      client_name: "vitest",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  // 2. The authorization request, with a PKCE challenge.
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: opts.scope ?? ALL_SCOPES,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  let url = await nextUrl(await go(`/api/auth/oauth2/authorize?${query}`, { headers: json }), "authorize");
  if (!url.startsWith("/sign-in")) throw new Error(`expected the sign-in page, got ${url}`);

  // 3. Sign up (or in) on the sign-in page's API, passing the signed query.
  const email = opts.existing?.email ?? `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const password = opts.existing?.password ?? "correct-horse-battery";
  const signIn = opts.existing
    ? go("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email, password, oauth_query: signedQuery(url) }) })
    : go("/api/auth/sign-up/email", { method: "POST", headers: json, body: JSON.stringify({ name, email, password, oauth_query: signedQuery(url) }) });
  url = await nextUrl(await signIn, "sign-in");

  // 4. Someone in several companies picks one on the choose-company page.
  if (url.startsWith("/choose-company")) {
    if (!opts.chooseOrgId) throw new Error("asked to choose a company, but none was given");
    const q = signedQuery(url);
    const set = await go("/api/auth/organization/set-active", { method: "POST", headers: json, body: JSON.stringify({ organizationId: opts.chooseOrgId, oauth_query: q }) });
    if (!set.ok) throw new Error(`set-active failed (${set.status})`);
    url = await nextUrl(await go("/api/auth/oauth2/continue", { method: "POST", headers: json, body: JSON.stringify({ postLogin: true, oauth_query: q }) }), "continue");
  }

  // 5. Allow the app on the consent page's API.
  if (url.startsWith("/consent")) {
    url = await nextUrl(await go("/api/auth/oauth2/consent", { method: "POST", headers: json, body: JSON.stringify({ accept: true, oauth_query: signedQuery(url) }) }), "consent");
  }

  // 6. Back at the app's redirect URI with a code: swap it for a token.
  const code = new URL(url).searchParams.get("code");
  if (!code) throw new Error(`no code in ${url}`);
  const tokenRes = await go("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE }),
  });
  const { access_token: token } = (await tokenRes.json()) as { access_token: string };
  const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string; org_id: string };

  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => readJsonRpc(await mcpRequest(token, ++id, method, params));
  return {
    token,
    userId: claims.sub,
    orgId: claims.org_id,
    email,
    password,
    rpc,
    tasksRpc: async (method: string, params: Record<string, unknown> = {}) =>
      readJsonRpc(await mcpRequest(token, ++id, method, params, { extensions: { "io.modelcontextprotocol/tasks": {} } })),
    call: async (tool, args = {}) => {
      const body = await rpc("tools/call", { name: tool, arguments: args });
      return body.result ?? body;
    },
    // Step 16: a destructive tool, confirmed by the person the two-call way:
    // the first call returns "Confirmation needed" with a token and what to
    // type; the second sends the same arguments, the token and that text.
    // Anything else (a 403, a validation error) is returned as it came.
    confirmCall: async (tool, args = {}) => {
      const first = (await rpc("tools/call", { name: tool, arguments: args })).result;
      const ask = confirmationAsked(first);
      if (!ask) return first;
      const body = await rpc("tools/call", { name: tool, arguments: { ...args, confirmation: { token: ask.token, typed: ask.expect } } });
      return body.result ?? body;
    },
  };
}

/** The token and the text to type, from a "Confirmation needed" answer (or null). */
export function confirmationAsked(result: any): { token: string; expect: string } | null {
  const text: string = result?.content?.[0]?.text ?? "";
  if (!text.startsWith("Confirmation needed")) return null;
  const token = /confirmation_token: (\S+)/.exec(text)?.[1];
  const expect = /by typing [^(]*\(([^)]*)\)/.exec(text)?.[1];
  if (!token || !expect) throw new Error(`Couldn't read the confirmation from: ${text}`);
  return { token, expect };
}

/**
 * Gives a company the demo sales, exactly as `npm run db:seed` does, from the
 * same SQL file (vitest.config.ts passes it in as TEST_SEED_SQL), as the owner
 * role, in one transaction (the file sets the company with set_config(..., true)).
 */
export async function seedDemoSales(orgId: string, databaseUrl: string = env.DATABASE_URL): Promise<void> {
  const statements = env.TEST_SEED_SQL.split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter((s) => s.length > 0);
  await withDb(databaseUrl, async (db) => {
    await db.query("BEGIN");
    for (const statement of statements) await db.query(statement, statement.includes("$1") ? [orgId] : []);
    await db.query("COMMIT");
  });
}

/**
 * Runs SQL as the OWNER role, for the tests' own setup and checks. Row-level
 * security is forced on the owner too, so give the company to act for, and
 * the query runs in a transaction with app.tenant_id set, exactly like the
 * Worker's forTenant(). Pass null for tables without a company (schema_migrations,
 * the catalog).
 */
export async function asOwner<T = Record<string, unknown>>(orgId: string | null, text: string, params: unknown[] = []): Promise<T[]> {
  return asOwnerOn(env.DATABASE_URL, orgId, text, params);
}

/** asOwner() on any test database: the shared one or the dedicated one. */
export async function asOwnerOn<T = Record<string, unknown>>(databaseUrl: string, orgId: string | null, text: string, params: unknown[] = []): Promise<T[]> {
  return withDb(databaseUrl, async (db) => {
    await db.query("BEGIN");
    try {
      if (orgId) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await db.query(text, params);
      await db.query("COMMIT");
      return rows as T[];
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/**
 * Puts a company on the dedicated tier: its rows go to the dedicated test
 * database (the TENANT_DB_ENTERPRISE binding). The operator does the same in
 * production with one INSERT into D1's tenant table.
 */
export async function makeDedicated(orgId: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding") VALUES (?, 'dedicated', 'TENANT_DB_ENTERPRISE')`)
    .bind(orgId)
    .run();
}

/** Changes a member's role straight in D1, as an admin elsewhere might. */
export async function setRole(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(`UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`).bind(role, orgId, userId).run();
}

/** Marks an email verified, as an operator would by hand (the server sends no email). */
export async function verifyEmail(email: string): Promise<void> {
  await env.DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE lower("email") = lower(?)`).bind(email).run();
}

/**
 * Accepts an invitation the way the /accept-invitation page does: sign in
 * (or up) in a browser, then POST accept-invitation with the invitation id.
 * Returns the HTTP status and body of the accept call.
 */
export async function acceptInvitation(
  acceptUrl: string,
  who: { email: string; password: string; name?: string },
): Promise<{ status: number; body: any }> {
  const go = browser();
  const invitationId = new URL(acceptUrl).searchParams.get("id")!;
  const signIn = who.name
    ? await go("/api/auth/sign-up/email", { method: "POST", headers: json, body: JSON.stringify(who) })
    : await go("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email: who.email, password: who.password }) });
  if (!signIn.ok) throw new Error(`sign-in failed (${signIn.status})`);
  const res = await go("/api/auth/organization/accept-invitation", { method: "POST", headers: json, body: JSON.stringify({ invitationId }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** The rule addPolicyMarker() stores: a question with these words finds it. */
export const MARKER_RULE = "may order on credit only on Fridays, with a signed purchase order.";

/**
 * Gives a company a marked policy (step 08): one document, "marker-policy",
 * with one rule naming `marker`, embedded with the test embedder, and the
 * marker in the description of its Cooking Oil 5L (code OIL-COK-05L). A leak
 * of this company's passages or products into another company's answers
 * then shows up by name.
 */
export async function addPolicyMarker(databaseUrl: string, orgId: string, marker: string): Promise<void> {
  const content = `${marker} ${MARKER_RULE}`;
  const vector = toVectorLiteral(testEmbedVector(passageText("Marker policy", content)));
  await asOwnerOn(databaseUrl, orgId, "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'marker-policy', 'Marker policy')", [orgId]);
  await asOwnerOn(
    databaseUrl,
    orgId,
    "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, model) VALUES ($1, 'marker-policy', 3, $2, $3::vector, $4)",
    [orgId, content, vector, TEST_EMBEDDER],
  );
  await asOwnerOn(databaseUrl, orgId, "UPDATE products SET description = description || ' Stocked for ' || $2 || '.' WHERE org_id = $1 AND name = 'Cooking Oil 5L'", [
    orgId,
    marker,
  ]);
}

/**
 * Step 16: brings a new person into `owner`'s company with a role, through
 * the real invitation flow, and connects them to it (with `scope` if given).
 */
export async function joinCompany(owner: Connected, name: string, role: "member" | "admin", scope?: string): Promise<Connected> {
  const password = "correct-horse-battery";
  // The address is made from the name's letters only, so any display name works.
  const local = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "person";
  const email = `${local}-${crypto.randomUUID()}@example.com`;
  const invited = await owner.call("invite_member", { email, role });
  if (invited.isError) throw new Error(`invite failed: ${JSON.stringify(invited)}`);
  const url = invited.structuredContent.invitation.accept_url;
  await acceptInvitation(url, { name, email, password }).catch(() => {});
  await verifyEmail(email);
  const accepted = await acceptInvitation(url, { email, password });
  if (accepted.status !== 200) throw new Error(`accept failed (${accepted.status})`);
  return signUpAndConnect(name, { existing: { email, password }, chooseOrgId: owner.orgId, scope });
}
