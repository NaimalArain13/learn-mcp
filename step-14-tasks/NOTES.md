# Step 14 notes: Long-running work with Tasks

**Live server:** `https://learn-mcp-step-14.naimal-mcp.workers.dev/mcp` (deployed 2026-12-09)

## What this step adds

- **The Tasks extension (`io.modelcontextprotocol/tasks`), on the step 13 Workflow.** A new tool, `generate_sales_report`, builds a sales report over a period of whole months (up to 24) with the same `SalesReportWorkflow`. A client that declares Tasks gets a **task handle** at once instead of a result, and follows it with `tasks/get`. The work itself still runs in the Workflow: Tasks is the standard MCP face, the Workflow is the engine.
- **Task handle = report id = Workflow instance id.** The row in `sales_reports` (Neon) says whose task it is and where it is, and the Workflow's own status says whether the run died. Nothing is kept in the Worker's memory, so any copy of the stateless Worker can answer any `tasks/get`.
- **The lifecycle:**

  | Task status | When | What the client gets |
  | --- | --- | --- |
  | `working` | the run is reading orders | `statusMessage` with **real** progress: "reading orders, page 3: 500 of 1,180 orders read (42%)". The period's orders are counted when the run starts. |
  | `input_required` | a period **longer than 12 months** | `inputRequests.confirm_report_size`: an elicitation form that states the size ("18 months (2025-07 to 2026-12), 1,180 orders ... Build it?"). The Workflow waits (`step.waitForEvent`, type `report-confirmation`, 1 day). |
  | `completed` | the report is saved | `result`: exactly what the tool would have returned (text + `structuredContent.report`) |
  | `failed` | the Workflow errored after its retries, or was stopped | a plain reason; only messages written for users (`ReportError`) are shown, never a database error's text |
  | `cancelled` | `tasks/cancel`, a "no", no answer in a day, or the person lost the right | the reason in `statusMessage` |

- **`tasks/update`** carries the person's answer. The server sends it to the Workflow with the user id from **their** token. The Workflow's step "check the answer" then checks, right then: the answer came from the person who asked, they are **still a member of the company** (D1, read now), and they said yes. Otherwise the task is cancelled with a clear reason and no order is read.
- **`tasks/cancel`** first marks the row cancelled, then **terminates the Workflow run**. Every later write of the run is guarded by `state = 'building'`, so even a step that was already running can't bring the report back.
- **Ownership:** `tasks/get`, `tasks/update` and `tasks/cancel` find the row inside the caller's company transaction (row-level security) and require the caller to be the person who started it. Another company's task, a colleague's (even an admin's), a step 13 year-end report and a made-up id all get the same `-32602 Task not found`, and the foreign Workflow instance is never looked up.
- **The fallback (clients without Tasks, ChatGPT for now):** `generate_sales_report` returns a normal result with a `report_id`; `get_report_status` (step 13's tool) follows it to `ready`. A period over 12 months takes two calls: the first states the size and starts nothing, the second sends `confirm_large: true` after the person agrees. The task methods answer such a client with `-32021` (missing capability), as the spec says. `start_sales_report`, `get_report_status` and `approve_report` work as in step 13.
- **TaskStatus widget** (`widgets/task-status/`, `ui://stockroom/task-status.html`), linked to `generate_sales_report`: a progress bar of orders read out of the period's total and the current step, then the totals, revenue by month and the top products and customers. In a client without Tasks it asks `get_report_status` every 2 seconds through the host (with the user's own token) until the report is done.
- **A task report is private:** it belongs to the person who asked, isn't approved or published, and doesn't show in an admin's `get_report_status` list.
- **Migration `015_report_tasks.sql`** (only adds): `kind` (`year_end` or `task`), `period_start`/`period_end`, `orders_total`, and three new states (`waiting_for_confirmation`, `ready`, `cancelled`).
- **MCP SDK v2 has no Tasks runtime** (it says so in its types), so `src/report-tasks.ts` registers `tasks/get`, `tasks/update` and `tasks/cancel` by hand on each request's server, with a Zod schema for each, and declares the extension in the server's capabilities. Now **29 tools**.

## Setup (in WSL, in `step-14-tasks/`)

Do this after step 13 is set up and deployed.

**Shared resources (my choices, 2026-12-08).** Every step's server stays live until step 21, and the free plan is full: D1 10/10, Hyperdrive 10/10, Neon branches 10/10. So step 14 makes **no D1, no Neon branch and no Hyperdrive config**:

- **D1 sign-in database: step 13's** (`learn-mcp-step-13-auth`). Same accounts and same company ids as step 13. Step 14 adds no D1 migration. Tokens stay separate (each is issued for its own step's `/mcp`). Better Auth encrypts its signing keys in D1 with `BETTER_AUTH_SECRET`, so **step 14's secret must be the same as step 13's**.
- **Shared database** (`neondb`): **step 09's**, with step 09's `HYPERDRIVE` config.
- **Enterprise database** (`stockroom_enterprise`): **step 07's**, with step 07's `TENANT_DB_ENTERPRISE` config.

Why not step 13's Neon databases: step 13's code reads `sales_reports`, and step 14 adds states that step 13's `get_report_status` doesn't know. Steps 07 and 09 never read that table. Step 14's migrations are applied there: step 09's `neondb` gets 012 to 015 and step 07's `stockroom_enterprise` gets 008 to 015. They only add tables and columns, so steps 07 and 09 keep working. Step 14 still gets its own KV (`learn-mcp-step-14-config`), queues and Workflow (`learn-mcp-step-14-sales-report`).

1. `npm install`
2. `npm run setup:step -- --dry-run --share-d1=13 --share-shared=09 --share-enterprise=07`, then read the plan. It should say: no new branch, D1 is step 13's (no new database), KV and the two queues `learn-mcp-step-14-order-imports` and `-dlq` to create, step 14's migrations on step 09's `neondb` and step 07's `stockroom_enterprise`, password not changed, no new Hyperdrive, Workflow made by deploy.
3. The same command without `--dry-run`, then type `y`.
4. **`.dev.vars`:** a copy of step 13's (the `step-08-dev` strings). Never paste connection strings in a chat.
5. `npm test`
6. `npx wrangler secret put BETTER_AUTH_SECRET` with **the same value as step 13's**, then `npm run deploy`.
7. **Connect** in Claude and ChatGPT and **sign in** with the step 13 accounts (no new sign-up, the company ids are step 13's). The dedicated company's `tenant` row is already in the shared D1. Seed (and embed) both companies into step 14's databases, as in step 08: the shared company goes to step 09's `neondb`, the dedicated one to step 07's `stockroom_enterprise`.

## Client support

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and the step README: Anthropic made Tasks generally available in Claude and Claude Code on 24 November 2026 (Pro, Max and Ultra; still rolling out to Team and Enterprise). ChatGPT: check the matrix; until it supports Tasks, it uses the fallback (report id + `get_report_status`).

| Client | What I saw |
| --- | --- |
| Claude | Tested 2026-12-09 as Ali Raza (shared company, step 09's database). Claude did **not** declare Tasks for this connector, so the fallback ran (Claude's "Progress" panel is its own to-do list, not an MCP task). "Make me a sales report from July 2025 to December 2026.": nothing started, the TaskStatus widget said 18 months, 600 orders, and Claude asked me to confirm (Yes, build it / shorter period). After yes: generate_sales_report with confirm_large, report ready: 600 orders, 12,562 units, Rs 16,954,535, best month June 2026 (Rs 1,713,360), top products Cooking Oil 5L, Olive Oil 1L, Basmati Rice 5kg. (My first January to June run showed 0 orders because the company wasn't seeded yet.) |
| ChatGPT | Tested 2026-12-09 as Rehman Ali (dedicated company, step 07's enterprise database). ChatGPT has no Tasks, so the fallback ran. At first ChatGPT didn't list generate_sales_report (it used get_sales_summary); after refreshing the connector it did. "Use generate_sales_report for January to June 2026.": report ready in the widget: 308 orders, 6,614 units, Rs 8,342,290, top product Cooking Oil 5L, top customer Clifton Corner Shop. "Is it ready?": get_report_status, ready, not published. Both companies were seeded from the same demo data, so their January to June totals match; each came from its own database. |

**Screenshots:** `claude-confirm.png` (Claude: the 18-month report not started, 600 orders, Claude asks to confirm), `claude.png` (after yes: the finished report in the TaskStatus widget). `chatgpt.png` (ChatGPT: the January to June report from generate_sales_report), `chatgpt-status.png` ("Is it ready?" answered from get_report_status).

## Prompts to try

| Prompt | Expected |
| --- | --- |
| "Make me a sales report for January to June 2026." | Claude (Tasks): a task, progress, then the report in the TaskStatus widget. ChatGPT: a report_id, then `get_report_status` until ready |
| "Make me a sales report from July 2025 to December 2026." | Claude: the task asks you to confirm 18 months and the order count; yes builds it, no cancels it. ChatGPT: the size first, nothing started, then `confirm_large: true` after you agree |
| Cancel it while it is waiting or running (Claude's task controls) | the task shows cancelled; the Workflow run shows terminated in the dashboard |
| "Make a report for 2023-01 to 2026-01." | refused: more than 24 months |

## Tests

`npm test` builds the widgets, then runs **230 tests** inside the Workers runtime (offline test embedder, no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. The Workflow runs locally in the same runtime (`introspectWorkflowInstance` to time out a wait or watch a run end).

Last passed: all 230 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-08. On my Neon `step-08-dev` branch (2026-12-09): 204 of 205 passed in the files that ran. One policies test failed with an empty tool result (most likely a dropped connection; that test is unchanged since step 12, where it passed on Neon), and two files didn't start ("Timeout starting cloudflare-pool runner" in a 41-minute run). Those three files are still to be re-run on Neon.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The fifteen migrations (015 adds the task columns and states), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 29 tools: `generate_sales_report` writes). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table and every tool (now `generate_sales_report`), and the query check (now the period's order count and a page read over months). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 24 | A shared and a dedicated company, every tool both ways, resources (now four widget pages) and keys, drafts, imports, year-end reports, plus **step 14**: each company's task is built from its own orders and saved only in its own tier's database, and the other company gets `Task not found` from `tasks/get`, `tasks/update` and `tasks/cancel`. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09), now four linked tools (`generate_sales_report` shows the TaskStatus page). |
| `test/widgets/views.test.tsx` | 13 | The screens rendered with sample results, now with **TaskStatus**: real progress (42% = 500 of 1,180), the finished report, a cancelled reason, a size to confirm, hostile text never run as HTML. |
| `test/skills/skills.test.ts` | 13 | Skills over MCP (step 10); the server now declares Tasks next to Skills and MCP Apps. |
| `test/state/user-state.test.ts` | 13 | Drafts and the rate limit (step 11); `generate_sales_report` is refused too once the limit is used up. |
| `test/queues/imports.test.ts` | 13 | Bulk imports through the queue (step 12). |
| `test/workflows/reports.test.ts` | 12 | Year-end reports as a Workflow (step 13), unchanged. |
| `test/tasks/report-tasks.test.ts` | 18 | **Step 14.** Periods of months across a year end; each row state as a task (working with real progress, input_required with the form, completed with the result, failed with only user-safe words, cancelled); a late save never undoes a cancel. Through `/mcp` as a Tasks client: the extension is declared; a task handle at once that `tasks/get` finds straight away, real progress, completed with exactly the period's orders and revenue; 18 months asks first with the size, a stray answer key is ignored, yes builds 18 months; "no" and a declined form cancel it; bad periods refused before anything is recorded. **Fallback:** a report id and `get_report_status` to ready; a long period in two calls; `-32021` from every task method for a client without Tasks. **Cancel:** terminates the Workflow run, a late answer changes nothing, cancelling a finished task leaves it completed. **Ownership:** another company, an admin colleague, a year-end report id and made-up ids all get `Task not found` from all three methods, and the task is untouched. **Authority at run time:** the person is removed while the task waits in `input_required`, and the task is cancelled with a clear reason instead of continuing; an answer naming someone else cancels it; no answer in a day cancels it. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| "check the answer" no longer re-checks that the person is still a member | 1 test: the removed member's task went on instead of being cancelled |
| The task methods no longer check that the caller started the task | 1 test: an admin colleague could read and touch someone else's task |
| `tasks/cancel` no longer terminates the Workflow run | 1 test: the run was still going after the cancel |

## Practice questions

(Not answered yet.)
