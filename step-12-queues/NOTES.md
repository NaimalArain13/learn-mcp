# Step 12 notes: Background work with Queues

**Live server:** `https://learn-mcp-step-12.naimal-mcp.workers.dev/mcp` (deployed 2026-12-08)

## What this step adds

- **Two queues, one Worker.** `learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`. The same Worker that serves `/mcp` is the **producer** (binding `ORDER_IMPORTS`) and the **consumer** (the `queue()` handler at the end of `src/index.ts`, which calls `src/import-consumer.ts`). Settings in `wrangler.jsonc`: batches of up to 5 messages or 5 seconds, 3 retries with a growing delay (10 s, 20 s, 40 s), then the dead-letter queue, and at most 2 batches at once so Neon isn't flooded.
- **`bulk_import_orders`** (admins only, not idempotent): takes CSV text with the columns `order_number, ordered_on, customer, product, quantity` (and optional `unit_price`), in any order. Rows with the same `order_number` are one order. It checks the size (100,000 characters, 2,000 rows) and the header, records the import in Neon, packs the rows into messages of about 50 (each order whole in one message), sends them, and answers at once with an `import_id`. No column can name a company.
- **Every message carries the tenant envelope** (`orgId`, `userId`, `requestId`) from the verified token, never a role.
- **The consumer**, for each message: checks its shape (junk is dropped, never retried); re-reads the person's membership and role in D1 **now** (`resumeFromEnvelope`); if they were removed or are no longer an admin, the import is **stopped** with a reason and the rows are recorded as failed, with no order written. Otherwise it writes the orders through `forTenant` (so row-level security applies and a dedicated company's rows go to its own database), one transaction per message, and records every row's outcome.
- **Idempotent writes** (migration `013_order_imports.sql`): `import_rows` has one row per CSV row, keyed by `(org_id, import_id, row_number)`, written with `ON CONFLICT DO NOTHING`; `orders.import_id` + `source_order_number` are unique together. A redelivered message skips rows that already have an outcome, and an order already made is recorded, never inserted again.
- **Which errors retry:** bad data in a row (a wrong date, an unknown customer or product, quantity 0) is recorded as a failed row with a reason and the message is acknowledged, because retrying can't fix the file. A database or D1 that doesn't answer, or anything unexpected, retries the message. After 3 retries it goes to the dead-letter queue, whose consumer marks the rows still waiting as failed, so the import always finishes.
- **`get_import_status`** (read-only): rows imported, failed and waiting, orders created, finished or stopped, failures grouped by reason with example row numbers, and the first 10 failed rows. Only imports the caller started, in this company. Without an `import_id` it lists the caller's 5 latest.
- **Now 25 tools.** `bulk_import_orders` also takes one of the 20 changes a minute from step 11's rate limit.
- **Setup script:** `scripts/setup-step.ts` (from step 11) now also creates every queue that `wrangler.jsonc` names, if it doesn't exist yet, and has a `--share-shared[=NN]` option (with `--share-enterprise[=NN]`) for when no Hyperdrive config or Neon branch is free.

## Setup (in WSL, in `step-12-queues/`)

Do this after step 11 is set up.

**Shared databases (my choice, 2026-12-08).** Every step's server stays live until step 21 for grading, so no old Hyperdrive config is deleted, and after step 11 my free plan has 10 of 10 Hyperdrive configs and 10 of 10 Neon branches. So step 12 makes **no Neon branch and no Hyperdrive config**, and shares across different older steps:

- **Shared database** (`neondb`, every shared-tier company): **step 11's**, with step 11's `HYPERDRIVE` config.
- **Enterprise database** (`stockroom_enterprise`, the dedicated company): **step 09's**, with step 09's `TENANT_DB_ENTERPRISE` config. (Step 11 already shares step 10's, so step 12 uses a different one.)

Nothing about those steps changes: no password is touched, so their live servers keep working. Migration 013 is applied to both databases; it only adds the import tables and two empty columns on `orders`. Imports made in step 12 land in those databases. Step 12 still gets its own D1 (`learn-mcp-step-12-auth`), KV (`learn-mcp-step-12-config`) and queues. This breaks the "one Neon branch per step" rule.

1. `npm install`
2. `npm run setup:step -- --dry-run --share-shared=11 --share-enterprise=09`, then read the plan. It should say: no new branch, D1 and KV to create, the two queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` to create, step 12's migrations on step 11's `neondb` and step 09's `stockroom_enterprise`, password not changed, no new Hyperdrive.
3. `npm run setup:step -- --share-shared=11 --share-enterprise=09`, then type `y`. It fills the ids into `wrangler.jsonc` and writes `.dev.vars.production` from step 11's and step 09's files. If it stops, fix what it says and run it again: it skips what is already done.
4. **`.dev.vars`:** Claude made it (a copy of step 11's, the `step-08-dev` strings, with a new `BETTER_AUTH_SECRET`). Never paste connection strings in a chat.
5. `npm test`
6. `npx wrangler secret put BETTER_AUTH_SECRET` (any new long random value), then `npm run deploy`.
7. **Connect** in Claude and ChatGPT. Step 12 has its own D1 sign-in database, so you sign up again and get new company ids. Seed (and embed) each new company as in step 08 and re-create the enterprise `tenant` row for the new id.

The script's `--share-shared` mode was tried with stand-in `neonctl` and `wrangler` commands and a local Postgres (it migrated both shared databases and wrote the right ids), not against my real accounts, so read the dry run's plan first. Step 11 must be set up first: the script reads step 11's Hyperdrive id from its `wrangler.jsonc`.

Queues are on the Workers free plan (with a daily limit on operations, plenty for this step; see `docs/costs-and-cleanup.md`). `npm run dev` still points at `step-08-dev`, which may not have migration 013, so test imports on the deployed server.

## Where to see the queues

Cloudflare dashboard → **Storage & Databases** → **Queues** (menu names may move) → `learn-mcp-step-12-order-imports`: messages waiting, how many were delivered, retried and failed, and the consumer settings. The `-dlq` queue should stay at 0 messages unless the database was down. `npx wrangler tail learn-mcp-step-12` shows the consumer's logs ("Import batch refused", "Import batch failed; it will be retried").

## Tests

`npm test` builds the widgets, then runs **195 tests** inside the Workers runtime (offline test embedder, no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. The queues run locally in the same runtime, with real delivery to the `queue()` handler.

Last passed: all 195 on my Neon `step-08-dev` branch, 2026-12-08 (the full run passed 194; the larger-import test timed out waiting at 60 s because Neon is slower than a local database, so its wait was raised to 4 minutes and that file then passed 13/13). Also passed in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-06. I recreated `step-08-dev` from `step-11` on 2026-12-08 after deleting it by mistake; it only holds the test databases.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The thirteen migrations (013 adds the import tables), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 25 tools: `bulk_import_orders` writes, `get_import_status` is read-only). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table and every tool (now `imports` and `import_rows`: B can't read, change or insert A's; B's import naming A's customer fails; B asking for A's import finds nothing), and the query check (now the status and consumer look-ups). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 21 | A shared and a dedicated company, every tool both ways, resources and keys, drafts (step 11), plus **step 12**: a dedicated company's import is written only in its own database and the other company gets "no import" for its id; an import naming the other company's customer fails with the same words as a customer that doesn't exist. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09). |
| `test/widgets/views.test.tsx` | 11 | The three screens rendered with sample results (step 09). |
| `test/skills/skills.test.ts` | 13 | Skills over MCP (step 10). |
| `test/state/user-state.test.ts` | 13 | Drafts and the rate limit (step 11); every write tool, now with `bulk_import_orders`, is refused once the limit is used up, and no import is recorded. |
| `test/queues/imports.test.ts` | 13 | **Step 12.** The CSV parser (quotes, commas, CRLF, blank lines); header and size errors (a `company` column is refused); batches of at most 50 with every order whole. Through `/mcp` and the real queue: the tool answers at once, the consumer imports the good rows (file price or list price) and reports each bad one (bad date, unknown customer, unknown product, the other row of that order, quantity 0); a 120-row import in 3 batches finishes; a member and a bad header are refused before anything is recorded; a colleague, another company and a made-up id all get the same "no import" answer. The consumer directly: the same message twice makes no duplicate (and the order key alone stops one even if row outcomes were lost); **a person removed mid-import**: batch 1 written, batches 2 and 3 refused, and re-adding them doesn't restart it; a demoted admin's next batch is refused; a forged envelope (other company, or other person) writes nothing; the dead-letter consumer fails only the waiting rows so the import finishes; the `queue()` handler acks good and junk messages and retries one the database can't take, with a delay. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| The consumer no longer looks for an order already made from this import's order number | 1 test: a replayed message whose row outcomes were lost recorded its rows as failed (the unique index still refused the duplicate orders, the last line of defence) |
| The consumer checks only membership, not the admin role | 1 test: the demoted admin's batch was written |

## Queue or Workflow?

A Queue fits this import: thousands of rows that split into many independent pieces, any of which can be retried on its own, in any order. A Workflow (step 13) fits one job with ordered steps, waits and a status, for example "import, then wait for a manager's approval, then send the invoices".

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context, which is why there is a 100,000-character limit. Once clients support MCP's File Uploads extension, `bulk_import_orders` would instead return an upload target: a pre-signed URL for Cloudflare R2 under a key like `org:<orgId>:imports:<importId>.csv`. The client sends the file there directly, and the tool (or an R2 event) reads it from R2, splits it and queues the batches exactly as now. The size limit could then grow to what the queue and the database can take, and the file would never enter the model's context.

## Prompts to try (Claude and ChatGPT, one company each, as an admin)

Copy each box as it is and paste it into a new chat with the step 12 connector on. Both companies were seeded from the same demo data, so the customer Karachi Foods (`orders@karachifoods.pk`) exists in each. Run them in order: the status prompts need the import from prompt 1.

**1. Start an import** (6 rows, 5 orders; the last 3 rows are bad on purpose)

```text
Import these past orders into my company with bulk_import_orders. Here is the CSV:

order_number,ordered_on,customer,product,quantity,unit_price
OLD-1,2026-09-01,orders@karachifoods.pk,Cooking Oil 5L,3,
OLD-1,2026-09-01,orders@karachifoods.pk,Basmati Rice 5kg,2,1450.00
OLD-2,2026-09-03,Karachi Foods,Black Tea 900g,4,
OLD-3,2026-09-31,orders@karachifoods.pk,Cooking Oil 5L,1,
OLD-4,2026-09-05,nobody@example.com,Cooking Oil 5L,1,
OLD-5,2026-09-06,orders@karachifoods.pk,Gold Bars,1,
```

Expected: an answer at once with an import id, 6 rows, 5 orders, 1 batch.

**2. Check the status** (wait about 10 seconds first)

```text
Is my order import finished? Use get_import_status and tell me how many rows were imported and how many failed.
```

Expected: finished, 3 rows imported into 2 orders (OLD-1 and OLD-2), 3 failed.

**3. Failed rows and how to fix them**

```text
Which rows of my import failed, and what exactly should I change in the CSV to fix each one?
```

Expected: row 5 (OLD-3) bad date 2026-09-31, row 6 (OLD-4) unknown customer, row 7 (OLD-5) unknown product, each with its reason.

**4. The orders really exist**

```text
List my orders from 2026-09-01 to 2026-09-03.
```

Expected: the orders from OLD-1 and OLD-2 (Karachi Foods).

**5. My imports**

```text
Show me all my recent order imports and their status.
```

Expected: `get_import_status` without an id lists the latest imports you started.

**6. A bad header is refused before anything is queued**

```text
Import this CSV with bulk_import_orders:

date,who,item
2026-09-01,Karachi Foods,Cooking Oil 5L
```

Expected: an error that names the missing columns (order_number, ordered_on, customer, product, quantity); no import id.

**7. Someone else's import id** (paste a made-up id)

```text
What is the status of import 11111111-2222-4333-8444-555555555555?
```

Expected: "No import ... that you started", the same answer you would get for another person's or another company's import.

## Client support

| Client | What I saw |
| --- | --- |
| Claude | Works (Ali Raza's company, shared). The import of the sample CSV finished: 3 of 6 rows into 2 orders (OLD-1, OLD-2), and the 3 bad rows failed with their reasons (31 September, unknown customer `nobody@example.com`, unknown product Gold Bars). Claude didn't re-import, because that would duplicate OLD-1 and OLD-2. "Show me my imports." listed the one import, finished. |
| ChatGPT | Works (Rehman Ali's company, dedicated database). `bulk_import_orders` answered at once: import id, 5 orders, 6 rows queued, 0 imported so far, and ChatGPT itself spotted the 3 rows likely to fail. "Show me my imports." showed it finished: 3 imported, 3 failed, 2 orders created. The list view has no failure reasons (on purpose, to keep it small); asking for that one import id gives them. |

**Screenshots (2026-12-08):**

- `claude.png`: the import in Claude, finished, with the 3 failed rows and their reasons.
- `claude-imports.png`: "Show me my imports." in Claude.
- `chatgpt.png`: the import in ChatGPT, queued at once with an import id.
- `chatgpt-imports.png`: "Show me my imports." in ChatGPT, finished with 3 imported, 3 failed, 2 orders.
