// A READ-ONLY access token for the evals (step 17), from the deployed
// server's own OAuth flow, the way Claude or ChatGPT get one:
// register a client (Dynamic Client Registration), ask to authorize with
// PKCE, sign in on the sign-in page's API, choose the company if asked,
// accept the consent, and swap the code for a token.
//
// The token asks for `stockroom:read` only (least privilege): the eval can
// list tools and run read-only tools, and the server itself refuses any
// write with 403 insufficient_scope, whatever the model tries.
//
// It signs in as EVAL_EMAIL / EVAL_PASSWORD from .dev.vars (git-ignored).
// Use a test account in a demo company, never a real person's password.
// The token lives about an hour; nothing is saved to disk.

const SCOPE = "openid stockroom:read";
// Never visited: the code is read from the sign-in API's JSON answer.
// A plain-http redirect is allowed only for a "native" app on a loopback
// address (RFC 8252), so the registration says application_type "native".
const REDIRECT_URI = "http://127.0.0.1:8976/eval-callback";

const b64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(bytes)).toString("base64url");

/** A tiny cookie-keeping client for the server's sign-in API. */
function browser(base: string, fetcher: typeof fetch) {
  const jar = new Map<string, string>();
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", base);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetcher(new URL(path, base), { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair = ""] = c.split(";");
      const i = pair.indexOf("=");
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  };
}

async function nextUrl(res: Response, step: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
  if (!res.ok || !body.url) throw new Error(`${step} failed (HTTP ${res.status}): ${body.message ?? "no redirect"}`);
  return body.url;
}

/**
 * Signs in to the server whose MCP endpoint is `mcpUrl` and returns a
 * read-only access token for it. `orgId` picks the company when the account
 * is in several. `fetcher` is only swapped in tests, to run the same flow
 * against the Worker in the test runtime.
 */
export async function evalToken(mcpUrl: string, email: string, password: string, orgId?: string, fetcher: typeof fetch = fetch): Promise<string> {
  const base = new URL(mcpUrl).origin;
  const json = { "content-type": "application/json", accept: "application/json" };
  const go = browser(base, fetcher);
  const signed = (url: string) => new URL(url, base).search.slice(1);

  const reg = await go("/api/auth/oauth2/register", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ client_name: "stockroom-evals", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"], application_type: "native" }),
  });
  if (!reg.ok) {
    const why = (await reg.json().catch(() => ({}))) as { error_description?: string };
    throw new Error(`client registration failed (HTTP ${reg.status})${why.error_description ? `: ${why.error_description}` : ""}`);
  }
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: crypto.randomUUID(),
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: mcpUrl,
  });
  let url = await nextUrl(await go(`/api/auth/oauth2/authorize?${query}`, { headers: json }), "authorize");
  if (url.startsWith("/sign-in")) {
    url = await nextUrl(await go("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email, password, oauth_query: signed(url) }) }), "sign-in");
  }
  if (url.startsWith("/choose-company")) {
    if (!orgId) throw new Error("This account is in several companies: set EVAL_ORG_ID in .dev.vars to the company the evals should use.");
    const q = signed(url);
    const set = await go("/api/auth/organization/set-active", { method: "POST", headers: json, body: JSON.stringify({ organizationId: orgId, oauth_query: q }) });
    if (!set.ok) throw new Error(`choosing the company failed (HTTP ${set.status})`);
    url = await nextUrl(await go("/api/auth/oauth2/continue", { method: "POST", headers: json, body: JSON.stringify({ postLogin: true, oauth_query: q }) }), "continue");
  }
  if (url.startsWith("/consent")) {
    url = await nextUrl(await go("/api/auth/oauth2/consent", { method: "POST", headers: json, body: JSON.stringify({ accept: true, oauth_query: signed(url) }) }), "consent");
  }
  const code = new URL(url, base).searchParams.get("code");
  if (!code) throw new Error("the server sent no authorization code back");
  const tokenRes = await go("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: mcpUrl }),
  });
  const body = (await tokenRes.json()) as { access_token?: string };
  if (!tokenRes.ok || !body.access_token) throw new Error(`token exchange failed (HTTP ${tokenRes.status})`);
  return body.access_token;
}
