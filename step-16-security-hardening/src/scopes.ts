// OAuth scopes per tool (step 16): what the AI APP may do with this server.
//
// Two different questions are answered for every call, by two different
// checks, and both must say yes:
//
// 1. The SCOPE (this file): may this app, holding this token, do this kind of
//    thing at all? A scope is granted when the person connects the app, and
//    it travels inside the signed token. An admin can connect a reporting app
//    with stockroom:read only, and that app can then never write, even though
//    the admin could. MCP SDK v2's requireScopes() checks it per tool, before
//    the tool's code runs, and answers 403 with
//    WWW-Authenticate: Bearer error="insufficient_scope", scope="..." so a
//    client can ask the person for more (step-up).
// 2. The ROLE and MEMBERSHIP (src/tenant.ts and each admin tool): may this
//    PERSON do it in this company, right now? That lives in the database, not
//    in the token, and is read on every request, so a removal or a demotion
//    works on the next call. requireScopes knows nothing about it: a token
//    with stockroom:admin held by a plain member still gets 403 from the
//    tool's own role check.
//
// Neither check replaces row-level security, the third guard, which keeps
// every query inside the company even if both of the above had a bug.

import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

export const SCOPES = {
  /** Read the company's sales, orders, reports, events, settings and playbook. */
  read: "stockroom:read",
  /** Create and change things: orders, drafts, reports. */
  write: "stockroom:write",
  /** Company administration: members, settings, policies, imports, approvals. */
  admin: "stockroom:admin",
} as const;
export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** Every resource scope, in the order the metadata and the 401 name them. */
export const RESOURCE_SCOPES: [Scope, ...Scope[]] = [SCOPES.read, SCOPES.write, SCOPES.admin];

/** The identity scopes Better Auth also issues (who the person is, refresh). */
export const IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

const R = [SCOPES.read] as const;
const W = [SCOPES.write] as const;
const A = [SCOPES.admin] as const;

/**
 * The scope each tool needs. Every tool MUST be listed: registering a tool
 * that isn't here throws when the server is built (src/index.ts), so a new
 * tool can't slip in without a decision. Admin tools need stockroom:admin,
 * AND the tool still checks the person's role in the database.
 */
export const TOOL_SCOPES: Record<string, readonly [Scope, ...Scope[]]> = {
  // Reading
  describe_schema: R,
  answer_business_question: R,
  compare_designs: R,
  list_orders: R,
  get_order: R,
  get_sales_summary: R,
  open_order_form: R,
  view_draft: R,
  get_import_status: R,
  get_report_status: R,
  search_sales_policy: R,
  find_products: R,
  list_my_companies: R,
  list_recent_events: R,
  get_company_settings: R,
  get_company_playbook: R,
  // Writing
  create_order: W,
  add_to_draft: W,
  clear_draft: W,
  submit_draft: W,
  start_sales_report: W,
  generate_sales_report: W,
  // Administration (the role is checked too, in the tool)
  bulk_import_orders: A,
  approve_report: A,
  add_policy_document: A,
  update_company_settings: A,
  update_company_playbook: A,
  list_company_members: A,
  invite_member: A,
  remove_member: A,
  list_audit_log: A,
};

/** The SDK's per-tool check for one tool. Throws for a tool with no decision. */
export function scopeChallengeFor(tool: string): ScopeChallengeHandler {
  const scopes = TOOL_SCOPES[tool];
  if (!scopes) throw new Error(`No scope decided for the tool "${tool}". Add it to TOOL_SCOPES in src/scopes.ts.`);
  return requireScopes(...scopes);
}

/**
 * The scope a non-tool request needs. The SDK's scopeChallenge only covers
 * tools, resources and prompts, so the methods this server registers by hand
 * (Events, Tasks) are checked in serveMcp with this table. Anything not named
 * here needs stockroom:read: no method is open to a token without a scope.
 */
export function scopesForMethod(method: string): readonly Scope[] {
  switch (method) {
    case "tools/call":
      return []; // checked per tool, by the SDK (scopeChallengeFor above)
    case "tasks/update": // answers a task's question, which lets it go on
    case "tasks/cancel":
      return W;
    default:
      return R;
  }
}

/** The scopes a verified token carries, from its space-separated scope claim. */
export function scopesFromClaims(claims: unknown): string[] {
  const scope = (claims as { scope?: unknown } | null)?.scope;
  if (typeof scope !== "string") return [];
  return scope.split(" ").filter((s) => s.length > 0);
}

/** The 403 a client gets when its token lacks a scope (RFC 6750 and RFC 9728). */
export function insufficientScope(missing: readonly string[], resourceMetadataUrl: string): Response {
  const scope = missing.join(" ");
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32_003, message: `403 Forbidden: this connection wasn't granted ${scope}. Reconnect the app and allow it.` }, id: null },
    {
      status: 403,
      headers: {
        "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl}"`,
      },
    },
  );
}
