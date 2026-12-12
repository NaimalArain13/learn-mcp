// Webhook delivery for the Events extension (step 15): checking a callback
// URL, signing a delivery, and sending it.
//
// A webhook is the server calling an address the CLIENT chose. That makes it
// the one part of this server an outsider can point somewhere: at a private
// address inside a network (server-side request forgery, SSRF), or at
// somebody else's site, to flood it. So this file checks every address
// itself, and doesn't count on the platform to block anything:
//
// - https only, no user:password@ in the URL, the default port only;
// - the host must not be a private, local or otherwise special address
//   (the IANA special-purpose registries: 10/8, 127/8, 169.254/16, 192.168/16,
//   ::1, fc00::/7, fe80::/10 and the rest), and names like localhost or
//   *.internal are refused before anyone looks them up;
// - the name is resolved (over DNS-over-HTTPS) and EVERY address it gives
//   must be public, checked again at each delivery, not just at subscribe,
//   because a name can point somewhere else later (DNS rebinding);
// - redirects are never followed: a 3xx counts as a failed delivery, so a
//   public endpoint can't bounce the request to an internal one.
//
// What a Worker can't do: connect to the exact address it checked (fetch()
// takes a URL and resolves it again). So a name that changes its answer in
// the milliseconds between our check and the connection could still slip
// through. Cloudflare's network refuses private destinations from Workers as
// a second layer, but that is the platform's lock, not ours; NOTES.md says so.
//
// Signing: the Standard Webhooks scheme the spec requires.
//   webhook-signature: v1,<base64 HMAC-SHA256(secret, id + "." + timestamp + "." + body)>
// The secret is the CLIENT's (whsec_ + base64 of 24 to 64 random bytes), sent
// in events/subscribe; the server never makes one. The receiver checks the
// signature with it, so it knows a delivery came from whoever it gave the
// secret to.

/** Errors a delivery can end in: fixed words, never the endpoint's own response (the spec's lastError). */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

/** How long one delivery may take before it counts as failed (timeout). */
export const DELIVERY_TIMEOUT_MS = 5_000;
/** Deliveries stay small (the spec's profile says at most 256 KiB; ours are under 3 KB). */
export const MAX_BODY_BYTES = 16 * 1024;

// ---------------------------------------------------------------------------
// The secret

/** The secret's bytes, or null if it isn't whsec_ + base64 of 24 to 64 bytes. */
export function parseWebhookSecret(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** One v1 signature (the receiver accepts the delivery if any signature in the header verifies). */
export async function signDelivery(secret: Uint8Array, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

/** A high-entropy, header-safe message id (never made from the event id, as the spec asks). */
export function newWebhookId(kind?: "verification" | "terminated" | "gap"): string {
  const random = crypto.randomUUID().replace(/-/g, "");
  return kind ? `msg_${kind}_${random}` : `msg_${random}`;
}

// ---------------------------------------------------------------------------
// The address

/** Is this IPv4 address public (globally routable)? */
export function isPublicIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local (cloud metadata lives here)
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** The 8 groups of an IPv6 address, or null if it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  // An IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const p = v4[1]!.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return null;
    text = text.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** Is this IPv6 address public? Only 2000::/3 (global unicast), minus its special blocks. */
export function isPublicIPv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  // An IPv4-mapped address (::ffff:a.b.c.d) is really that IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPublicIPv4(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  if ((g[0]! & 0xe000) !== 0x2000) return false; // not global unicast: ::1, fc00::/7, fe80::/10, ff00::/8...
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false; // 2001::/23, IETF protocol assignments
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2002) return false; // 6to4 (wraps an IPv4 address we can't see)
  return true;
}

export const isPublicAddress = (ip: string) => (ip.includes(":") ? isPublicIPv6(ip) : isPublicIPv4(ip));

const isIpLiteral = (host: string) => /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * The checks that need no network: run at subscribe (an InvalidParams
 * answer) and again before each delivery.
 */
export function checkCallbackUrl(text: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "The callback URL isn't a valid URL." };
  }
  if (text.length > 2000) return { ok: false, reason: "The callback URL is too long (2,000 characters at most)." };
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL may not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, reason: "The callback URL must use the default https port (443)." };
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIpLiteral(host)) {
    if (!isPublicAddress(host)) return { ok: false, reason: "The callback URL points at a private or local address." };
  } else if (!host.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/.test(host)) {
    return { ok: false, reason: "The callback URL must name a public host." };
  }
  return { ok: true, url };
}

/** DNS-over-HTTPS lookups go here. A test can swap it. */
export const dns = {
  endpoint: "https://cloudflare-dns.com/dns-query",
  async resolve(host: string): Promise<string[]> {
    const answers: string[] = [];
    for (const type of ["A", "AAAA"]) {
      const res = await fetch(`${dns.endpoint}?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
      const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
      // Type 1 = A, 28 = AAAA. CNAME records (5) are followed by the resolver
      // and their final addresses are in the same answer.
      for (const a of body.Answer ?? []) if (a.type === 1 || a.type === 28) answers.push(a.data);
    }
    return answers;
  },
};

/** The full check, with the network: every address the name has must be public. */
export async function checkCallbackHost(url: URL): Promise<{ ok: true } | { ok: false; error: DeliveryError; reason: string }> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIpLiteral(host)) return isPublicAddress(host) ? { ok: true } : { ok: false, error: "connection_refused", reason: "private address" };
  let addresses: string[];
  try {
    addresses = await dns.resolve(host);
  } catch {
    return { ok: false, error: "connection_refused", reason: "the name couldn't be looked up" };
  }
  if (addresses.length === 0) return { ok: false, error: "connection_refused", reason: "the name has no address" };
  if (!addresses.every(isPublicAddress)) return { ok: false, error: "connection_refused", reason: "the name points at a private or local address" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Sending

export type SendResult =
  | { ok: true; status: number; body: string }
  /** retry: false for 410 Gone and 413 Too Large (the spec: don't retry those). */
  | { ok: false; error: DeliveryError; retry: boolean };

/**
 * POSTs one signed body to a callback URL, after checking the address again.
 * secrets: the current one first, and during a rotation the previous one too
 * (both signatures go in the header).
 */
export async function sendSigned(
  callbackUrl: string,
  subscriptionId: string,
  webhookId: string,
  body: string,
  secrets: Uint8Array[],
): Promise<SendResult> {
  const checked = checkCallbackUrl(callbackUrl);
  if (!checked.ok) return { ok: false, error: "connection_refused", retry: false };
  const host = await checkCallbackHost(checked.url);
  if (!host.ok) return { ok: false, error: host.error, retry: true };
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { ok: false, error: "http_4xx", retry: false };

  // A new timestamp and signature on every attempt (a retry keeps the id).
  const timestamp = Math.floor(Date.now() / 1000);
  const signatures = await Promise.all(secrets.map((s) => signDelivery(s, webhookId, timestamp, body)));
  let res: Response;
  try {
    res = await fetch(checked.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signatures.join(" "),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
      // Never follow a redirect: it could lead to an address we didn't check.
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as Error).name;
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: "timeout", retry: true };
    if (/tls|ssl|certificate/i.test((error as Error).message)) return { ok: false, error: "tls_error", retry: true };
    return { ok: false, error: "connection_refused", retry: true };
  }
  // Read a little of the answer (a verification echo is tiny), never more.
  const text = (await res.text().catch(() => "")).slice(0, 2048);
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, body: text };
  if (res.status === 410 || res.status === 413) return { ok: false, error: "http_4xx", retry: false };
  // A redirect (3xx) is a failure we don't follow; it is counted as a 4xx.
  return { ok: false, error: res.status >= 500 ? "http_5xx" : "http_4xx", retry: true };
}

/** Compares two strings in constant time (the verification challenge). */
export function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
