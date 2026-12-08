# Step 09 notes: generative UI with MCP Apps

**Live server:** `https://learn-mcp-step-09.naimal-mcp.workers.dev/mcp` (deployed 2026-12-06)

## Project defence 

[Generative UI MCP App working](https://drive.google.com/file/d/14Si46FJwP5cID-Jx9bu6OWvNa-AlxLIG/view?usp=sharing)

## What this step adds

- **Three React widgets** in `widgets/`, each a fixed screen the model picks (book lesson 20.10: fixed screens; approved parts come in step 19):
  - `orders-table/` for `list_orders`: the orders, newest first, with **Load more** (calls `list_orders` again from inside the widget, with the model's filters and `next_cursor`) and an order reference you can click to ask about that order (a chat message through the host).
  - `sales-chart/` for `get_sales_summary`: revenue as a bar chart by month, product or customer, the company's threshold line by month, a value on hover or keyboard focus, and a table view. The **Month / Product / Customer** buttons call `get_sales_summary` again for the same period and quietly tell the model what is on screen (`updateModelContext`).
  - `order-form/` for the new tool `open_order_form`: pick a customer, products and quantities; **Save order** calls `create_order` through the host (`callServerTool`), then shows the saved order and tells the model.
- **Each widget is a pure view plus a small** `main.tsx` that talks to the host with the standard `@modelcontextprotocol/ext-apps` API only (`useApp`, `useHostStyles`, `callServerTool`, `sendMessage`, `updateModelContext`). Nothing Claude-only or ChatGPT-only.
- **Server side:** `src/widgets.ts` registers the three `ui://stockroom/*.html` resources (`text/html;profile=mcp-app`, no CSP domains, so the sandbox blocks all outside traffic); `registerAppTool` links `list_orders`, `get_sales_summary` and `open_order_form` to them through `_meta.ui.resourceUri`; the server advertises the `io.modelcontextprotocol/ui` extension. `src/order-form.ts` reads the form's customers and products (company-filtered, at most 100 each).
- **The text answer behind every screen:** all three tools still return a full text answer and structured data, so ChatGPT or any host without MCP Apps loses only the screen.
- **Build:** `npm run build:widgets` (`scripts/build-widgets.ts`) bundles each widget with Vite, React and `vite-plugin-singlefile` into one self-contained HTML file and writes them to `src/widgets.generated.ts` (git-ignored build output). `dev`, `test`, `typecheck` and `deploy` run it first. The build fails if a page still loads a file from a URL or is over 600 KB.
- **Test host:** `npm run preview:widgets` opens each widget with sample results in a page that plays the host (the standard `AppBridge`), including dark mode, an error result and the widget's own tool calls.
- **Tool descriptions** now say which screen each tool shows and when to use it, so the model picks the table, the chart or the form.

## Setup (by hand, in WSL, in `step-09-generative-ui-mcp-apps/`)

Do this after step 08 is set up, because step 09's Neon branches are made from step 08's.

1. `npm install`
2. **Neon:** create branch `step-09` from `step-08` (the `stockroom_enterprise` database, pgvector and the embedded policies come along). No `step-09-dev`: step 09 adds no migration, so local work and `npm test` keep using `step-08-dev` (the tests make and drop their own databases there). This saves a branch under Neon's free limit of 10; if that limit is reached, delete an old `-dev` branch (for example `step-05-dev`) in the Neon Console first, never a production branch before its step is graded.
3. **D1:** `npx wrangler d1 create learn-mcp-step-09-auth`, id into `REPLACE_WITH_STEP_09_D1_ID`, then `npm run db:migrate:remote`.
4. **KV:** `npx wrangler kv namespace create learn-mcp-step-09-config`, id into `REPLACE_WITH_STEP_09_KV_ID` (keep the binding name `CONFIG`).
5. `.dev.vars`**:** copy `.dev.vars.example`, use the `step-08-dev` strings and a new `BETTER_AUTH_SECRET` (`openssl rand -base64 32`). Add the two `WORKERS_AI_`* lines. Make `.dev.vars.production` with the `step-09` strings.
6. **Migrate:** `npm run db:migrate:all` and `npm run db:migrate:all:production` (no new migration in this step; it applies migration 010 from step 08 if the branch doesn't have it yet).
7. **Connector password and Hyperdrive:** `npm run db:app-password:production -- stockroom_enterprise`, then `npx wrangler hyperdrive create learn-mcp-step-09-db --caching-disabled --connection-string="..."` and `learn-mcp-step-09-enterprise` the same way; ids into `REPLACE_WITH_STEP_09_HYPERDRIVE_ID` and `REPLACE_WITH_STEP_09_ENTERPRISE_HYPERDRIVE_ID`.
8. **Test:** `npm test` (runs the widget build first).
9. **Look before deploying:** `npm run preview:widgets` and open the address it prints (Orders table, Sales chart, Order form, Switch theme).
10. **Secret and deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
11. **Connect, seed and embed** each company, as in step 08 (company ids from `npx wrangler d1 execute learn-mcp-step-09-auth --remote --command "SELECT id, name FROM organization"`), and re-create the enterprise `tenant` row.

## Tests

`npm test` builds the widgets, then runs **152 tests** inside the Workers runtime (offline test embedder, no network). As in step 08, each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end.

Last passed: all 152 in Claude's cloud copy of this step (local Postgres 16 with pgvector), 2026-12-06. On my Neon `step-08-dev` branch (2026-12-06, from WSL): the full run gave **151 of 152**; the one failure was `Connection terminated unexpectedly` (the connection to Neon dropped mid-test, not a wrong answer). Re-running `test/isolation.test.ts` alone gave 13 of 14 twice, each time a different test, each time the same dropped connection, and switching `TEST_DATABASE_URL` from the pooler host to the direct host didn't change it. Every isolation test passed in at least one of these runs, but not all 152 in one run on Neon yet.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The ten migrations (010, carried over from step 08, lets the connector use pgvector's functions), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 17 tools, `open_order_form` read-only). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every tool (now with `open_order_form`, which must list B's marked customer and never A's) and the query check (now with the order form's queries). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 17 | A shared and a dedicated company, every tool both ways (now with `open_order_form`), and the resources: only the three widget pages, identical for both companies, with no company's data in them. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning: vectors, passages, citations, abstaining, each company's own rules and products (step 08). |
| `test/widgets/widgets.test.ts` | 15 | Exactly three tools linked to listed `ui://` resources; each page self-contained (no outside script, style or image, no CSP domains, under 600 KB); `create_order` callable by the form; a text answer behind every screen; tool descriptions naming their screen; the result fields each widget reads; and the widget actions as real calls: Load more, the chart's breakdown buttons, Save from the form (priced by the server, owned by the caller's company), and a page that sends another company's customer being refused. |
| `test/widgets/views.test.tsx` | 11 | The three screens rendered with sample results and no host: loading, empty, error and full states; bars and table view; the threshold line by month only; the form's own checks; customer and product names holding `<img onerror>` shown as text; and no widget source using `dangerouslySetInnerHTML` or `innerHTML`. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| The orders table renders the customer with `dangerouslySetInnerHTML` | 2 view tests: the hostile name and the source check |
| `list_orders` points at a widget that doesn't exist (`ui://stockroom/orders.html`) | 1 widget test: links exactly three tools to listed resources |

## Widget sizes (payload budget)

Each page is about 450 KB (about 127 KB gzipped): React, React DOM and the ext-apps library are most of it. The data is never in the page; it comes in the tool result, and `list_orders` is capped at 50 orders a page, the chart at 50 bars, the form at 100 customers and 100 products.

## Prompts that should pick each widget

| Prompt | Expected tool and screen |
| --- | --- |
| "Show me last month's orders" | `list_orders`, orders table |
| "Orders from Karachi Foods this year" | `list_orders`, orders table |
| "How are sales going this year? Chart it by month." | `get_sales_summary`, sales chart |
| "Who are our biggest customers?" | `get_sales_summary` by customer, sales chart |
| "I need to put in an order" | `open_order_form`, order form |
| "Order 3 Cooking Oil 5L for Karachi Foods" | `create_order` directly (all details given), no form |

## Testing in clients

Tested 2026-12-06 on the deployed server. Claude: Ali Raza's company (shared tier). ChatGPT: Rehman Ali's company (dedicated ENTERPRISE database), seeded with the same demo sales.

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Orders table renders, Load more works | Yes: 20 of 35 November orders, Load more added the rest | Not tested | Yes: ChatGPT asked for all 35 at once, so there was no Load more button |
| Sales chart renders, breakdown buttons work | Yes: Customer view | Not tested | Yes: Product view, "Show as a table" works |
| Order form saves an order | Yes: SR-10602 (1 line, 616.00) | Not tested | Yes: SR-10601 (3 lines, 29,238.00) |
| Light and dark theme follow the app | Not tested (light only) | Not tested | Not tested (light only) |
| An error (for example a future date) shows in words | Not tested | Not tested | Not tested |
| Differences noticed | Widget shows inline in the chat. Clicking an order number made the table send "Show me the lines of order SR-10602" to Claude, which answered with get_order. | | Widgets open in a side panel. The order link also sent "Show me the lines of order SR-10601", answered with the order lines. |

Tenant isolation seen in the clients: after saving, Claude's company had 602 orders (SR-10601 and SR-10602 for Clifton Corner Shop) and ChatGPT's company had 601 (SR-10601 for Faisalabad Cash & Carry). Each company numbers its own orders and sees only its own.

Known cosmetic issue: in the chart's Customer and Product views the bar labels overlap when names are long.

Screenshots: `claude.png`, `claude-chart.png`, `claude-order-saved.png`, `claude-app-message.png`, `chatgpt.png`, `chatgpt-chart.png`, `chatgpt-order-saved.png`, `chatgpt-isolation.png`.

Tip: Claude Desktop caches widget pages; after a redeploy, quit it fully and reopen.

