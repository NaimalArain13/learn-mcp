# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live server:** `https://learn-mcp-step-13.naimal-mcp.workers.dev/mcp` (deployed 2026-12-08)

## What this step adds

- **One Workflow, inside the same Worker.** `learn-mcp-step-13-sales-report` (binding `SALES_REPORTS`, class `SalesReportWorkflow` in `src/report-workflow.ts`). `wrangler deploy` creates it; nothing to make by hand. The name carries the step number because Workflow names are account-wide, so step 14 must rename it.
- **The report run, step by step** (each `step.do` result is saved by Cloudflare, so a crash or redeploy resumes the run instead of restarting it):
  1. `check who started it`: re-reads the starter's membership in D1 now. If they left the company, the run is refused and nothing is read.
  2. `read orders page 1`, `page 2`, ...: 250 orders per page, by `order_id` (keyset paging). The totals are added up **in Postgres**, so a step saves only one line per month, product and customer, never raw orders (a step result can be at most 1 MiB, and on the free plan a step gets 10 ms of CPU). Each page step also writes the progress line ("reading orders, page 3").
  3. `compute totals`: adds the pages up. Pure arithmetic, no database.
  4. `save report`: stores the totals in `sales_reports.report`, state `waiting_for_approval`.
  5. `wait for approval`: `step.waitForEvent` (type `report-approval`, timeout 7 days). The run is paused: no CPU, no connection, nothing in memory, and it survives redeploys.
  6. `publish`: right before the write, in the same step, re-reads **both** people: the approver must still be an admin, the starter still a member. If either right is gone, the report is **refused** with a reason, not published.
  7. `record expiry`: only if nobody approved within 7 days.
- **Why each step is safe to repeat (idempotent).** Reading is naturally repeatable. Every write sets fixed values and only applies in the state it expects (`WHERE state = 'building'`, `'waiting_for_approval'`), so a second run of a step changes nothing, and a published report can't be refused or expired afterwards. `compute totals` gives the same report for the same pages (ties sorted by name). Code between steps only reads params and saved results, so a replay takes the same path.
- **Migration `014_sales_reports.sql`:** one row per report, keyed `(org_id, report_id)`; `report_id` is also the Workflow instance id. Row-level security forced like every business table; the connector may read, insert and update, never delete.
- **Tenant envelope:** every run's params are `{ envelope: { orgId, userId, requestId }, report_id, year }` from the verified token, never a role. Every query runs through `forTenant`, so a dedicated company's report is read from and saved in its own database.
- **Three tools (now 28):**
  - `start_sales_report` (any member, takes one of the 20 changes a minute): records the report, starts the run, answers at once with `report_id`. If you already have a run going for that year, it returns that one (so it is marked idempotent). A future year is refused.
  - `get_report_status` (read-only): state, current step, pages and orders read, the totals when ready, and for a run that ended badly: the step, a plain reason and what to do next. A run that failed inside Cloudflare is read from the Workflow's own status; only messages written for users are shown, never a database error's text. Without an id it lists the 5 latest you can see.
  - `approve_report` (admins only, rate-limited): checks the report is `waiting_for_approval`, then sends the approval event with the approver's id from **their** token.
- **Who sees what:** your own reports, every published one, and for an admin all of the company's (admins approve them). Another company's report id, a colleague's unpublished report and an id that doesn't exist all get the same words. Ownership is checked on the Neon row first, so another company's Workflow instance is never even looked up.
- **Setup script:** `scripts/setup-step.ts` (from step 12) now lists the Workflow in its plan as "created by deploy".

## Setup (in WSL, in `step-13-cloudflare-workflows/`)

Do this after step 12 is set up.

**Shared databases (my choice, 2026-12-08).** Every step's server stays live until step 21 for grading, and my free plan has 10 of 10 Hyperdrive configs and 10 of 10 Neon branches. So step 13 makes **no Neon branch and no Hyperdrive config**, and shares across older steps that step 12 doesn't use:

- **Shared database** (`neondb`, every shared-tier company): **step 10's**, with step 10's `HYPERDRIVE` config.
- **Enterprise database** (`stockroom_enterprise`, the dedicated company): **step 08's**, with step 08's `TENANT_DB_ENTERPRISE` config.

(Step 11 shares step 10's enterprise database; step 12 shares step 11's shared and step 09's enterprise.) Nothing about steps 08 and 10 changes: no password is touched, so their live servers keep working. Step 13's migrations are applied to both databases: step 10's `neondb` gets 012 to 014 and step 08's `stockroom_enterprise` gets 011 to 014. They only add tables and empty columns. Reports made in step 13 land in those databases. Step 13 still gets its own D1 (`learn-mcp-step-13-auth`), KV (`learn-mcp-step-13-config`), queues and Workflow. This breaks the "one Neon branch per step" rule.

**D1 count:** this makes my 10th D1 database (of 10 on the free plan), so step 14 will need a decision before its setup.

1. `npm install`
2. `npm run setup:step -- --dry-run --share-shared=10 --share-enterprise=08`, then read the plan. It should say: no new branch, D1 and KV to create, the two queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` to create, step 13's migrations on step 10's `neondb` and step 08's `stockroom_enterprise`, password not changed, no new Hyperdrive, and the Workflow `learn-mcp-step-13-sales-report` made by deploy.
3. `npm run setup:step -- --share-shared=10 --share-enterprise=08`, then type `y`. It fills the ids into `wrangler.jsonc` and writes `.dev.vars.production` from step 10's and step 08's files. If it stops, fix what it says and run it again: it skips what is already done.
4. **`.dev.vars`:** Claude made it (a copy of step 12's, the `step-08-dev` strings, with a new `BETTER_AUTH_SECRET`). Never paste connection strings in a chat.
5. `npm test`
6. `npx wrangler secret put BETTER_AUTH_SECRET` (any new long random value), then `npm run deploy`.
7. **Connect** in Claude and ChatGPT. Step 13 has its own D1 sign-in database, so you sign up again and get new company ids. Seed (and embed) each new company as in step 08 and re-create the enterprise `tenant` row for the new id.

Workflows are on the Workers free plan: 100,000 runs a day (shared with Workers requests), 100 runs at once per account, 1,024 steps per run, 10 ms of CPU per step (waiting on the database doesn't count), and finished runs are kept for 3 days. A report of 600 orders is about 8 steps. See the [limits](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/).

## Where to watch the runs

Cloudflare dashboard → **Compute (Workers)** → **Workflows** (menu names may move) → `learn-mcp-step-13-sales-report`: every run by its id (the same as `report_id`), its status (running, waiting, complete, errored), and each step with its attempts, output and timing. From the terminal: `npx wrangler workflows instances list learn-mcp-step-13-sales-report` and `npx wrangler workflows instances describe learn-mcp-step-13-sales-report <report_id>`.

**Seeing a retry for real:** the tests do it (below). On the live server, one way is to start a report while the Neon branch is suspended (it wakes on the first query, and a slow wake shows as a failed attempt and a retry in the step's list).

## Tests

`npm test` builds the widgets, then runs **209 tests** inside the Workers runtime (offline test embedder, no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. The Workflow runs locally in the same runtime; the tests use Cloudflare's Workflow test APIs (`introspectWorkflow`, `introspectWorkflowInstance`) to make a step fail, time out the approval wait, or deliver an event.

Last passed: all 209 on my Neon `step-08-dev` branch, 2026-12-08 (the full run passed 203; 6 tests in four files failed because Neon didn't answer or a call was cut off mid-run. Those four files, 70 tests, then passed on a rerun). Also passed in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-08.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The fourteen migrations (014 adds `sales_reports`), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 28 tools: `start_sales_report` and `approve_report` write, `get_report_status` is read-only). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table and every tool (now `sales_reports`: B can't read, change or insert A's; B's own published report shows B's marker; A's report id finds nothing to read or approve), and the query check (now the report look-ups and the Workflow's page read). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 23 | A shared and a dedicated company, every tool both ways, resources and keys, drafts (step 11), imports (step 12), plus **step 13**: the dedicated company's report is built from its own orders and saved only in its own database, and the other company gets "no report" words to read or approve it; the shared company's report counts only its own orders. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09). |
| `test/widgets/views.test.tsx` | 11 | The three screens rendered with sample results (step 09). |
| `test/skills/skills.test.ts` | 13 | Skills over MCP (step 10). |
| `test/state/user-state.test.ts` | 13 | Drafts and the rate limit (step 11); every write tool, now with `start_sales_report` and `approve_report`, is refused once the limit is used up, and no report is recorded. |
| `test/queues/imports.test.ts` | 13 | Bulk imports through the queue (step 12). |
| `test/workflows/reports.test.ts` | 12 | **Step 13.** The totals: exact in paisa, all twelve months, best first, the same for the same pages. Every write run twice changes nothing, and a late refusal or expiry never undoes a published report. A page read returns totals only and paging covers the whole year. Through `/mcp` and the real Workflow: starts at once, builds in pages (pages and orders read match the database), waits for approval with the right totals, a second start returns the same run, a member can't approve, the admin's approval publishes it, a new start makes a new run; a colleague can't see an unpublished report (same words as none) but can once it is published; a future year is refused. **Retries:** a page step that fails twice is retried and the run finishes with the right totals; a step that keeps failing ends the run, and the status names the step, a plain reason with no internals, and "start a new report"; a failed run doesn't block a new one. **Authority at run time:** the approver is demoted after approving and before the publish step runs, and the report is refused, not published; a starter who left the company is refused at the first step; nobody approving in time ends it as expired; a forged run naming another company's report can't touch it. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| The publish step no longer checks that the approver is still an admin | 1 test: the demoted approver's report was published |
| `get_report_status` no longer filters by who may see a report | 1 test: a colleague could read an unpublished report |

## Workflow, Queue or Durable Object?

The report is one job with ordered steps, a wait for a person and a status to check: a Workflow. Step 12's import is many independent pieces that can run in any order: a Queue. Step 11's draft is small per-person state that must always be consistent: a Durable Object.

## Prompts to try (Claude and ChatGPT, one company each, as an admin)

| Prompt | Expected |
| --- | --- |
| "Build the 2026 year-end sales report." | `start_sales_report` answers at once with a report id |
| "Is it ready?" (again until it is) | `get_report_status`: building with the page it is on, then waiting_for_approval with the totals, best month, top products and customers |
| "Looks good, publish it." | `approve_report`, then `get_report_status`: published |
| "Build the 2026 report again." (while one waits) | the same report id, already running |
| "Build the 2030 report." | refused: that year hasn't happened yet |
| As a member: "Publish report <id>." | 403: only an admin can approve a sales report |

## Client support

| Client | What I saw |
| --- | --- |
| Claude | Tested 2026-12-08 as Ali Raza (shared company, admin). "Build the 2026 year-end sales report": Claude started it, checked until it was ready and showed 548 orders, 11,423 units, Rs 15,490,585, best month June, top products and customers, then asked before publishing. "Is it ready?": waiting for approval. "Looks good, publish it.": approve_report, then published. "Build the 2026 report again." after publishing: a new run (the first was finished, so it wasn't "already running") with the same totals, left unpublished. "Build the 2030 report.": refused, the year hasn't happened yet. |
| ChatGPT | Not tested for this step (my choice: Claude only). |

**Screenshots:** `claude.png` (report built, totals, asks before publishing), `claude-report-published.png` (status, then published), `claude-report-again-and-2030.png` (a second 2026 run and the 2030 refusal).
