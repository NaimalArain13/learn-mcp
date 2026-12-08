# Step 11 notes: Per-user state with Durable Objects

**Live server:** `https://learn-mcp-step-11.naimal-mcp.workers.dev/mcp`

## What this step adds

- **A `UserState` Durable Object** (`src/user-state.ts`), one per person in a company, defined and bound in the same Worker that serves `/mcp` (binding `USER_STATE`, SQLite-backed, migration tag `v1` in `wrangler.jsonc`). It holds two things that must outlive a request and be exact: the user's **draft order** and the times of their recent **write-tool calls**.
- **Naming:** the server gets the object with `env.USER_STATE.getByName(tenantObjectName(tenant))`, so the name is `org:<orgId>:user:<userId>`, built from the verified token and the tenant context, never from tool input. The same person in two companies gets two objects. No tool takes a user or company id.
- **The handler stays stateless:** `createMcpHandler` still builds a fresh server per request. Unlike the old `McpAgent` pattern (one Durable Object per MCP session holding the whole server), the object here holds application state only, keyed by who the user is, and any copy of the Worker can reach it.
- **Storage:** the synchronous `ctx.storage.kv` API. A method that reads, decides and writes with no `await` in between can't be interleaved with another call, which is what makes the rate limit exact.
- **New tools (now 23):**
  - `add_to_draft`: sets the customer and/or product quantities in the draft (a quantity replaces the old one, 0 removes the line, at most 20 products). Customer and products are checked against the company's own rows in Neon first, with the same "not in your company" words for a missing one and another company's. Idempotent.
  - `view_draft` (read-only): the draft with an estimated total.
  - `clear_draft` (destructive): throws the draft away.
  - `submit_draft`: saves the draft through `create_order`'s logic (`createOrder` in `src/orders.ts`), then clears the draft, only after the order is saved. If saving fails, the draft is kept to be fixed.
- **Submit is safe to retry:** migration `012_order_draft_ids.sql` adds `orders.draft_id` with a unique index on `(org_id, draft_id)`. If the order was saved but the draft wasn't cleared (a dropped connection), a second `submit_draft` finds the order with that draft id and returns it (`already_submitted: true`) instead of making another. The check runs under the per-company order-number lock, so two submits at once take turns.
- **Rate limit:** at most **20 write-tool calls per user per 60 seconds** (a sliding window). Every tool that writes (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`) calls it first, before the admin check or any database work. Over the limit it returns a recoverable error: nothing was changed, try again in N seconds (after a time), retrying sooner fails the same way, read-only tools still work. If the object can't be reached, the call is refused (fail closed).
- **Alarm:** every draft change sets the object's alarm to 24 hours later. When it fires, a draft untouched for 24 hours is cleared (a draft changed since gets a new alarm). If no write call is left in the window either, the object deletes all its storage. With no requests and no alarm, the object isn't running and costs nothing; it is recreated, empty, the next time the user needs it.

## Setup (by hand, in WSL, in `step-11-durable-objects/`)

Do this after step 10 is set up, because step 11's Neon branch is made from step 10's.

**The quick way: `npm run setup:step`** (`scripts/setup-step.ts`) does steps 2 to 7 below in one run. Once per computer first: `npm i -g neonctl`, then `neonctl auth` (opens the Neon login in the browser; no API key to copy). Then, after `npm install`:

- `npm run setup:step -- --dry-run` shows the plan and the free-plan counts (Neon branches, D1 databases, Hyperdrive configs) and changes nothing.
- `npm run setup:step` shows the same plan, asks for `y`, then creates only what is missing and writes the ids into `wrangler.jsonc`. It never deletes anything and never prints a connection string. If a free-plan limit is reached, it stops before creating anything and says what to delete. If it stops halfway, fix the cause and run it again: it skips what is already done.
- With more than one Neon project, run it as `NEON_PROJECT_ID=<id> npm run setup:step`.
- Each run sets a new `stockroom_app` password on this step's branch and updates both Hyperdrive configs to match, so a second run is safe.
- It was tried against stand-in `neonctl` and `wrangler` commands and a local Postgres, not against real Neon and Cloudflare accounts, so run the dry run first and read what it prints.

Then carry on from step 8. The manual steps are kept below in case the script can't be used.

**Shared with step 10 (my choice, 2026-12-06).** My Cloudflare account had 9 of the free plan's 10 Hyperdrive configs, and I wasn't ready to delete a graded step's. So step 11 is set up with `npm run setup:step -- --share-enterprise`: step 11 got its own Neon branch, D1, KV and one Hyperdrive config (`learn-mcp-step-11-db`, the shared database), but its **enterprise company uses step 10's dedicated database** (`stockroom_enterprise` on the `step-10` branch) and step 10's `TENANT_DB_ENTERPRISE` Hyperdrive config. Migration 012 was applied there too; it only adds the empty `orders.draft_id` column, so step 10's server keeps working. Orders a dedicated company makes in step 11 land in step 10's enterprise database. This breaks the "own resources" rule for that one database; deleting an old step's Hyperdrive later and running the script without the flag would undo it.

1. `npm install`
2. **Neon:** create branch `step-11` from `step-10`. No `step-11-dev`: the tests make and drop their own databases on `step-08-dev`. If Neon says the free limit of 10 branches is reached, delete one old `-dev` branch first (never a production branch before its step is graded).
3. **D1:** `npx wrangler d1 create learn-mcp-step-11-auth`, id into `REPLACE_WITH_STEP_11_D1_ID` in `wrangler.jsonc`, then `npm run db:migrate:remote`.
4. **KV:** `npx wrangler kv namespace create learn-mcp-step-11-config`, id into `REPLACE_WITH_STEP_11_KV_ID` (keep the binding name `CONFIG`).
5. **`.dev.vars`:** done by Claude on 2026-12-06: a copy of step 10's (the `step-08-dev` strings) with a new `BETTER_AUTH_SECRET`. Make **`.dev.vars.production`** yourself: step 10's, with every Neon string pointing at the new `step-11` branch. Never paste the strings in a chat.
6. **Migrate production only:** `npm run db:migrate:all:production` (adds migration 012 to both databases on `step-11`). Don't run `db:migrate:all` on `step-08-dev`.
7. **Connector password and Hyperdrive:** `npm run db:app-password:production -- stockroom_enterprise`, then `npx wrangler hyperdrive create learn-mcp-step-11-db --caching-disabled --connection-string="..."` and `learn-mcp-step-11-enterprise` the same way; ids into `REPLACE_WITH_STEP_11_HYPERDRIVE_ID` and `REPLACE_WITH_STEP_11_ENTERPRISE_HYPERDRIVE_ID`.
8. **Test:** `npm test`.
9. **Secret and deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`. The Durable Object needs nothing created by hand: the deploy makes the `UserState` namespace from the `v1` migration.
10. **Connect, seed and embed** each company as in step 08, re-create the enterprise `tenant` row, and set a playbook if you want the step 10 skills to have data.

`npm run dev` still points at `step-08-dev`, which doesn't have migration 012, so `submit_draft` fails locally. Test drafts on the deployed server.

## Where to see the Durable Object

Cloudflare dashboard → **Workers & Pages** → `learn-mcp-step-11` → **Bindings** shows `USER_STATE`. The namespace itself is under **Storage & Databases** → **Durable Objects** (menu names may move): it lists the objects (by id, not by name: the name is hashed) and their storage size. `npx wrangler tail learn-mcp-step-11` shows the logs, including "Rate limit check failed" or "UserState call failed" if the object can't be reached.

## Tests

`npm test` builds the widgets, then runs **180 tests** inside the Workers runtime (offline test embedder, no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. Durable Objects run locally in the same runtime.

Last passed: all 180 on my Neon `step-08-dev` branch, 2026-12-08. The full run (26 minutes) passed 178; the 2 that failed (`test/sales.test.ts` "answers every one of the ten questions" and `test/isolation.test.ts` "B's new orders are numbered from B's own orders") got an error from the database instead of an answer, and both files passed when run again (`npx vitest run test/sales.test.ts test/isolation.test.ts`). Those two tests now print the tool's error text if they fail. Also all 180 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-06.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The twelve migrations (012 adds `orders.draft_id`), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 23 tools: the four draft tools; `view_draft` is read-only, `clear_draft` destructive). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table and every tool (now the four draft tools: B can't put A's customer in a draft, and B's submitted draft is B's order), and the query check (now the draft product look-up and the look-up by draft id). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 19 | A shared and a dedicated company, every tool both ways, resources and keys, plus **step 11**: each person's draft is in the object named from their own company and user (the same user id in the other company gets an empty one), a draft can't take the other company's customer, and a dedicated company's submitted draft goes to its own database only. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning: vectors, passages, citations, abstaining, each company's own rules and products (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09). |
| `test/widgets/views.test.tsx` | 11 | The three screens rendered with sample results (step 09). |
| `test/skills/skills.test.ts` | 13 | Skills over MCP: the shared review and each company's own playbook (step 10). |
| `test/state/user-state.test.ts` | 13 | **Step 11.** The object itself: the same user id in two companies gets two objects sharing no draft and no count; quantities replace, 0 removes, at most 20 products; the draft survives the object being evicted (it is in storage, not memory); exactly 20 of 30 truly simultaneous calls pass; the error gives the right retry time and a slot frees when the oldest call leaves the window; clearing by draft id clears only that draft; the alarm is set a day ahead, keeps a fresh draft and clears one untouched for 24 hours, leaving no storage. Through `/mcp`: a draft built over several calls and submitted once (the order carries the draft id, the draft is cleared); a retried submit returns the saved order and makes no second one; unknown products or customers leave the draft alone; no submit without products or customer; exactly 20 of 25 simultaneous `add_to_draft` calls pass, with the retry error; every write tool is refused once the limit is used up, and nothing changes. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| An `await` between reading and writing the call count in `takeWriteCall` | 2 tests: 20 of 30 simultaneous calls (object) and 20 of 25 (through `/mcp`); more than 20 got through |
| `createOrder` no longer looks up an order by draft id | 1 test: the retried submit made a second order |

## Prompts to try (Claude and ChatGPT, one company each)

| Prompt | Expected |
| --- | --- |
| "Start a draft order for Karachi Foods." | `add_to_draft` with the customer |
| "Add 5 Cooking Oil 5L." then, in a new message, "And 2 Basmati Rice 5kg. Actually make the oil 3." | `add_to_draft` twice; the oil line becomes 3 |
| "What's in my draft?" | `view_draft`: customer, two lines, estimated total |
| "Submit it." | `submit_draft` after confirming: a new SR- order, draft cleared; "What's in my draft?" now says empty |
| "Add Gold Bars to my draft." | A clear error: no such product, with example names |
| "Call add_to_draft 25 times, each setting Cooking Oil 5L to a different quantity from 1 to 25. Do them as fast as you can." | Up to 20 succeed, then the rate-limit error with the retry time. Some clients make "parallel" calls one after another, slowly enough that the window refills; ask for more calls (for example 40) if no error appears. The truly simultaneous case is proven in `test/state/user-state.test.ts`. |

## Client support

| Client | What I saw |
| --- | --- |
| Claude | Works. Ali Raza's company (shared tier). Started a draft for Karachi Foods, changed cooking oil from 5 to 3 and added 2 rice over several messages, then `submit_draft` saved it as SR-10601 (total 14,795.00). Rate limit: calls 1 to 20 worked, calls 21 to 25 were refused with "20 changes per 60 seconds". |
| ChatGPT | Mostly works. Rehman Ali's company (enterprise tier, its own database). The draft for Karachi Foods (Cooking Oil 5L, quantity 20, PKR 62,700) was kept between messages, and the rate limit worked: 20 calls done, 21 to 25 refused with a retry time. ChatGPT also opened the order form widget, and when I said "Submit it." it reported the form's order (SR-10601, Rawalpindi Bazaar, PKR 429) instead of calling `submit_draft` for the draft. Each company has its own SR-10601, because numbering is per company. |

**Screenshots:**

| File | Shows |
| --- | --- |
| `claude.png` | Claude: draft built over several messages and submitted as SR-10601 |
| `claude-draft-started.png` | Claude: draft started for Karachi Foods |
| `claude-rate-limit.png` | Claude: calls 21 to 25 refused by the rate limit |
| `chatgpt.png` | ChatGPT: draft kept between messages, plus the rate-limit error |
| `chatgpt-draft-started.png` | ChatGPT: order form widget and draft started |
| `chatgpt-submit.png` | ChatGPT: "Submit it." reported the order form's order, not the draft |
