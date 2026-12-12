// Better Auth: the OAuth authorization server for this MCP server.
//
// When someone adds the connector in Claude or ChatGPT, the app is sent here to
// sign in. Better Auth checks the password, asks the person to allow the app,
// and issues an access token (a signed JWT) that the app then sends with every
// /mcp request. Users, sessions, companies, members, OAuth clients and the
// signing keys all live in D1 (binding DB). Business data never goes there.
//
// This file must not import "cloudflare:workers", because Better Auth's CLI
// also loads it (through auth.cli.ts) in Node.js to generate the D1 schema.

import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch.js";
import { IDENTITY_SCOPES, RESOURCE_SCOPES } from "./scopes.js";

/** What the auth setup needs from the Worker's environment. */
export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

/** The roles a company member can have in this server. */
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The pages this Worker serves for the sign-in flow (see src/pages.ts). */
export const PAGES = {
  signIn: "/sign-in",
  consent: "/consent",
  chooseCompany: "/choose-company",
  acceptInvitation: "/accept-invitation",
} as const;

/** The MCP endpoint's full URL: the "resource" every token is issued for. */
export const mcpResource = (baseUrl: string) => `${baseUrl.replace(/\/$/, "")}/mcp`;

// `database` is the D1 binding in the Worker. Better Auth's CLI passes a
// throwaway SQLite database instead, because it runs in Node.js, not Workers.
export function authOptions(
  env: Omit<AuthEnv, "DB"> & { DB: D1Database | undefined },
  database: BetterAuthOptions["database"] = env.DB,
) {
  const options = {
    // Better Auth recognises a D1 binding and uses it through Kysely.
    database,
    // Signs session cookies, the signed OAuth query and encrypts the private
    // signing key at rest. Set with `wrangler secret put`, never committed.
    secret: env.BETTER_AUTH_SECRET,
    // The public address of this Worker. With the default basePath, the OAuth
    // issuer is `${BETTER_AUTH_URL}/api/auth`.
    baseURL: env.BETTER_AUTH_URL,
    // Staff sign in with email and password in this step. Single sign-on with
    // a company's own identity provider is the optional prompt 9.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // The sign-in pages and the API are on the same origin, so no other site
    // may post to /api/auth.
    trustedOrigins: [env.BETTER_AUTH_URL],
    // The jwt plugin's own GET /token (a JWT for the browser session) is not
    // needed, and handing out session JWTs signed with the same key as access
    // tokens would blur the two, so it's switched off.
    disabledPaths: ["/token"],
    // The Workers runtime has no long-lived process, so Better Auth's
    // anonymous usage telemetry is switched off.
    telemetry: { enabled: false },
    databaseHooks: {
      session: {
        create: {
          // Runs whenever someone signs up or signs in, before their session
          // is saved. A user with no company yet (a first sign-up) gets a
          // personal company with themselves as its admin, so every user
          // belongs to a tenant. The session then starts in the user's first
          // company; someone in several companies chooses on the
          // choose-company page before the token is issued.
          // (Done here rather than in a user hook, because Better Auth runs
          // "after user created" hooks only once the whole request is done,
          // which is after the session already exists.)
          before: async (session, ctx) => {
            if (!ctx) return;
            const adapter = ctx.context.adapter;
            const first = await adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
              sortBy: { field: "createdAt", direction: "asc" },
              limit: 1,
            });
            let orgId = first[0]?.organizationId;
            if (!orgId) {
              const user = await ctx.context.internalAdapter.findUserById(session.userId);
              const now = new Date();
              // Rows go through Better Auth's own adapter, so they are stored
              // exactly as the organization plugin expects them.
              const org = await adapter.create<{ id: string }>({
                model: "organization",
                data: {
                  name: `${user?.name || user?.email.split("@")[0] || "My"}'s company`,
                  slug: `personal-${session.userId.toLowerCase()}`,
                  createdAt: now,
                },
              });
              await adapter.create({
                model: "member",
                data: { organizationId: org.id, userId: session.userId, role: "admin", createdAt: now },
              });
              orgId = org.id;
            }
            return { data: { ...session, activeOrganizationId: orgId } };
          },
        },
      },
    },
    plugins: [
      // Signs access tokens as JWTs (EdDSA by default) and publishes the public
      // keys at /api/auth/jwks, so the MCP route can check them. The header
      // that would put a session JWT on every response is not needed.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. The person who creates a
      // company is its admin; an admin invites others as member or admin
      // (the invite_member tool, step 07).
      organization({
        creatorRole: "admin",
        // The server sends no email, so an invitation is accepted on our own
        // /accept-invitation page. Only a signed-in user whose email matches
        // the invitation AND is verified may accept it: anyone can sign up
        // with any address, so an unverified match proves nothing. See the
        // invitation limits in TENANCY.md.
        requireEmailVerificationOnInvitation: true,
      }),

      // The OAuth 2.1 authorization server for MCP. It is the OAuth provider
      // (built on @better-auth/oauth-provider), so oauthProvider() is NOT added
      // as well. It also serves the protected-resource metadata clients read
      // after their first 401.
      mcp({
        // The only resource tokens are issued for. Tokens carry it as their
        // audience, and /mcp refuses a token issued for anything else.
        resource: mcpResource(env.BETTER_AUTH_URL),
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,
        // openid/profile/email: who the user is. offline_access: a refresh
        // token, so the connector keeps working after the 1-hour access token.
        // Step 16: plus this server's own scopes (src/scopes.ts):
        // stockroom:read, stockroom:write and stockroom:admin. They are listed
        // in the protected-resource metadata, so clients know to ask for them,
        // and each tool requires one of them.
        scopes: [...IDENTITY_SCOPES, ...RESOURCE_SCOPES],
        // Only a person signing in can get a token. The client_credentials
        // grant (a token for a machine, with no user) is left out, because
        // every /mcp call must name a user and a company.
        grantTypes: ["authorization_code", "refresh_token"],
        // Dynamic Client Registration is the fallback the 2026-07-28 spec
        // still allows for older clients that don't send a metadata URL. A
        // registered client is public (no secret) and must use PKCE.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        // After sign-in, someone in more than one company picks the company
        // this connection is for. Their choice becomes the consent's
        // reference, and the reference becomes the token's org_id claim.
        postLogin: {
          page: PAGES.chooseCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            if (isContinuation) return !session.activeOrganizationId;
            const count = await countCompanies(env.DB, user.id);
            return count > 1;
          },
          consentReferenceId: ({ session }) => {
            const orgId = session.activeOrganizationId;
            if (typeof orgId !== "string" || !orgId) throw new Error("No company selected for this connection.");
            return orgId;
          },
        },
        // The company chosen above travels inside the signed token, so /mcp
        // reads it from the token and never from anything the model sends.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the preferred way, in the 2026-07-28
      // spec, for an AI app to say who it is. Its client_id is an https URL to
      // a JSON document with its name and redirect URIs, which we fetch with
      // our own guarded fetcher (src/cimd-fetch.ts).
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;

  return betterAuth(options);
}

async function countCompanies(db: D1Database | undefined, userId: string): Promise<number> {
  if (!db) return 0;
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Builds the auth instance for one request. On Workers it's built per request
 * rather than once per isolate: an instance cached between requests can hang,
 * because it holds on to I/O objects from the request that created it.
 */
export function createAuth(env: AuthEnv) {
  return authOptions(env);
}
export type Auth = ReturnType<typeof createAuth>;
