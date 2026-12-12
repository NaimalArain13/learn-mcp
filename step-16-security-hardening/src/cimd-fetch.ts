// Fetches Client ID Metadata Documents (CIMD) for Better Auth's cimd() plugin.
//
// With CIMD an AI app's client ID is a URL, for example
// https://chatgpt.com/oauth/client.json, and our auth server fetches that URL
// to learn the app's name and redirect URIs. That means a stranger chooses a
// URL and our server requests it: the classic set-up for server-side request
// forgery (SSRF), where an attacker makes a server call somewhere it shouldn't.
//
// Better Auth ships a fetcher for Node.js that pins DNS answers. Workers can't
// do that, so we bring our own, with the guards Workers allow:
// - only https URLs on a normal public host name (no IP literals, no localhost,
//   no credentials in the URL);
// - never follow a redirect (301, 302, 303, 307, 308): the redirect response is
//   handed back, so the plugin rejects it, and an allowed host can't bounce
//   the request somewhere else;
// - let 304 Not Modified through, because the plugin revalidates a cached
//   document with If-None-Match and needs that answer;
// - a short timeout, so a slow host can't hold a sign-in open.
// Cloudflare's network also refuses fetches from a deployed Worker to private
// address ranges, which covers the DNS-rebinding case we can't pin here.

const TIMEOUT_MS = 5_000;

// Host names that are never public, even when they look like ordinary names.
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];

/** Says why a client metadata URL is refused, or returns null if it's fine. */
export function refuseReason(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:") return "must use https";
  if (url.username || url.password) return "must not contain credentials";
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return "host is not public";
  // An IPv6 literal is written in brackets; an IPv4 literal is all digits and dots.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return "IP addresses are not allowed, use a host name";
  if (!host.includes(".")) return "host is not public";
  return null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * The transport Better Auth's cimd() plugin calls for metadata documents (and
 * for a client's jwks_uri). Same shape as fetch.
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? input.url : input.toString();
  const reason = refuseReason(url);
  if (reason) throw new TypeError(`Refused client metadata URL ${url}: ${reason}`);

  const response = await fetch(url, {
    ...init,
    method: "GET",
    // "manual" hands a redirect back to us instead of following it.
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    // Return the redirect as it is, never its target. The plugin treats any
    // answer other than 200 or 304 as a failed fetch.
    return new Response(null, { status: response.status, statusText: "Redirect refused" });
  }
  return response;
}
