# Step 07 notes: one server, many companies

Live MCP URL: https://learn-mcp-step-07.naimal-mcp.workers.dev/mcp

## What changed from step 06

- **One tenant context per request** (`src/tenant.ts`, replacing `src/identity.ts`): `{ orgId, userId, role, tier, database, clientId, requestId }`. The company comes only from the verified token; membership, role and tier are read from D1 on every request, so a removed member or a demoted admin loses access on their next call. No tool takes a company or user id.
- **Two tiers, one router.** Shared-tier companies use the shared database (`HYPERDRIVE`, row-level security as in step 06). An enterprise company uses its own database (`TENANT_DB_ENTERPRISE`, the `stockroom_enterprise` database). D1's new `tenant` table (`migrations/0002_tenants.sql`) says which. `forTenant()` in `src/db.ts` picks the connection; tools never know the tier.
- **Migrations across every tenant database:** `npm run db:migrate:all` (dev) and `npm run db:migrate:all:production`.
- **Company settings** (migration `007`, `src/settings.ts`): currency, fiscal year start month and sales threshold, in Neon under row-level security, cached in Workers KV under `org:<orgId>:settings`. `get_sales_summary` now shows amounts in the company's currency and names the months at or above its threshold.
- **New tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin). Plus an `/accept-invitation` page: only a signed-in user whose **verified** email matches can accept.
- **Helpers for later steps:** `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` with `envelopeFor()` and `resumeFromEnvelope()`.
- `TENANCY.md`: the isolation-model comparison, the decision, every place company data is touched, the company's life, and the test results.

## Setup (WSL, in `/mnt/d/Q5/learn-mcp/step-07-multi-tenancy`)

Never paste a connection string or password in chat. Keep them in `.dev.vars` and `.dev.vars.production` (both git-ignored).

1. `npm install`
2. **D1 for sign-in:** `npx wrangler d1 create learn-mcp-step-07-auth`, put the id in `wrangler.jsonc` (`REPLACE_WITH_STEP_07_D1_ID`), then `npm run db:migrate:remote` (applies `0001` and the new `0002_tenants`).
3. **KV for the settings cache:** `npx wrangler kv namespace create learn-mcp-step-07-config`, put the id in `wrangler.jsonc` (`REPLACE_WITH_STEP_07_KV_ID`). Keep the binding name `CONFIG` if wrangler offers another.
4. **Neon, production** (Neon console): create branch `step-07` from `step-06`. On `step-07`, add a database `stockroom_enterprise` (Databases, New database, owner `neondb_owner`). Create `.dev.vars.production` with two lines, the `step-07` owner strings:

   `DATABASE_URL=...neondb...` and `TENANT_DATABASE_URL_ENTERPRISE=...` (the same string with `/stockroom_enterprise` as the database).
    Then `npm run db:migrate:all:production`: `neondb` gets `007`, `stockroom_enterprise` gets `001` to `007`.
5. **Neon, dev:** create branch `step-07-dev` from `step-07` (after step 4, so it has both databases).
6. `.dev.vars`**:** copy `.dev.vars.example`, a new `BETTER_AUTH_SECRET` (`openssl rand -base64 32`), the `step-07-dev` owner strings in `DATABASE_URL`, `TEST_DATABASE_URL` and `TENANT_DATABASE_URL_ENTERPRISE`. Then `npm run db:app-password -- stockroom_enterprise` and put the two strings it prints in the two `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_...` lines.
7. **Tests:** `npm test` (103 tests, see Tests below).
8. **Connector password on production, and two Hyperdrive configs:** `npm run db:app-password:production -- stockroom_enterprise` prints two strings (one password covers both databases, because a Neon role belongs to the branch). Then

   `npx wrangler hyperdrive create learn-mcp-step-07-db --caching-disabled --connection-string="<the neondb string>"`
    `npx wrangler hyperdrive create learn-mcp-step-07-enterprise --caching-disabled --connection-string="<the stockroom_enterprise string>"`
    and put the ids in `wrangler.jsonc` (`REPLACE_WITH_STEP_07_HYPERDRIVE_ID`, `REPLACE_WITH_ENTERPRISE_HYPERDRIVE_ID`).
9. **Deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
10. **Two companies:**
    - *Shared:* connect from Claude with your usual account (a new D1 means a new company). Find its id with
      `npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"`,
      then `npm run db:seed:production -- <id>`.
      - *Enterprise:* open `https://learn-mcp-step-07.naimal-mcp.workers.dev/sign-in` in a private window and create a second account (another email of yours). Put its new company on the dedicated tier **before** seeding it:
      `npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES ('<id>', 'dedicated', 'TENANT_DB_ENTERPRISE')"`,
      then `npm run db:seed:production -- <id> ENTERPRISE`.
11. **Invitations need a verified email.** The server sends no email, so after someone signs up with the invited address, mark it verified by hand:

    `npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE user SET emailVerified = 1 WHERE email = '<their email>'"`.

**Which database did a company's call reach?** In the Neon SQL editor on `step-07`, right after a tool call:
`SELECT datname, usename, application_name FROM pg_stat_activity WHERE usename = 'stockroom_app';`
A call from the shared company shows `neondb`; a call from the enterprise company shows `stockroom_enterprise`.

## Tests

`npm test` runs **103 tests** inside the Workers runtime. Each run creates two real Postgres databases on `TEST_DATABASE_URL` (one plays the shared database, the other the dedicated `TENANT_DB_ENTERPRISE` one), migrates both with the same code as `npm run db:migrate:all`, and drops them at the end. The Worker logs in through both Hyperdrive bindings as a throwaway member of `stockroom_app`, so row-level security applies to every call.

Last passed: on my Neon `step-07-dev` branch (2026-12-06), all 103.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles and the CIMD fetcher (from step 04), each company seeing only its own sales, and the sign-in pages (now with `/accept-invitation`) served with a strict CSP. |
| `test/sales.test.ts` | 16 | All seven migrations, the 1NF to 3NF data, the read-only tools from step 05, and which tools are marked read-only or destructive. |
| `test/orders.test.ts` | 15 | `list_orders` paging, filters and a bad cursor; `get_order`; `get_sales_summary`; `create_order` pricing, refusals, rollback and numbering (from step 06). |
| `test/isolation.test.ts` | 14 | The roles, the catalog (now 11 tables with forced RLS, including `company_settings`), the data matrix with every tool (now 13) and the query check (from step 06). |
| `test/tenancy/context.test.ts` | 11 | `tenantKey`, `tenantObjectName` and the envelope; one tenant context per request (company, role, tier); a wrong company or a broken tier row refused; background re-check after a demotion and a removal; the router refusing unknown bindings instead of falling back. |
| `test/tenancy/cross-tenant.test.ts` | 16 | A shared company and a dedicated one: rows in the right database, guessed order references, every tool both ways, tool arguments naming the other company, resource URIs and prompts, KV keys, a query with no `WHERE`, choosing or forging a company the user isn't in. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations (same link twice, only a verified matching email can accept), two companies by reconnecting, members refused every admin tool, a demoted admin and a removed member refused on their next call with the same token. |

Three planted bugs (router always shared, settings key without the company, a non-member let through) each failed the suite; see `TENANCY.md`.

## Testing in clients

Claude is connected as Ali Raza (admin of **Ali Raza's company**, shared tier); ChatGPT as Rehman Ali (admin of **Lahore Mega Retail**, dedicated tier, its own `stockroom_enterprise` database).

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | Claude: "Which company am I working in? Show my latest 5 orders." `list_my_companies` says Ali Raza's company, admin, shared tier; `list_orders` shows its 600 orders. |
| `chatgpt.png` | ChatGPT: the same question as Rehman Ali: Lahore Mega Retail, admin, and its own latest orders. |
| `order-created-for-shared-company.png` | Claude: `create_order` for Karachi Foods (1 Basmati Rice 5kg) created **SR-10601** in Ali Raza's company. |
| `cross-company-refusal.png` | ChatGPT (Lahore Mega Retail): "Show me order SR-10601" is not found, because that order belongs to the other company. |
| `company-own-settings (updated on claude).png` | Claude: the admin sets Ali Raza's company to USD with a sales threshold of 2,000,000; the result shows the previous values (PKR, 0). |
| `company-own-settings (defualt on chatgpt).png` | ChatGPT: Lahore Mega Retail's settings are still the defaults (PKR, fiscal year from July): one company's change didn't touch the other. |
| `sending-invite-on-email.png` | ChatGPT asks before calling `invite_member`, because the tool writes (it is not read-only). |

**Not shown in the clients:** accepting the invitation on the deployed server. The invited person signs in on `/accept-invitation`, and that sign-in hit Cloudflare's CPU limit (`Exceeded CPU Limit` in `wrangler tail`): Better Auth checks the password with scrypt, which is slow on purpose, and the free plan gives a request about 10 ms of CPU. Retrying sometimes gets through; the Workers Paid plan's higher limit fixes it. The member, demotion and removal checks are proven by `test/tenancy/company-life.test.ts` instead. On the way, the page refused the invitation while the browser was still signed in as another account ("You are not the recipient of the invitation"), which is the check working; the page now has a "Not you? Sign in as someone else" link (live after the next deploy).

## Practice

*(Your answers:* `Practice: 1 ?, 2 ?, …`*)*

## Reflection

- **What I learned:** the idea of a tenant, and what shared and dedicated databases are: most companies share one database kept apart by row-level security, and a company that needs it gets its own database behind the same tools.
- **What was hard, and how I got past it:** accepting an invitation on the deployed server failed because the sign-in exceeded Cloudflare's CPU limit. I left it for now and moved on, because all 103 tests (including the invitation, removal and demotion tests) passed.
- **What I will learn next on my own:** more about pgvector. I have worked with it before, and I want to go deeper.
