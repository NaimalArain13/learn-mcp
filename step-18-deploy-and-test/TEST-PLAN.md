# Cross-client test plan (step 18)

Run this against **production** (`https://learn-mcp-step-18.naimal-mcp.workers.dev/mcp`) after each release, and against **staging** before you approve one. Same server, three hosts: each one shows tools, widgets and confirmations a little differently, so each gets its own column.

**How to run it**

1. Connect the server in each app (new connector each time the URL changes, because a token is issued for one URL):
   - **claude.ai**: Settings → Connectors → Add custom connector → paste the `/mcp` URL → Connect → sign in.
   - **Claude Desktop**: same steps (Settings → Connectors); the connector syncs from claude.ai.
   - **ChatGPT**: Settings → Apps → Advanced settings → developer mode on → Create app → paste the URL, OAuth → sign in.
2. Start a **new chat** with only this connector on. Sign in as the right person: the **admin** (Rehman, dedicated company) for admin rows, a **member** for member rows.
3. Ask the prompt, then tick ✅ / ❌ / ➖ (not supported by the host, write why) in that host's column. A ❌ blocks the release until it is fixed or written down as a known difference below.
4. Screenshot one passing row per host: `claude.png` and `chatgpt.png`.

Legend: **R** read-only, **W** writes (expect a confirmation for those marked 🛡️), **UI** shows a widget.

## Tools and widgets

| # | Tool | Who | Prompt | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `list_my_companies` (R) | any | Which companies am I in? | Your company, role and tier | | | |
| 2 | `get_sales_summary` (R, UI) | admin | How did we do month by month this year? Show me a chart. | **sales-chart** widget, by month | | | |
| 3 | `answer_business_question` (R) | admin | Which product categories bring in the most money? | Short answer with numbers | | | |
| 4 | `list_orders` (R, UI) | admin | Show me last month's orders. | **orders-table** widget, paginated | | | |
| 5 | `get_order` (R) | admin | Open order #1 (use an id from row 4). | One order with its lines | | | |
| 6 | `open_order_form` (UI) | admin | Open the order form. | **order-form** widget; submitting it calls `create_order` | | | |
| 7 | `create_order` (W) | admin | Create an order for (customer) of 2 × (product). | Order created, id returned; event in row 25 | | | |
| 8 | `add_to_draft` (W) | member | Add 3 × (product) to my draft order. | Draft has the line | | | |
| 9 | `view_draft` (R) | member | What's in my draft? | The lines from row 8 | | | |
| 10 | `submit_draft` (W) | member | Submit my draft. | Order created from the draft | | | |
| 11 | `clear_draft` (W 🛡️) | member | Clear my draft. | Confirmation first, then cleared | | | |
| 12 | `bulk_import_orders` (W 🛡️) | admin | Import these orders: (paste 3 CSV rows). | Confirmation, then an import id | | | |
| 13 | `get_import_status` (R) | admin | How is that import going? | Counts of done / failed rows | | | |
| 14 | `search_sales_policy` (R) | member | What is our return policy for damaged goods? | Answer that cites document and line, or abstains | | | |
| 15 | `find_products` (R) | member | Find something like a cordless drill. | Products by meaning | | | |
| 16 | `add_policy_document` (W 🛡️ on replace) | admin | Add this policy: (short text). | Saved and searchable in row 14 | | | |
| 17 | `get_company_settings` (R) | admin | What are our company settings? | Settings (from KV cache or Neon) | | | |
| 18 | `update_company_settings` (W) | admin | Set our default currency to PKR. | Updated; row 17 shows it | | | |
| 19 | `get_company_playbook` (R) | member | What's our sales playbook? | The company's own skill text | | | |
| 20 | `update_company_playbook` (W) | admin | Add "always offer a bulk discount above 100 units" to the playbook. | Updated | | | |
| 21 | `start_year_end_report` (W) | admin | Start the year-end sales report. | Run id; Workflow started | | | |
| 22 | `get_report_status` (R) | admin | Is the year-end report ready? | Status of the run | | | |
| 23 | `approve_report` (W 🛡️) | admin | Approve the report. | Confirmation, then approved | | | |
| 24 | `generate_sales_report` (task, UI) | admin | Generate a sales report for this quarter. | **task-status** widget (Tasks), or a plain result where Tasks isn't supported | | | |
| 25 | `list_recent_events` (R) | admin | What's new? | The order from row 7 | | | |
| 26 | `list_company_members` (R) | admin | Who is in my company? | Members and roles | | | |
| 27 | `invite_member` (W) | admin | Invite test@example.com as a member. | Invitation created | | | |
| 28 | `remove_member` (W 🛡️) | admin | Remove test@example.com. | Confirmation, then removed | | | |
| 29 | `list_audit_log` (R) | admin | Show the audit log for today. | Rows 7 to 28's writes, no secrets | | | |

## Checks that are not one tool

| # | Check | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 30 | A member asks for an admin tool (row 26 as a member) | Clear refusal, no data | | | |
| 31 | Decline a 🛡️ confirmation (row 11, press Cancel) | Nothing changes | | | |
| 32 | Widgets follow the host's light and dark theme | Readable in both | | | |
| 33 | No token: open the `/mcp` URL in a browser | 401 with `WWW-Authenticate` | | | |
| 34 | Logs: Workers & Pages → `learn-mcp-step-18` → Observability | One `tool_call` line per call above, `outcome` ok | | | |

## Known differences between hosts

Write each one you find here, with what users see and whether it blocks a release.

| Host | What differs | Blocks a release? |
| --- | --- | --- |
| | | |
