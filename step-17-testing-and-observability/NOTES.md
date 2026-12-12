# Step 17 notes: Testing, evals and observability

**Live server:** `https://learn-mcp-step-17.naimal-mcp.workers.dev/mcp`

## What this step adds

- **Structured logs** (`src/observability.ts`): one JSON line per tool call, `event: "tool_call"`, with tool, company id, user id, AI app, request id, tier, outcome, **error type** (`database`, `rate_limit`, `durable_object`, `queue`, `workflow`, `ai`, `refused`, `tool_error`, `exception`) and duration. Never arguments, results, names, emails or tokens.
- **Traces:** custom spans `tool <name>`, `db transaction`, `queue send`, `queue consume`, `workflow create` / `send_event` / `status`, with ids only as attributes. `wrangler.jsonc` turns on logs and traces (sampling 1, query strings cut from logged URLs).
- **Evals** (`evals/`): 30 prompts from the sales manager and staff with the expected tool, arguments and widget (`tool-choice.json`); `npm run evals` runs them through the Claude API (choice-only, all 30) and through the MCP connector (9 read-only prompts, tools really run) with a **read-only** token; a manual pass sheet for claude.ai, Claude Desktop and ChatGPT (`manual-pass.md`); a tool set review to decide (`evals/README.md`).
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md) with rules R1 to R9 (proposed, **you decide each one**), and `scripts/check-architecture.sh` (`npm run check:architecture`), which checks R1 to R7.
- **CI:** `.github-workflows/step-17-ci.yml` runs the architecture check, the type-check and every test (cross-tenant suite included) on every push. **Move it by hand** to the repo root's `.github/workflows/` (like step 08): GitHub runs workflows only from there.
- [OBSERVABILITY.md](OBSERVABILITY.md): where to look when something breaks.
- No new migration, no new tool, no new secret. After the evals, the tool-set review (see [evals/README.md](evals/README.md#tool-set-review-decided-2026-12-12)) removed `describe_schema` and `compare_designs` and renamed `start_sales_report` to `start_year_end_report`: 29 tools now.

## Setup (in WSL, in `step-17-testing-and-observability/`)

**Shared resources (proposed by Claude, to confirm).** Like step 16, no D1, no Neon branch and no Hyperdrive config:

- **D1: step 13's** (`learn-mcp-step-13-auth`). `BETTER_AUTH_SECRET` **must be step 13's.**
- **Shared database: step 08's** `neondb` (+ its `HYPERDRIVE`), **enterprise: step 11's** `stockroom_enterprise` (+ its `TENANT_DB_ENTERPRISE`). That is step 15's pair, so only migration 017 (the audit log, which only adds a table) lands there. Step 16's pair (07/10) would also work and needs no migration at all.
- Its own KV (`learn-mcp-step-17-config`), queues (`learn-mcp-step-17-order-imports`, `-dlq`, `learn-mcp-step-17-events`, `-events-dlq`) and Workflow (`learn-mcp-step-17-sales-report`). Rate-limit ids 1701 and 1702.

1. `npm install`
2. `npm run setup:step -- --dry-run --share-d1=13 --share-shared=08 --share-enterprise=11`, read the plan, then run it again without `--dry-run` and answer `y`.
3. `.dev.vars`**:** already copied from step 16 by Claude. For the evals, add the lines under "Evals" in `.dev.vars.example`: `ANTHROPIC_API_KEY`, `EVAL_MCP_URL` (step 17's `/mcp` URL), and a test account's `EVAL_EMAIL` and `EVAL_PASSWORD` (plus `EVAL_ORG_ID` if that account is in several companies).
4. `npm run check:architecture`, then `npm test` on your Neon dev branch. Update the "Last passed" line under Tests with the result.
5. `npx wrangler secret put BETTER_AUTH_SECRET` (step 13's value) and `npx wrangler secret put REQUEST_STATE_SECRET` (step 16's or a new one), then `npm run deploy`. Put the live URL at the top of this file.
6. Connect in Claude and ChatGPT; seed both companies into step 17's databases if they aren't there yet.
7. **Evals:** first a cheap check, `npm run evals -- --only=E01,E04` (a few cents). Then the full run, `npm run evals` (about $2 to $3, estimated). Copy the totals into the Evals table below; the full tables are in `evals/results/`.
8. **Tool set review:** in `evals/README.md`, decide each overlap (keep, merge, rename or remove) from the results. Change descriptions only after deciding, then run the evals again.
9. **Manual pass:** all 30 prompts in claude.ai (or Claude Desktop) and ChatGPT, first pass and final, in `evals/manual-pass.md`.
10. **Architecture decisions:** fill the "Decisions" lines for R1 to R9 in `ARCHITECTURE.md`, including whether you keep the narrowed R2 (see "Architecture check" below).
11. **CI:** move `.github-workflows/step-17-ci.yml` to the repo root's `.github/workflows/`, commit and push, then check that the run is green in GitHub's Actions tab.
12. **Logs, trace, metrics:** make a few tool calls from Claude and ChatGPT, then find their `tool_call` log lines, one trace and the metrics in the dashboard (see OBSERVABILITY.md). Fill the Manual checks table below.
13. **Screenshots:** `claude.png` and `chatgpt.png` in this folder (more files are fine), showing the green CI run, your eval results, and a trace of a tool call from Claude or ChatGPT. Crop out anything private.
14. Practice questions: answer them on one line at the end of this file, then mark them.
15. Review the changes in GitHub Desktop, commit, tag `step-17-done` and push (and `git push origin step-17-done` if the tag was made after the push). Update the submission form with step 17's live URL.

## Evals

| Run | Date | Model | Result |
| --- | --- | --- | --- |
| Automated, choice-only (30) | 2026-12-12 | `claude-opus-5-5` | **27/30** passed ([results](evals/results/2026-12-12-15-05-choice-only.md)). 3 `wrong_tool`, see below. |
| Automated, connector (9 read-only) | 2026-12-12 | `claude-opus-5-5` | **9/9** passed against the deployed server ([results](evals/results/2026-12-12-15-05-connector.md)) |
| Manual pass, claude.ai / Claude Desktop | 2026-12-12 | Claude Desktop | 2 prompts (E10, E24), both pass; E10 used the renamed `start_year_end_report`, so the redeploy is live. Few prompts because of my Claude usage limit. Details in [evals/manual-pass.md](evals/manual-pass.md). |
| Manual pass, ChatGPT | 2026-12-12 | ChatGPT | 7 prompts (E01, E02, E04, E10, E13, E21, E24) as Rehman, after the tool-set changes: all 7 pass. Details and screenshots in [evals/manual-pass.md](evals/manual-pass.md). |

Cost: each choice-only prompt sends the tool definitions (cached after the first) plus a short prompt, and the connector run adds the tool results. Expect well under a dollar for a full run on `claude-opus-5-5`; the Claude Console's Usage page shows the real number. **Real cost on 2026-12-12:** $0.98 for all eval runs that day, the small checks and the full run (30 + 9) together, from the Claude Console balance. If you have no Claude API credits, the checklist accepts a complete manual pass of all 30 prompts in both clients instead (write the reason here).

The 3 misses have one pattern: for an action, the model first called a read tool to look before acting. The eval scores only the first tool call.

| Id | Prompt | Expected | Model's first call |
| --- | --- | --- | --- |
| E13 | Report ... looks right. Approve it and publish it. | `approve_report` | `get_report_status` |
| E18 | Raise our sales alert threshold to 500,000. | `update_company_settings` | `get_company_settings` |
| E28 | My draft is ready. Submit it as a real order. | `submit_draft` | `view_draft` |

My decision on these (2026-12-12): keep the tools and the eval set as they are and accept 27/30. Looking before a write (the report's status, the current settings, the draft) is a safe habit, and each of these tools still runs when the model calls it next. I did not change the expected answers to match the model.

The run above was with 31 tools. After it, the tool-set review changed 5 things (29 tools now, see [evals/README.md](evals/README.md#tool-set-review-decided-2026-12-12)). I chose not to run the automated evals again after these changes: the 27/30 and 9/9 above stay my automated results.

Tool set decisions: see the table in [evals/README.md](evals/README.md#tool-set-review-decided-2026-12-12).

## Architecture check

First run on the copied step 16 code: R2 failed on `src/imports.ts:460` (`ROLLBACK TO SAVEPOINT import_order`). That savepoint is inside `forTenant()`'s transaction and can't change the tenant, so Claude proposed narrowing R2 (a SQL string that *is* `BEGIN`, `COMMIT` or `ROLLBACK`) rather than changing the code. **Your decision:** (keep the narrowed rule / change it).

The deliberate crossing: a direct `import pg from "pg"` (and a raw `BEGIN`) added to `src/orders.ts`, not committed, then undone. The check printed:

```
ARCHITECTURE: R1 (only src/db.ts imports the database driver) broken at src/orders.ts:1: import pg from "pg"; // DELIBERATE: crossing R1 to prove the check blocks it
ARCHITECTURE: R2 (only src/db.ts opens or ends a transaction or calls set_config) broken at src/orders.ts:347: export const bypass = (url: string) => new pg.Client({ connectionString: url }).query("BEGIN");
ARCHITECTURE: 2 boundary crossing(s). Fix the code, or propose a rule change in its own commit (ARCHITECTURE.md).
exit=1
```

After undoing it: `ARCHITECTURE: all 7 rules hold (R1 to R7).`

## Manual checks

| Check | Expected | What I saw |
| --- | --- | --- |
| Log line for a call from Claude | One `tool_call` event with tool, outcome, `duration_ms`, no arguments | 2026-12-12, search `tool_call` in Workers Logs: `"event": "tool_call"`, `tool: get_report_status`, `org` (Rehman's company), `user`, `client: https://claude.ai/oauth/mcp-oauth-client-metadata`, `request_id: 0da1684b...`, the same request id as the trace below, so a log line leads straight to its trace. No arguments in it. Screenshot: [observability-log.png](observability-log.png). |
| Trace for the same call | `tool <name>` span with a `db transaction` span inside | 2026-12-12 15:58:51 UTC (Claude Desktop, signed in as Rehman), trace `d656e03c...`: span `tool get_report_status` (2,634 ms; `mcp.tool.name`, `stockroom.org`, `stockroom.request_id`, `stockroom.tier: dedicated`, `outcome: ok`, `error_type: none`) with a `db transaction` span inside it (`db.system.name: postgresql`, `stockroom.database: TENANT_DB_ENTERPRISE`, 1,184 ms). Screenshot: [observability-trace.png](observability-trace.png). |
| A refused call (member asks for the audit log) | `outcome: refused`, `error_type: refused` | (not tested yet) |
| Metrics | Requests and errors for the last hour | (not tested yet) |

| Client | What I saw |
| --- | --- |
| Claude | Claude Desktop, 2026-12-12: order form (E24, saved SR-10605) and the year-end report with the renamed `start_year_end_report` (E10). Screenshots in `evals/manual-pass/claude-*`. |
| ChatGPT | 2026-12-12, as Rehman (dedicated company): chart, top customers, orders table, year-end report + PUBLISH confirmation, what's new, order form (SR-10603). Screenshots in `evals/manual-pass/chatgpt-*`. |

## Tests

`npm test` builds the widgets, then runs **316 tests** in 26 files inside the Workers runtime. Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. `npm run check:architecture` is separate (CI runs both).

Last passed: all 316 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-12, after the tool-set review. In GitHub Actions (`.github/workflows/step-17-ci.yml`, fresh Postgres 16 with pgvector), 2026-12-12: green on commit `9597dde` (architecture check, typecheck, `npm test`), runs #1 and #2 in about 4.5 minutes each; screenshot [ci.png](ci.png). Not yet on Neon with these changes. Earlier, before the review, on my Neon `step-08-dev` branch (2026-12-12): 277 of 277 tests passed in 23 of the 25 files (55 minutes). The other 2 files (40 tests) never started ("Timeout starting cloudflare-pool runner": each file took about 18 seconds to start on my machine), so they didn't run there. I chose to skip re-running them for now.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 13 | The seventeen migrations (017 adds the audit log), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (29 tools since the step 17 tool-set review; the 3 tests of `describe_schema` and `compare_designs` went with those tools). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the data matrix with every table (now `audit_log`, which the app role can't update, delete or truncate) and every tool (now `list_audit_log`), and the query check. |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 26 | A shared and a dedicated company, every tool both ways (now `list_audit_log`), guessed ids, resources and keys, drafts, imports, reports, tasks and events. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09). |
| `test/widgets/views.test.tsx` | 13 | The screens rendered with sample results, hostile names escaped (steps 09 and 14). |
| `test/skills/skills.test.ts` | 13 | Skills over MCP (step 10). |
| `test/state/user-state.test.ts` | 13 | Drafts and the write limit (step 11). |
| `test/queues/imports.test.ts` | 13 | Bulk imports through the queue (step 12). |
| `test/workflows/reports.test.ts` | 12 | Year-end reports as a Workflow (step 13). |
| `test/tasks/report-tasks.test.ts` | 18 | Reports as MCP tasks (step 14). |
| `test/events/events.test.ts` | 24 | Events: outbox, poll, webhooks (step 15). |
| `test/security/tokens.test.ts` | 13 | Step 16. Wrong audience, no audience, expired, other issuer and tampered tokens get 401; the 401 and the metadata name the scopes; every tool has a scope; a read-only connection can't write (403 `insufficient_scope`); an admin's connection without the admin scope can't use admin tools; a member with every scope still gets the role's 403; Events methods need a scope; no code passes a token on. |
| `test/security/confirmations.test.ts` | 9 | Step 16. The form-mode ask; success with the typed answer; refusals for a declined form, a wrong answer, no state, changed arguments and a tampered state; a colleague's and another company's replay; an expired one; one sealed with another key; all five tools ask first; a new document needs no confirmation. |
| `test/security/injection.test.ts` | 6 | Step 16. A CSV cell telling the model to remove a member: the row fails, the text is quoted, nobody is removed; a model that obeys is still stopped by the confirmation; display, customer and company names come back quoted; no widget writes raw HTML. |
| `test/security/validation.test.ts` | 2 | Step 16. Every string, number and array in every input schema has a limit; oversized and malformed input is refused before anything runs. |
| `test/security/audit-limits-secrets.test.ts` | 8 | **Step 16** (step 17: the log check now looks for the `tool_call` line). Audit outcomes (ok, refused, confirm, error); no personal data in the audit table; only an admin reads it, only their own company's; 429 with `Retry-After`; sign-in limits per IP; the 20-writes limit; no secrets in source; no token or secret in logs or results. |
| `test/security/authority.test.ts` | 2 | Step 16. An approver removed between approval and publish is refused; a starter demoted mid-run is fine, but removed mid-run stops the report. |
| `test/observability/observability.test.ts` | 11 | **Step 17.** One `tool_call` log line per call with exactly the agreed fields; no arguments, names, emails or tokens in any log; outcome and error type for ok, refused (a member's 403), a not-found error and a confirmation; error labels don't change what the client sees; custom spans return, rethrow and nest. |
| `test/evals/eval-set.test.ts` | 8 | **Step 17.** The 30-prompt eval set against the real `tools/list`: real tools, arguments and widgets, a read-only connector run, 27 tools covered, Claude API tool definitions; the scoring (pass, alt, wrong tool, wrong arguments, no tool) and the results table. |
| `test/evals/eval-token.test.ts` | 2 | **Step 17.** The evals' sign-in (`scripts/eval-token.ts`) run against the Worker: it gets a token for the account's company that can list tools and read, and a write tool answers 403 `insufficient_scope`. Added after my first `npm run evals` stopped with "client registration failed (HTTP 400)": the script registered a web client with an `http://127.0.0.1` redirect, which only a native app may use. |
| `test/architecture/boundaries.test.ts` | 2 | **Step 17**, ARCHITECTURE.md rule R8: no tool's input schema has a company, tenant or user id field (asked of the server's `tools/list`). |
