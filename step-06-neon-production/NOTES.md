# Step 06 notes: production data tools on Neon

Live MCP URL: https://learn-mcp-step-06.naimal-mcp.workers.dev/mcp

## What changed from step 05

- **Hyperdrive.** The Worker has no database connection string any more. It reaches Neon only through the `HYPERDRIVE` binding, which keeps a pool of connections warm, so a tool call doesn't pay for a new TLS and Postgres handshake to Neon each time. Query caching is **off** (`--caching-disabled`), because the cache keys on the query text and can't see the company set in the transaction.
- **Two roles.** The owner role (`neondb_owner`) runs migrations and the seed script. The connector role `stockroom_app` (migration `005`, created in SQL with `NOBYPASSRLS`, not in the Neon console) is the only role Hyperdrive logs in as. It can read and write the five business tables and read `staging.flat_sales`, and nothing else: no `CREATE`, no `TRUNCATE`, no `schema_migrations`.
- **Row-level security** (migration `006`) is enabled and forced on all ten tables that have `org_id`, with one policy for all roles: `USING` and `WITH CHECK` both `org_id = NULLIF(current_setting('app.tenant_id', true), '')`. With no company set, a query sees nothing.
- **`forTenant(ctx, fn)`** in `src/db.ts` is the only way tools reach the database: `BEGIN`, `set_config('app.tenant_id', $1, true)` with the company from the verified token, the tool's queries, `COMMIT`. `true` means the setting ends with the transaction, so a pooled connection never carries a company to the next request.
- **New tools:** `list_orders` (filters and cursor paging), `get_order`, `get_sales_summary` (by month, product or customer) and `create_order` (one transaction, price copied from today's list price, the next `SR-` number under a per-company lock).
- **Lesson 19.10 gaps:** "not found" is word for word the same for a missing order and another company's; no role has `TRUNCATE`; no `SECURITY DEFINER` function or policy-skipping view; errors are logged by Postgres error code only, never the message (which can quote a row).
- The seed script now sets the company too (row-level security applies to the owner): it reads the demo rows as the demo company into temporary tables, then writes them as your company.

## Setup (WSL, in `/mnt/d/Q5/learn-mcp/step-06-neon-production`)

Never paste a connection string or password in chat.

1. `npm install`
2. **D1 for sign-in:** `npx wrangler d1 create learn-mcp-step-06-auth`, put the id in `wrangler.jsonc` (`REPLACE_WITH_STEP_06_D1_ID`), then `npm run db:migrate:remote`.
3. **Neon branches** (Neon console): create branch `step-06` from `step-05`. Copy its owner connection string, then run the new migrations on it:
   `DATABASE_URL="<step-06 owner string>" npm run db:migrate` (applies `005` and `006`).
   Then create branch `step-06-dev` from `step-06`, so dev has the same schema and role.
4. **`.dev.vars`:** copy `.dev.vars.example`, a new `BETTER_AUTH_SECRET` (`openssl rand -base64 32`), and the `step-06-dev` owner string in `DATABASE_URL` and `TEST_DATABASE_URL`.
5. **Connector password on dev:** `npm run db:app-password`, and put the string it prints in `.dev.vars` as `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.
6. **Tests:** `npm test` (66 tests, see Tests below).
7. **Connector password on production, and Hyperdrive:**
   `DATABASE_URL="<step-06 owner string>" npm run db:app-password`, then
   `npx wrangler hyperdrive create learn-mcp-step-06-db --caching-disabled --connection-string="<the string it printed>"`
   and put the id in `wrangler.jsonc` (`REPLACE_WITH_HYPERDRIVE_ID`).
8. **Deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
9. **Your data:** sign in once from Claude (a new D1 means a new company id), find the id with
   `npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"`,
   then `DATABASE_URL="<step-06 owner string>" npm run db:seed -- <id>`.

**Did it go through Hyperdrive?** In the Neon SQL editor on `step-06`, run
`SELECT usename, application_name, backend_start FROM pg_stat_activity WHERE usename = 'stockroom_app';`
after a few tool calls: the connections belong to `stockroom_app`, and they stay open between calls (Hyperdrive's pool), instead of one per request. The Cloudflare dashboard (Storage & databases, Hyperdrive, `learn-mcp-step-06-db`) shows the query count too.

## Tests

`npm test` runs **66 tests** inside the Workers runtime, against a real Postgres database each run creates on `TEST_DATABASE_URL` (the `step-06-dev` branch), migrates and drops. The Worker in the tests logs in through the `HYPERDRIVE` binding as a throwaway member of `stockroom_app`, so row-level security is on for every tool call. Result on `step-06-dev` (2026-12-06): all 66 pass. The first full run took about 7.5 minutes, and two of the longest tests (the data matrix and paging through every order) went past the old 20-second limit, so the limit is now 120 seconds; re-run, both pass.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles and the CIMD fetcher (from step 04), and each company seeing only its own sales. |
| `test/sales.test.ts` | 16 | All six migrations, the 1NF to 3NF data, and the read-only tools from step 05. |
| `test/orders.test.ts` | 15 | `list_orders` paging every order exactly once, filters, a bad cursor; `get_order`; `get_sales_summary` adding up; `create_order` pricing, refusals, a failed line rolling back the header, and three orders at once without a numbering clash. |
| `test/isolation.test.ts` | 14 | The roles (no BYPASSRLS, no schema changes, no TRUNCATE), the catalog (RLS forced on every table, no SECURITY DEFINER, no policy-skipping view), the data matrix (company B against every table and tool of company A's) and the query check (same answers with RLS switched off). |

## Testing in clients

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | Claude: "Show me my latest 10 orders" calls `list_orders`: 600 orders match, a page of 10, and a cursor for the next page. |
| `next-page.png` | Claude: the next page, `list_orders` called again with the cursor. |
| `create-new.png` | Claude: `create_order` for Karachi Foods (3 Basmati Rice 5kg, 2 Cooking Oil 5L) created SR-10601. |
| `not-found.png` | Claude: `get_order` for SR-1001, which doesn't exist (my references are five digits): "No order SR-1001 in your company", the same words another company's order would get. |
| `bad-request.png` | Claude: an order for "Unicorn Milk" refused, with my real product names listed, and no order created. |
| `chatgpt.png` | ChatGPT: my latest 10 orders through `list_orders`, with SR-10601 (made in Claude) at the top. |
| `chatgpt-create-order.png` | ChatGPT: the `create_order` call for Karachi Foods (3 Basmati Rice 5kg, 2 Cooking Oil 5L), waiting for **Allow once** or **Deny**. ChatGPT asks first because `create_order` is marked as not read-only. |
| `order-confirm.png` | ChatGPT: after I confirmed, the order was saved as **SR-10602** (3 Basmati Rice 5kg at 2,695 and 2 Cooking Oil 5L at 3,135, total PKR 14,355). |
| `hyperdrive-proof.png` | Neon SQL editor on `step-06`, right after a tool call: `pg_stat_activity` shows one connection from user `stockroom_app` with application name **Cloudflare Hyperdrive**. So the Worker reaches Neon through Hyperdrive, as the connector role, not as the owner. (Run a few minutes after the last call, the same query returned no rows: Hyperdrive closes idle connections.) |

**Same order twice, two references.** I created the same order (Karachi Foods, 3 Basmati Rice 5kg and 2 Cooking Oil 5L, total 14,355) twice: first in Claude (SR-10601, `create-new.png`), then in ChatGPT (SR-10602, `order-confirm.png`). The server didn't reuse SR-10601. Each call is a new order with the next number, because `create_order` adds a row every time it runs: it is not idempotent (`idempotentHint: false`). That is why both clients confirm before calling it. A retry after a network error would make a second order too.

## Which check catches which bug

Three bugs were planted one at a time, the tests run, and the bug removed.

| Planted bug | Caught by | Not caught by |
| --- | --- | --- |
| 1. The `orders` policy's `WITH CHECK` set to `true` (so B may write a row for A) | Data matrix: "inserts: as B, no row can be written for A", and the catalog check of every policy | |
| 2. `list_orders` querying outside `forTenant` (no company set) | Data matrix: the positive control ("must show B's own rows"), plus the `list_orders` tests | The "never A's rows" checks: with no company set, row-level security fails closed and shows nothing, so nothing leaks, the tool just breaks |
| 3. A query with no `org_id` in its `WHERE` (`compare_designs`' `customers` query) | The query check: "gives the same answers with row-level security switched off" | The data matrix: row-level security still hides A's rows, so the tool's answer looks right |

So the matrix proves the database keeps companies apart; the query check proves each query does its own filtering, so the two locks are both really there.


## Reflection

- **What I learned:** Hyperdrive was completely new to me in this step. Wherever my Worker is running, it only goes as far as the nearest Hyperdrive, and Hyperdrive keeps a few connections already open near Neon in Singapore (a pool). So a new connection doesn't need a TLS handshake and a login every time, and the answer comes back faster. The data itself stays only in Neon.
- **What was hard, and how I got past it:** Checking the connection string in the terminal. I tried 3 or 4 times, because the `-s` flag hides what you paste, so I couldn't see it. I got past it by printing the string's length (`echo ${#STEP06_URL}`): 155 meant it was right, and 310 meant I had pasted it twice.
- **What I will learn next on my own:** Multi-tenancy: how one MCP server can serve many companies, each in its own personalized way.
