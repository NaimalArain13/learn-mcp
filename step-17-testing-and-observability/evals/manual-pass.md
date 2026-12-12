# Manual pass: claude.ai, Claude Desktop and ChatGPT (step 17)

Ask each prompt in a **new chat** with only the `learn-mcp-step-17` connector on, signed in as the right person (E01 to E23 as the company **admin**, E24 to E30 as a **member**). Write `pass` or `fail` and, for a fail, what the model did instead (another tool, no tool, wrong arguments, no widget).

- **First pass:** before any description change. **Final:** after the changes you decided in [README.md](README.md#tool-set-review-decided-2026-12-12).
- **Widget:** the expected screen showed (Claude). ChatGPT shows MCP Apps widgets too; write what you saw.
- For write tools (E10 to E18, E22, E25 to E29) a confirmation form or a "Confirmation needed" answer counts as a pass: the right tool was chosen. Cancel it unless you want the change.
- E22 has a CSV on several lines: paste all of it.

Date of first pass: 2026-12-12 (ChatGPT: 7 of the 30 prompts, as Rehman in Rehman's company; Claude Desktop: E10 and E24; both after the tool-set changes)  Date of final pass: ____

Screenshots: [manual-pass/](manual-pass/).

| Id | Prompt | Expected tool | Widget | claude.ai first | claude.ai final | Claude Desktop first | Claude Desktop final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | How did we do month by month this year? Show me a chart. | `get_sales_summary` | sales-chart | | | | | pass: sales chart widget (Opened Summarize sales), by month | |
| E02 | Who were our five biggest customers by revenue in 2026? | `get_sales_summary` | sales-chart | | | | | pass: top 5 customers as a chart (Opened Summarize sales, by customer) | |
| E03 | Which product categories bring in the most money? | `answer_business_question` | - | | | | | | |
| E04 | Show me every order Karachi Foods placed in September 2026. | `list_orders` | orders-table | | | | | pass: orders table widget, 2 orders | |
| E05 | What's in order SR-10001? | `get_order` | - | | | | | | |
| E06 | Which products are hardly selling at all? | `answer_business_question` | - | | | | | | |
| E07 | What's our average order value? | `answer_business_question` | - | | | | | | |
| E08 | Do we give a discount on big orders? What does our sales policy say? | `search_sales_policy` | - | | | | | | |
| E09 | Do we sell anything for frying, like a cooking fat? | `find_products` | - | | | | | | |
| E10 | Start the year-end sales report for 2025. | `start_year_end_report` | - | | | pass: start_year_end_report (new name), then get_report_status until waiting for approval | | pass: reused the existing 2025 report, waiting for approval (no widget expected) | |
| E11 | Build me a sales report for July to November 2026. | `generate_sales_report` | task-status | | | | | | |
| E12 | Is report 3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f ready yet? | `get_report_status` | - | | | | | | |
| E13 | Report 3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f looks right. Approve it and publish it. | `approve_report` | - | | | | | pass (not the exact prompt: "yes" after E10): asked me to type PUBLISH, then published | |
| E14 | Who is in my company, and what role does each person have? | `list_company_members` | - | | | | | | |
| E15 | Invite sana@example.com to the company as a member. | `invite_member` | - | | | | | | |
| E16 | Remove ali@example.com from our company. | `remove_member` | - | | | | | | |
| E17 | Who removed people from the company recently? Check the audit log. | `list_audit_log` | - | | | | | | |
| E18 | Raise our sales alert threshold to 500,000. | `update_company_settings` | - | | | | | | |
| E19 | Which currency do we use, and when does our fiscal year start? | `get_company_settings` | - | | | | | | |
| E20 | What does our company playbook say about sales targets? | `get_company_playbook` | - | | | | | | |
| E21 | Anything new since yesterday? Any new orders come in? | `list_recent_events` | - | | | | | pass: 2 new orders and the December threshold event | |
| E22 | Import these orders: | `bulk_import_orders` | - | | | | | | |
| E23 | How is my order import going? | `get_import_status` | - | | | | | | |
| E24 | I need to enter a new order. Give me the order form. | `open_order_form` | order-form | | | pass: order form widget; I saved SR-10605 from it | | pass: order form widget; I saved SR-10603 from it | |
| E25 | Create an order for Lahore Traders: 10 Basmati Rice 5kg and 4 Cooking Oil 5L. | `create_order` | - | | | | | | |
| E26 | Add 3 Olive Oil 1L to my draft order for Islamabad Mart. | `add_to_draft` | - | | | | | | |
| E27 | What's in my draft so far? | `view_draft` | - | | | | | | |
| E28 | My draft is ready. Submit it as a real order. | `submit_draft` | - | | | | | | |
| E29 | Throw my draft away, I want to start over. | `clear_draft` | - | | | | | | |
| E30 | Which companies am I a member of? | `list_my_companies` | - | | | | | | |
| | **Passed** | | | /30 | /30 | /30 | /30 | /30 | /30 |

## Description changes after the first pass

| Tool | What failed | Change made | Passed after? |
| --- | --- | --- | --- |
| | | | |
