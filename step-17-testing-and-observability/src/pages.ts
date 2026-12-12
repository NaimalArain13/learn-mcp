// The three small pages a person sees while connecting the server:
//   /sign-in         sign in, or create an account (which creates a company)
//   /choose-company  only for someone in more than one company
//   /consent         allow or deny the AI app
//   /accept-invitation  join a company you were invited to (step 07)
// Better Auth sends the browser to them with a signed OAuth query in the URL.
// Each page posts that query back with its answer, and Better Auth replies
// with the next URL: another page, or the AI app's redirect URI with a code.
//
// Everything the page shows that came from outside (an app's name, a company
// name) is set with textContent, never as HTML, so it can't inject markup.

import { PAGES } from "./auth.js";

// Copies only the signed parameters (and the signature) from the page's URL,
// the same way Better Auth's own browser client does, so a parameter added to
// the URL afterwards is never passed along.
const SIGNED_QUERY_JS = `
function signedQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const names = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || ("Request failed: " + res.status));
  return data;
}
function go(data, fallback) {
  if (data && data.url) location.href = data.url; else fallback();
}
function showError(e) {
  const el = document.getElementById("error");
  el.textContent = e.message || String(e);
  el.hidden = false;
}
`;

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .75rem 0 .25rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; font: inherit; }
  button { margin-top: 1rem; padding: .55rem 1rem; font: inherit; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; } .error { color: #d1242f; }
  ul { padding: 0; list-style: none; } li button { width: 100%; text-align: left; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } .muted { color: #9198a1; } }
`;

function page(title: string, body: string, script: string): Response {
  // A fresh nonce per response lets only our own inline script run.
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom sales</title><style>${STYLE}</style></head>
<body>${body}<p id="error" class="error" role="alert" hidden></p>
<script nonce="${nonce}">${SIGNED_QUERY_JS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // No other script, no framing (so the Allow button can't be clickjacked),
      // and the page is never cached.
      "content-security-policy": `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

const signIn = () =>
  page(
    "Sign in",
    `<h1>Sign in to Stockroom sales</h1>
<p class="muted">Sign in to connect your company's sales data to your AI app. New here? Create an account: you get your own company, and you are its admin.</p>
<form id="form">
  <label for="name" id="name-label" hidden>Your name</label><input id="name" autocomplete="name" hidden>
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (10 characters or more)</label><input id="password" type="password" minlength="10" autocomplete="current-password" required>
  <button id="submit" type="submit">Sign in</button>
</form>
<p><a href="#" id="toggle">Create an account instead</a></p>`,
    `
let creating = false;
document.getElementById("toggle").addEventListener("click", (e) => {
  e.preventDefault();
  creating = !creating;
  for (const id of ["name", "name-label"]) document.getElementById(id).hidden = !creating;
  document.getElementById("name").required = creating;
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  e.target.textContent = creating ? "I already have an account" : "Create an account instead";
});
document.getElementById("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    const data = creating
      ? await post("/sign-up/email", { name: document.getElementById("name").value, email, password })
      : await post("/sign-in/email", { email, password });
    go(data, () => { document.body.textContent = "You are signed in. You can close this tab."; });
  } catch (err) { showError(err); }
});`,
  );

const chooseCompany = () =>
  page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">You belong to more than one company. The AI app will only see this company's sales data. To use another one, connect again.</p>
<ul id="companies"></ul>`,
    `
(async () => {
  try {
    const res = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
    if (!res.ok) throw new Error("Could not load your companies. Sign in again.");
    const companies = await res.json();
    const list = document.getElementById("companies");
    for (const c of companies) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.textContent = c.name;
      b.addEventListener("click", async () => {
        try {
          await post("/organization/set-active", { organizationId: c.id });
          go(await post("/oauth2/continue", { postLogin: true }), () => showError(new Error("Something went wrong. Start connecting again.")));
        } catch (err) { showError(err); }
      });
      li.append(b);
      list.append(li);
    }
  } catch (err) { showError(err); }
})();`,
  );

const consent = () =>
  page(
    "Allow access",
    `<h1>Allow <span id="app">this app</span> to read your sales data?</h1>
<p class="muted">It will act as you, with your role in the company you chose, and only with the permissions below. You can disconnect it at any time in the app.</p>
<ul id="scopes"></ul>
<p class="muted">After you answer, you go back to <strong id="redirect-host"></strong>. Allow only if that is the app you are connecting.</p>
<p class="muted">App ID: <code id="client"></code></p>
<button id="allow" type="button">Allow</button> <button id="deny" type="button">Deny</button>`,
    `
const params = new URLSearchParams(location.search);
const clientId = params.get("client_id") || "";
document.getElementById("client").textContent = clientId;
// Step 16: what the app asks for, in words. Built with textContent: the
// scope string comes from the address bar, so it is never treated as HTML.
const SCOPE_WORDS = {
  "stockroom:read": "Read your company's sales, orders, reports and events",
  "stockroom:write": "Create orders, drafts and reports as you",
  "stockroom:admin": "Company administration, if you are an admin: members, settings, policies, imports, approvals",
};
for (const s of (params.get("scope") || "").split(" ")) {
  if (!SCOPE_WORDS[s]) continue;
  const li = document.createElement("li");
  li.textContent = SCOPE_WORDS[s];
  document.getElementById("scopes").appendChild(li);
}
// The spec asks consent screens to show where the browser will be sent back.
try { document.getElementById("redirect-host").textContent = new URL(params.get("redirect_uri") || "").host; }
catch { document.getElementById("redirect-host").textContent = "(unknown)"; }
fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin" })
  .then((r) => (r.ok ? r.json() : null))
  .then((c) => { if (c && c.client_name) document.getElementById("app").textContent = c.client_name; })
  .catch(() => {});
async function answer(accept) {
  try { go(await post("/oauth2/consent", { accept }), () => showError(new Error("Something went wrong. Start connecting again."))); }
  catch (err) { showError(err); }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );

// Join a company. The invite_member tool gives the admin this page's link
// with the invitation id; the admin passes it to the person. The person signs
// in (or creates an account) with the invited email, then accepts. Better
// Auth checks that the signed-in email matches the invitation and is
// verified, so a link sent to the wrong person is useless to them.
const acceptInvitation = () =>
  page(
    "Join a company",
    `<h1>Join a company on Stockroom sales</h1>
<p class="muted" id="intro">Sign in with the email address the invitation was sent to.</p>
<form id="form" hidden>
  <label for="name" id="name-label" hidden>Your name</label><input id="name" autocomplete="name" hidden>
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (10 characters or more)</label><input id="password" type="password" minlength="10" autocomplete="current-password" required>
  <button id="submit" type="submit">Sign in</button>
  <p><a href="#" id="toggle">Create an account instead</a></p>
</form>
<div id="invite" hidden>
  <p>You are signed in as <strong id="me"></strong>. <a href="#" id="switch">Not you? Sign in as someone else</a></p>
  <p id="details"></p>
  <button id="accept" type="button">Accept the invitation</button>
</div>
<p id="done" hidden></p>`,
    `
const invitationId = new URLSearchParams(location.search).get("id") || "";
let creating = false;
const $ = (id) => document.getElementById(id);
async function session() {
  const res = await fetch("/api/auth/get-session", { credentials: "same-origin" });
  return res.ok ? res.json() : null;
}
async function showInvite() {
  const s = await session();
  if (!s || !s.user) { $("form").hidden = false; return; }
  $("form").hidden = true;
  $("invite").hidden = false;
  $("me").textContent = s.user.email;
  const res = await fetch("/api/auth/organization/get-invitation?id=" + encodeURIComponent(invitationId), { credentials: "same-origin" });
  const inv = await res.json().catch(() => ({}));
  if (!res.ok) { $("accept").hidden = true; throw new Error(inv.message || "This invitation can't be found, has expired, or is for another email address."); }
  $("details").textContent = "Invitation to " + inv.organizationName + " as " + inv.role + ".";
}
$("toggle").addEventListener("click", (e) => {
  e.preventDefault();
  creating = !creating;
  for (const id of ["name", "name-label"]) $(id).hidden = !creating;
  $("name").required = creating;
  $("submit").textContent = creating ? "Create account" : "Sign in";
  e.target.textContent = creating ? "I already have an account" : "Create an account instead";
});
$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("email").value, password = $("password").value;
  try {
    if (creating) await post("/sign-up/email", { name: $("name").value, email, password });
    else await post("/sign-in/email", { email, password });
    await showInvite();
  } catch (err) { showError(err); }
});
// The browser may still be signed in as another account (for example the
// one used to connect an AI app). Signing out here lets the invited person
// sign in with the invited address instead.
$("switch").addEventListener("click", async (e) => {
  e.preventDefault();
  try {
    await post("/sign-out", {});
    $("invite").hidden = true;
    $("error").hidden = true;
    $("accept").hidden = false;
    $("form").hidden = false;
  } catch (err) { showError(err); }
});
$("accept").addEventListener("click", async () => {
  try {
    await post("/organization/accept-invitation", { invitationId });
    $("invite").hidden = true;
    $("done").hidden = false;
    $("done").textContent = "Done: you are now a member. In Claude or ChatGPT, reconnect the Stockroom connector and choose this company to work in it.";
  } catch (err) { showError(err); }
});
showInvite().catch(showError);`,
  );

/** Serves one of the sign-in pages, or returns null if the path isn't one. */
export function servePage(request: Request): Response | null {
  if (request.method !== "GET") return null;
  switch (new URL(request.url).pathname) {
    case PAGES.signIn:
      return signIn();
    case PAGES.chooseCompany:
      return chooseCompany();
    case PAGES.consent:
      return consent();
    case PAGES.acceptInvitation:
      return acceptInvitation();
    default:
      return null;
  }
}
