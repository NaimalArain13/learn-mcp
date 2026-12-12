# Evals: does the model pick the right tool? (step 17)

Tests prove the code is right. Evals prove the **model** still chooses the right tool from our descriptions, which a reworded description can break without any test noticing.

| File | What it is |
| --- | --- |
| `tool-choice.json` | 30 realistic prompts from Stockroom's sales manager (admin) and staff (members): the expected tool, arguments and widget, other acceptable tools, and which ones go in the connector run |
| `manual-pass.md` | The pass in claude.ai, Claude Desktop and ChatGPT, by hand: first pass and final, per client |
| `results/` | One Markdown table per automated run (`npm run evals`) |
| `retrieval.json`, `baseline.json` | Step 08's search question set (unchanged) |

## The automated run: `npm run evals`

Against the **deployed** server, with a **read-only** token (`scripts/eval-token.ts` asks for `stockroom:read` only):

1. **Choice-only, all 30 prompts.** The script reads the server's real `tools/list`, gives those definitions to the Claude API, and scores the model's first tool call (tool and arguments). Nothing runs, so write tools are tested safely.
2. **Connector run, 9 read-only prompts.** The server is attached through the Claude API's MCP connector, so the tools really run, as in claude.ai. Only read-only tools are switched on, and the token can't write anyway. No widgets come back here: those are in the manual pass.

`test/evals/eval-set.test.ts` checks the set against `tools/list` on every `npm test`, so renaming a tool or an argument breaks a test first.

Verdicts: `pass` (expected tool and arguments), `alt` (another acceptable tool: counts as a pass but flags an overlap), `wrong_tool`, `wrong_args`, `no_tool` (answered in words), `refused`, `api_error`.

## Tool set review (decided 2026-12-12)

Looking at the whole tool set, not one tool at a time. These are the overlaps the eval set is built to expose. Run the evals, then decide each one (keep, merge, rename or remove) and write the decision here.

| Overlap | Tools | Prompts that test it | Claude's suggestion | Decision |
| --- | --- | --- | --- | --- |
| "What's new?" | `list_recent_events`, `list_orders` | E21 | Keep both, but start `list_recent_events`' description with "What's new" and say in `list_orders` to use events for "since yesterday". | Done as suggested: `list_recent_events` now starts with "What's new", and `list_orders` sends "what's new" and "since yesterday" there. |
| Top customers / products | `get_sales_summary` (by customer/product), `answer_business_question` (best_customers, top_products) | E02 | Two tools answer the same question. Remove `best_customers` and `top_products` from `answer_business_question`, so the chart tool owns rankings. | Done as suggested: `answer_business_question` no longer offers `best_customers` or `top_products` (the queries stay, `get_sales_summary` uses them), and its description points rankings to `get_sales_summary`. |
| Two report tools | `start_year_end_report` (one year, approval), `generate_sales_report` (any period, a Task) | E10, E11 | Merge into one `generate_sales_report` with an optional approval step, or rename to say the difference (`start_year_end_report`). | Renamed: `start_sales_report` is now `start_year_end_report` (smaller and safer than a merge). |
| Three ways to make an order | `create_order`, `add_to_draft` + `submit_draft`, `open_order_form` | E24 to E26 | Keep all three (one-shot, draft over several messages, a form), but name the case in each description's first sentence. | Done as suggested: kept all three; their descriptions now start "One-shot order", "Draft order, built over several messages" and "Order form". |
| Step 05 teaching tools | `describe_schema`, `compare_designs` | none | Remove them from the production server: they are for learning normal forms, not for Stockroom's users, and they add 2 tools to every choice. | Removed both, with their code and tests (step 05's folder still has them). The server now has 29 tools. |

Tools no prompt covers yet: `add_policy_document`, `update_company_playbook`.
