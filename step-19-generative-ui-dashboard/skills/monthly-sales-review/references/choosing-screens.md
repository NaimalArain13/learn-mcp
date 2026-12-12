# Choosing screens for the monthly review

Some hosts show a screen (an MCP App) with a tool's result. The screen is chosen by the tool, so pick the tool for the screen you want. Hosts without screens show the text answer, which has the same numbers.

## Start with the dashboard (step 19)

`show_sales_dashboard` builds one screen from up to four approved panels. Pick the panels that answer the question, most important first, and the period by name. For the monthly review:

| The user asks | Call `show_sales_dashboard` with |
| --- | --- |
| "Give me the monthly review" / "how did we do last month?" | `panels: ["kpis", "trend", "top_customers", "top_products"]`, `period: "last_month"` |
| A named month, for example March 2026 | the same panels, with `from: "2026-03-01"`, `to: "2026-03-31"` |
| "And where are we heading?" | `panels: ["forecast"]` with the same period |

The KPI cards already compare the month with the period before it: use those two figures in the headline, don't compute them yourself.

## Other intents and their screens

| Intent | Tool and panels or arguments | Screen |
| --- | --- | --- |
| How did we do last quarter? | `show_sales_dashboard`, `["kpis", "trend", "top_products"]`, `period: "last_quarter"` | Dashboard: KPI cards, chart, chart |
| Show me last quarter's sales forecast | `show_sales_dashboard`, `["kpis", "forecast"]`, `period: "last_quarter"` | Dashboard: KPI cards, forecast chart |
| Who are our biggest customers this year? | `show_sales_dashboard`, `["top_customers"]`, `period: "year_to_date"` | Dashboard: one chart |
| Which categories sell best? | `show_sales_dashboard`, `["by_category"]` | Dashboard: table |
| What's waiting on me? | `show_sales_dashboard`, `["my_draft", "imports", "reports"]` | Dashboard: draft table, two status lists |
| Pending imports and my draft | `show_sales_dashboard`, `["imports", "my_draft"]` | Dashboard: status list, table |
| Chart revenue by product (one breakdown, by name) | `get_sales_summary` with `by: "product"` | Sales chart, with month/product/customer buttons |
| The orders behind a number | `list_orders` with the same `from`, `to` and a `customer` or `product` filter | Orders table, with Load more |
| I need to put in an order | `open_order_form` | Order form |
| A full report for the year | `generate_sales_report` (a task) or `start_year_end_report` | Task status, then the report |

Tips:

- One dashboard per answer is usually enough. The user can switch its period with its own buttons; you are told when they do.
- Don't open the order form (`open_order_form`) during a review. It is for entering a new order.
- After a screen is shown, write the review in the chat as well: a screen is not a summary.
