# Tenancy decision record: Stockroom sales server (step 07)

Stockroom sells to many small distributors on a shared plan and to one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve them all, and no company may ever see another's data.

## 1. The three ways to keep tenants' data apart

| | Shared schema + row-level security ("pool") | Schema per tenant ("bridge") | Database (or Neon project) per tenant ("silo") |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`; Postgres policies hide other companies' rows. One bug in a policy, or a role with `BYPASSRLS`, exposes everyone. | Better: tables are separate, but one role and one `search_path` mistake still crosses schemas, and they share one database. | Strongest. Different database, different connection string; a query for one company physically can't read another's rows. |
| **Cost** | Lowest. One database, one Hyperdrive config, one pool for everyone. | Low, but thousands of schemas make the catalog heavy and slow. | Highest per customer: one database, one Hyperdrive config and (as a Neon project) one compute each. |
| **Migrations** | One run. | One run per schema, inside one database. | One run per database. Needs a script that reaches every database, or a forgotten one drifts. |
| **Noisy neighbours** | One heavy company slows everyone sharing the compute. Needs per-company limits. | Same compute, same problem. | Contained: with its own Neon project a company has its own compute (and autoscaling). |
| **Backups and restore** | One backup. Restoring one company means picking its rows out. | Per schema dumps are possible but manual. | Per company. A Neon project gets its own branches and point-in-time restore. |
| **Compliance** | Hard to promise "your data is in its own place" or a region. | Still one database. | Easy to promise: own database, own region (as a Neon project), deleted as a whole when the contract ends. |
| **Onboarding a company** | Nothing to create: the first row is the start. | Create a schema, run migrations. | Create a database (or project), a role password, a Hyperdrive config and a binding, then deploy. |

## 2. Decision

- **Shared tier (the default): shared tables with row-level security.** Every small distributor lives in `neondb` on the Neon `step-07` branch, kept apart by the forced policies from step 06 (`org_id = current_setting('app.tenant_id')`), set for one transaction at a time by `forTenant()`. It costs nothing extra per company, migrates in one run, and two locks guard every query: the `org_id` filter in the query and the policy in the database.
- **Enterprise tier: a dedicated database.** The retailer gets its own database, reached through its own Hyperdrive config and its own binding (`TENANT_DB_ENTERPRISE`). The same migrations run on it, so the same row-level security applies there too, as a second lock.
- **No schema-per-tenant tier.** It costs almost as much effort as a dedicated database (migrations per schema) without the isolation, backups or compliance story that the retailer is paying for.
- **Where the dedicated database lives here.** In this bootcamp it is a second database, `stockroom_enterprise`, on the same Neon `step-07` branch, so it costs nothing and the connector role (roles belong to a Neon branch) works in both. A real enterprise customer would get its own **Neon project**: its own compute (no noisy neighbour), its own region, its own backups, and one thing to delete when the contract ends. The code doesn't change: only the Hyperdrive config's connection string does.

## 3. One tenant context per request

`src/tenant.ts` resolves `{ orgId, userId, role, tier, database, clientId, requestId }` once per `/mcp` request, before any tool runs:

- **Company and user** come only from the verified access token (`org_id` and `sub`). The user picked the company on the choose-company page when they connected, and the token speaks for that company for its whole life. **No tool, resource or prompt takes a company or user id**, and a test checks every tool's input schema for one.
- **Membership and role** are read from D1's `member` table on every request, in the same query as the tier. A removed member is refused on their next call, and a demoted admin loses admin tools on their next call, with the token they already hold (a token lives up to an hour).
- **Tier and database** come from D1's `tenant` table (migration `0002`). No row means shared (`HYPERDRIVE`). A dedicated row must name a `TENANT_DB_<NAME>` binding; a broken row is refused, never quietly sent to the shared database.

**Why the `tenant` table is in D1, not Neon.** D1 holds only sign-in data, and this table is sign-in data: which company, and which database to open for it. The router must know that before it can open any Neon database, and it is read in the same D1 query as the member's role, so routing costs no extra round trip. No business row is in D1.

## 4. Every place the server touches company data, and how it gets the company

| Place | Company comes from | How it is kept apart |
| --- | --- | --- |
| The 13 tools | `tenant` from `createServer(ctx)` | Every query runs in `forTenant(tenant, ...)` and filters by `tenant.orgId`. |
| Business tables in Neon (shared) | `set_config('app.tenant_id', orgId, true)` in `forTenant()` | Forced row-level security on all 11 tables with `org_id` (10 from step 06, plus `company_settings`). |
| Business tables in Neon (dedicated) | Same | Its own database through its own binding, plus the same forced policies. |
| Which database | `tenant.database` | The router (`connectionStringFor`) accepts only `HYPERDRIVE` and `TENANT_DB_*`, and fails if the binding is missing. |
| Hyperdrive | n/a | Query caching **off** on every config: the cache keys on query text and can't see `app.tenant_id`. |
| Company settings cache (Workers KV) | `tenantKey(tenant, "settings")` | Key `org:<orgId>:settings`. Cleared on update. A key part can't contain `:`, so no part can pose as another company. |
| Members, invitations (D1) | `tenant.orgId` | Every member query names the company; `list_my_companies` lists only the caller's own memberships, without company ids. |
| Logs | `tenant.orgId`, `tenant.requestId` | Log fields start with the company and the request, and hold Postgres error codes only, never a row. |
| Resources and prompts | n/a | The server has none since step 05; a test checks that no URI or prompt name returns anything. |
| Durable Objects, queues, Workflows, tasks, events (steps 11 to 15) | `tenantObjectName(tenant)`, `envelopeFor(tenant)` | Named `org:<orgId>:user:<userId>`; each message carries `{ orgId, userId, requestId }` (no role), and the handler calls `resumeFromEnvelope()` to re-check membership and role before each consequential action. |

## 5. A company's life

- **Create.** Signing up creates a personal company with the new user as its admin (from step 04). A company is shared-tier until the operator adds a `tenant` row, which must happen **before** any of its data is loaded: moving a company that already has data between tiers means copying its rows and is not built here.
- **Invite.** An admin calls `invite_member` (email, member or admin). The server sends no email, so the tool returns an `accept_url` the admin passes on. Calling it twice returns the same pending invitation. It expires after 48 hours.
- **Accept.** The person opens `/accept-invitation`, signs in or signs up with the invited address, and accepts. Better Auth checks that the signed-in email matches the invitation **and is verified** (`requireEmailVerificationOnInvitation: true`).
- **Work in another company.** There is no switch-company tool. The person reconnects the connector and picks the company on the choose-company page; the new token speaks for it. `list_my_companies` says so.
- **Change a role.** Read from D1 on every request, so it applies on the next call.
- **Remove.** An admin calls `remove_member` (by email). The member row and their invitations to that company are deleted; their next call is refused. They keep their account and other companies. An admin can't remove themselves, so a company always keeps at least one admin.
- **Close a company (runbook, not a tool).** Deleting a company is irreversible and must reach every store: delete its rows in its Neon database (or drop the dedicated database or Neon project), its KV keys (`org:<orgId>:*`), its `tenant` row and its Hyperdrive config, then the organization in D1 (members and invitations cascade). Not built as a tool, because no model should be able to start it.

### The invitation limits

- **Emails are not verified.** The server sends no email, so nobody's address is verified when they sign up, and anyone can sign up with any address. That is exactly why acceptance requires a *verified* match: otherwise whoever got hold of the link could create an account with the invited address and join. Today the operator marks an address verified by hand (`UPDATE "user" SET "emailVerified" = 1 ...` in D1) after checking it out of band. With an email provider, Better Auth's email verification would do this instead.
- **The link is the only notice.** The person learns of the invitation only from the admin.
- **One role at a time.** Inviting the same address with another role creates a new invitation; the old one stays pending until it expires.

## 6. Noisy neighbours

Not handled in code yet. The shared tier shares one Neon compute, so one company's large import can slow the others. Per-company rate limits come with Durable Objects (step 11) and plans with usage limits in step 20; a company that still needs more moves to the dedicated tier, which as a Neon project has its own compute.

## 7. Proof: the cross-tenant suite

`test/tenancy/` acts as one company and tries to reach the other through every route, with two companies: **Alpha** on the shared tier and **Bravo** on the dedicated tier (its rows in a second test database behind `TENANT_DB_ENTERPRISE`). Every attempt must fail, and every check also asserts the caller still sees its *own* data, so a tool that ran as nobody can't pass by returning nothing.

| Attempt | Result |
| --- | --- |
| Each company's rows sit only in its own tier's database; a dedicated company's new order lands in its own database | Passes |
| Guessed order references, both ways: the same "not found" words as an order that doesn't exist | Refused |
| An order placed for the other company's customer | Refused |
| Every tool, called by each company: never the other's customer, email or settings marker | Never seen |
| A tool argument naming the other company (`org_id`, `orgId`, `company_id`, `tenant`) | Ignored: the token's company decides; no input schema has such a field |
| Resource URIs and prompt names containing the other company's id | Nothing served |
| KV: every key starts with `org:<orgId>:`; an update clears only its own company's key | Passes |
| A query with its `WHERE` removed, through the router, on both tiers | Row-level security shows only the caller's rows (the demo company's rows in the dedicated database stay hidden) |
| One company's context pointed at the other's database | Sees nothing |
| Choosing a company the user doesn't belong to when connecting | Refused (403) |
| A validly signed token naming a company the user isn't in | Refused (403) before any tool runs |
| A member calling each admin tool; a demoted admin with the same token | 403, nothing changed |
| A removed member's next call, with the token they hold | 403; their own company still works |
| Accepting an invitation as another person, or with an unverified address, or after removal | Refused |

Result on the local test database (2026-12-06): all 37 tests in `test/tenancy/` pass, and the whole suite (103 tests) passes. *(Update this line with your own run on your Neon dev branch.)*

**Would it catch a leak?** A suite that has never failed proves little, so three bugs were planted, one at a time, and the suite run:

| Planted bug | Tests that failed |
| --- | --- |
| The router ignores the tenant's database and always opens the shared one | 7: Bravo's writes, both companies' tool answers, guessed references, the every-tool check, the KV check and both `WHERE`-removed checks |
| The settings cache key without the company (`"settings"`) | 3: the every-tool check (Alpha saw Bravo's threshold), the KV key check and the cache-clearing check |
| The tenant module lets a non-member through as a member | 4: the forged-company token, the removed member's next call, the non-member lookup and the background re-check |
