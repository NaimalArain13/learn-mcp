Live MCP URL: https://learn-mcp-step-19.naimal-mcp.workers.dev/mcp (not deployed yet)

# Step 19 notes: an intent-driven sales dashboard

The manager asks in plain words ("how did we do last quarter?") and the model builds the screen: it calls `show_sales_dashboard` with a period and one to four **approved panels**, the server fills each panel from the store that owns the data, and the `sales-dashboard` widget draws them with a small widget library. Hosts without screens get the same numbers as text.

## What was built

| Part | Where | What it does |
| --- | --- | --- |
| Dashboard tool | `src/dashboard.ts`, `show_sales_dashboard` in `src/index.ts` | Takes `panels` (an enum of 10 approved names, 1 to 4, no repeats), a named `period` (or `from`/`to`). No company or user in the input. Read-only. |
| Panels and their data | `src/dashboard.ts` | `kpis` (revenue, orders, average order, each with the period before), `trend`, `forecast` (last 6 months + 3 projected from a straight-line trend), `top_products`, `top_customers`, `by_category`, `recent_orders` from **Neon**; `my_draft` from the user's **Durable Object**; `imports` and `reports` from **Neon** (the queue's and the Workflow's records). Totals are worked out on the server, so the chat only gets what the screen draws. |
| Widget library | `widgets/library/` | `KpiCards`, `BarChart` (projected bars dashed and hollow), `DataTable` (cells always rendered as text), `StatusList`, and `Panel`, which picks the component the server named. Together with the order form (step 09) and the report screen (step 14), that is the KPI card, chart, table, form and report set. |
| Dashboard widget | `widgets/sales-dashboard/` | Draws the panels; period buttons call `show_sales_dashboard` again with the same panels and tell the model with `updateModelContext` what is on screen now. |
| Intent map | `skills/monthly-sales-review/` (v1.1.0) | The review now starts with one dashboard call; `references/choosing-screens.md` maps ten intents to tools, panels and screens. |
| Eval set | `evals/dashboard-intents.json` | 20 realistic prompts with the expected tool, period and widget (expected panels in each note). `npm run evals -- --set=dashboard-intents` runs it, but it costs API credit, so CI never runs it. |
| Preview | `npm run preview:widgets`, then `?widget=sales-dashboard` | The dashboard with sample data, including a hostile customer name. |

### Ten example intents

| # | The user asks | Tool and panels | Widget |
| --- | --- | --- | --- |
| 1 | How did we do last quarter? | `show_sales_dashboard` kpis, trend, top_products, `last_quarter` | sales-dashboard |
| 2 | Show me last quarter's sales forecast | kpis, forecast, `last_quarter` | sales-dashboard |
| 3 | Month-end overview for November | kpis, top_customers, top_products, `last_month` | sales-dashboard |
| 4 | Where are sales heading? | forecast | sales-dashboard |
| 5 | Which categories sell best? | by_category | sales-dashboard |
| 6 | What's waiting on me? | my_draft, imports, reports | sales-dashboard |
| 7 | Pending imports and my draft | imports, my_draft | sales-dashboard |
| 8 | Chart revenue by product | `get_sales_summary` by product | sales-chart |
| 9 | The orders behind a number | `list_orders` with filters | orders-table |
| 10 | I need to put in an order | `open_order_form` | order-form |

## Moving to the Cloudflare CLI (`cf`)

The bootcamp moved from Wrangler to the Cloudflare CLI (`cf` 1.x) on 2026-12-08. This step is the first one on it (Naimal decided 2026-12-13 to leave steps 1 to 18 on Wrangler; steps 20 and 21 copy this one).

- `cf migrate` was run on a clean copy, then every follow-up was resolved by hand: `wrangler.jsonc` is now `cloudflare.config.ts`; the build is Vite with Cloudflare's Vite plugin (`vite.config.ts`, which also holds the `zod/v4` alias); the `*.md` "Text" rule became `?raw` imports in `src/skills.ts`; Durable Object `migrations` became `exports.durableObject({ storage: "sqlite" })`; the Workflow is declared with `exports.workflow()` and bound with `bindings.workflow()`.
- Scripts: `npm run dev` = `cf dev`, `npm run build` = `cf build`, `npm run deploy` = `cf deploy`, `npm run typecheck` = `cf workers types && tsc ...` (types in `.cloudflare/types`, git-ignored), D1 migrations with `cf d1 migrations apply <id> --dir migrations` (remote unless `--local`).
- Tests read `cloudflare.config.ts` through `config: true` (`@cloudflare/vitest-plugin` 1.11.3).
- `cf workers types` types a Durable Object binding named by Worker name as a plain namespace, so `src/durable-objects.ts` gives the two namespaces their classes back for TypeScript (nothing changes at run time).
- `wrangler` and `scripts/setup-step.ts` (which drove Wrangler) are gone. The few resources this step needs are made with `cf` (Setup below).
- Step 18's staging environment is not carried over: one Worker, `learn-mcp-step-19`.

## Shared resources (free plan)

| Resource | Step 19 uses | Why |
| --- | --- | --- |
| D1 sign-in database | step 13's `learn-mcp-step-13-auth` | All 10 D1 databases used. Same accounts and companies as steps 13 to 18. BETTER_AUTH_SECRET must be the one in step 18's `.dev.vars.production`. |
| Hyperdrive (shared DB) | step 08's neondb (`2508c198...`) | No free config. Same as steps 17 and 18 production. |
| Hyperdrive (dedicated DB) | step 10's stockroom_enterprise (`da32cb19...`) | Same. Step 19 adds no Neon migration, so nothing changes for those steps. |
| KV, 4 queues, Workflow, rate-limit counters (1901, 1902), Durable Objects | its own | Made below, or by `cf deploy`. |

## Setup (Claude runs the `cf` commands, you approve; you type only the secrets)

1. In GitHub Desktop: commit the upstream merge first.
2. In WSL, in `step-19-generative-ui-dashboard`: `npm install`, then `npx cf auth login` (approve in the browser) and `npx cf auth whoami`.
3. `npx cf kv namespaces create --title learn-mcp-step-19-config`, and put its id in `cloudflare.config.ts` (`REPLACE_WITH_STEP_19_KV_ID`).
4. `npx cf queues create --queue-name <name>`, once each for `learn-mcp-step-19-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`.
5. `.dev.vars` and `.dev.vars.production`: copy step 18's (no change needed besides `BETTER_AUTH_URL=http://localhost:5173` for local dev).
6. `npm run deploy`, then in your own terminal: `npx cf workers secrets update BETTER_AUTH_SECRET` (the value in step 18's `.dev.vars.production`) and `npx cf workers secrets update REQUEST_STATE_SECRET`.
7. Connect `https://learn-mcp-step-19.naimal-mcp.workers.dev/mcp` in ChatGPT and try two intents (for example 1 and 6 above) for `chatgpt.png`.

## Testing in clients

| Client | Intent | Panels the model chose | Right widget? | Screenshot |
| --- | --- | --- | --- | --- |
| ChatGPT | | | | `chatgpt.png` |
| ChatGPT | | | | |
| Claude | not tested (quota) | | | |

## Tests

`npm test` builds the widgets, then runs **334 tests** in 27 files inside the Workers runtime. Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. `npm run check:architecture` is separate (CI runs both).

Last passed: all 334 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-12: one full run (324 counted, 5 failing in lists that didn't know the new tool yet, and the eval-set file not loading), then, after those fixes, the 8 affected files again (111 tests, all pass). Not yet in GitHub Actions or on Neon.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 13 | The migrations, the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (30 tools). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the data matrix with every table and every tool (now with `show_sales_dashboard`), and the query check. |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 26 | A shared and a dedicated company, every tool both ways (the dashboard too), guessed ids, the five widget pages, drafts, imports, reports, tasks and events. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets: five tools linked to five pages (step 09, 19). |
| `test/widgets/views.test.tsx` | 18 | The screens rendered with sample results, hostile names escaped; **step 19**: every dashboard panel drawn with its component, a page-code name shown as text, projected bars marked, loading and error, the KPI change. |
| `test/skills/skills.test.ts` | 13 | Skills over MCP; the review's screen guide names only real tools (step 10). |
| `test/state/user-state.test.ts` | 13 | Drafts and the write limit (step 11). |
| `test/queues/imports.test.ts` | 13 | Bulk imports through the queue (step 12). |
| `test/workflows/reports.test.ts` | 12 | Year-end reports as a Workflow (step 13). |
| `test/tasks/report-tasks.test.ts` | 18 | Reports as MCP tasks (step 14). |
| `test/events/events.test.ts` | 24 | Events: outbox, poll, webhooks (step 15). |
| `test/security/tokens.test.ts` | 13 | Step 16: token audience, expiry, issuer, tampering, scopes. |
| `test/security/confirmations.test.ts` | 9 | Step 16: sealed confirmations, replays, expiry, the two-call fallback. |
| `test/security/injection.test.ts` | 6 | Step 16: prompt injection through CSV cells and names. |
| `test/security/validation.test.ts` | 2 | Step 16: every input has limits; oversized input refused. |
| `test/security/audit-limits-secrets.test.ts` | 8 | Step 16: audit outcomes, rate limits, no secrets in source or logs. |
| `test/security/authority.test.ts` | 2 | Step 16: removal and demotion mid-run. |
| `test/observability/observability.test.ts` | 11 | Step 17: one `tool_call` log line per call, no personal data, custom spans. |
| `test/evals/eval-set.test.ts` | 10 | Step 17's eval set and scoring; **step 19**: the 20 dashboard intents name real tools, arguments and widgets. |
| `test/evals/eval-token.test.ts` | 2 | Step 17: the evals' read-only sign-in. |
| `test/architecture/boundaries.test.ts` | 2 | Step 17, rule R8: no tool input takes a company or user id. |
| `test/dashboard/dashboard.test.ts` | 11 | **Step 19.** Named periods from a fixed "today" (also across a year end), the straight-line forecast, only the asked panels in the asked order, totals equal to `get_sales_summary` and the database, projected bars marked, the caller's own draft (and another company's empty one), unapproved, too many and repeated panels refused, no company or user in the input. |

## CI

`.github/workflows/step-19-ci.yml`: on every push touching step 19, the architecture check, the typecheck and every test in a fresh Postgres. No deploy and **no evals** (they cost API credit; run them by hand only if wanted).

## Retrospective: where generative UI helped, and where a fixed UI is better

(Write this in your own words after testing in ChatGPT. Some prompts: which intent got the best screen? Did the model ever pick the wrong panels, and was the fix a better description? Which task would you never make generative, like the clerk entering the same order all day?)

## Practice

Practice:
