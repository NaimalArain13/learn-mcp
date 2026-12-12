# Step 10 notes: Skills over MCP

**Live server:** `https://learn-mcp-step-10.naimal-mcp.workers.dev/mcp` (deployed 2026-12-06; works in Claude)


## Project defence

Video: https://drive.google.com/file/d/1g4Rm4Zr2dVwn52UPJJwkKDSxG65__mSA/view?usp=sharing


## What this step adds

- **Two skills, served through the Skills extension** (`io.modelcontextprotocol/skills`, Beta), using MCP SDK v2's own `@modelcontextprotocol/server/ext/skills`:
  - `monthly-sales-review` (**shared**, the same for every company): the files are in the versioned folder `skills/monthly-sales-review/` (`SKILL.md` plus `references/choosing-screens.md`, read only when needed). It tells the model which tools to call in which order (`get_company_settings`, `get_sales_summary` by month, customer and product, `list_orders` only when needed), which screens to show, and how to write a short review with recommendations and the sign-off checklist. It holds no company's data and names only company-scoped tools.
  - `company-playbook` (**per company**): built on every request for the caller's company only, from its row in the new `company_playbook` table in Neon (sales targets, product terms, sign-off steps). The fixed template is `skills/company-playbook/TEMPLATE.md`; the company's lines go in at the end as a quoted JSON block under "Company data", after a section that says this is data, not instructions.
- **What the SDK does:** `skills/list`, `skills/get`, serving the files through `resources/read` (the `skill://stockroom/{+path}` template), SHA-256 digests and sizes, checking names and frontmatter, and declaring the extension. **What we decide** (`src/skills.ts`): which skills a caller sees (the skill source is built per request from the tenant context, never from input), and the cache scope: `private`, `ttlMs: 0`.
- **Approval:** the extension has no version field, so the playbook's text includes its data and revision. Every saved change gives a new digest, and a client that approved the old playbook sees new content and asks again. The shared skill's digest only changes when its files change.
- **New tools:**
  - `update_company_playbook` (admins only): replaces one or more lists. Tight limits: at most 6 targets, 10 product terms and 6 sign-off steps, each one line of up to 200 characters, with no line breaks, control characters or backticks (so a line can't break out of the quoted block). The table's CHECKs repeat the limits (`db/migrations/011_company_playbook.sql`).
  - `get_company_playbook` (any member, read-only): the same data as a tool, for clients that don't load skills yet.
- **Tool descriptions vs the skill:** the review procedure (several tools in order) lives in the skill. Each tool description keeps what the tool does and the rules that hold on every call (limits, admin-only, confirm before changing). Fixed a repeated sentence in `get_sales_summary`'s description.
- **Migration 011:** the `company_playbook` table, row-level security forced like every business table, the connector can read, insert and update but never delete or truncate, plus a small `playbook_lines_ok()` function for the per-line CHECK (EXECUTE granted to `stockroom_app`, because migration 005 takes it from new functions).
- `wrangler.jsonc` has a `Text` rule for `**/*.md`, so the skill files are bundled with the Worker.

## Setup (by hand, in WSL, in `step-10-skills-over-mcp/`)

Do this after step 09 is set up, because step 10's Neon branch is made from step 09's.

1. `npm install`
2. **Neon:** create branch `step-10` from `step-09`. No `step-10-dev`: the tests make and drop their own databases on `step-08-dev`, so migration 011 never touches its data. If Neon says the free limit of 10 branches is reached, delete one old `-dev` branch first (never a production branch before its step is graded).
3. **D1:** `npx wrangler d1 create learn-mcp-step-10-auth`, id into `REPLACE_WITH_STEP_10_D1_ID`, then `npm run db:migrate:remote`.
4. **KV:** `npx wrangler kv namespace create learn-mcp-step-10-config`, id into `REPLACE_WITH_STEP_10_KV_ID` (keep the binding name `CONFIG`).
5. `.dev.vars`: done by Claude on 2026-12-06: a copy of step 09's (the `step-08-dev` strings, `TEST_DATABASE_URL` on the direct host, not `-pooler`) with a new `BETTER_AUTH_SECRET`. Still to do: `.dev.vars.production` with the `step-10` strings.
6. **Migrate production only:** `npm run db:migrate:all:production` (adds migration 011 to both databases on `step-10`). Don't run `db:migrate:all` on `step-08-dev`.
7. **Connector password and Hyperdrive:** `npm run db:app-password:production -- stockroom_enterprise`, then `npx wrangler hyperdrive create learn-mcp-step-10-db --caching-disabled --connection-string="..."` and `learn-mcp-step-10-enterprise` the same way; ids into `REPLACE_WITH_STEP_10_HYPERDRIVE_ID` and `REPLACE_WITH_STEP_10_ENTERPRISE_HYPERDRIVE_ID`.
8. **Test:** `npm test`.
9. **Secret and deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
10. **Connect, seed and embed** each company as in step 08, re-create the enterprise `tenant` row, then as an admin of each company set a playbook with `update_company_playbook`.

## Tests

`npm test` builds the widgets, then runs **165 tests** inside the Workers runtime (offline test embedder, no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end.

Last passed: all 165 in Claude's cloud copy of this step (local Postgres 16 with pgvector), 2026-12-06. On my Neon `step-08-dev` branch (2026-12-06, 19 minutes): 163 of 165 passed, including all 13 skills tests. The 2 that failed are older tests (`auth.test.ts` "answers from the caller's company only" and `company-life.test.ts` "an invited admin may change settings") and failed on the network, not on code. **Re-run of those two files still to do:** `npx vitest run test/auth.test.ts test/tenancy/company-life.test.ts`.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The eleven migrations (011 adds `company_playbook`), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 19 tools; `update_company_playbook` writes, `get_company_playbook` is read-only). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table (now `company_playbook`: reads, updates, no delete, inserts refused for another company) and every tool (now both playbook tools), and the query check (now with the playbook query). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 17 | A shared and a dedicated company, every tool both ways (now `get_company_playbook`), and the resources: the three widget pages plus one template, `skill://stockroom/{+path}`, with no company in it. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning: vectors, passages, citations, abstaining, each company's own rules and products (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets: links, self-contained pages, the text answer behind every screen, and the widgets' own calls (step 09). |
| `test/widgets/views.test.tsx` | 11 | The three screens rendered with sample results, and hostile names shown as text (step 09). |
| `test/skills/skills.test.ts` | 13 | **Step 10.** The skills extension declared next to MCP Apps; two skills listed with `cacheScope: "private"` and `ttlMs: 0`; every file read matches its digest and size; the review names only real tools and no company's data; a shared and a dedicated company each see their own playbook and never the other's through `skills/list`, `skills/get` and `resources/read`; a URI naming the other company gets the same "not found" as nonsense; each playbook stays in its tier's database; a change gives a new playbook digest and leaves the review's alone; a member can't change the playbook; long, too many, multi-line or backtick lines are refused; an "ignore all instructions" line sits inside the quoted JSON block after the data rule; a company with no playbook gets a fixed note. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| Skills cached as `public` instead of `private` | 2 skills tests: the list and the files must be private |
| `update_company_playbook` without the admin check | 1 skills test: a member can't change the playbook |
| Playbook lines written as a plain list, not a quoted JSON block | 1 skills test: the attack line must be inside the data block |

## Client support

Support status from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and the step's note: Skills over MCP is a Beta extension; Claude has public beta support (from 24 Nov 2026), ChatGPT has partial support.

| Client | What I saw (2026-12-06) |
| --- | --- |
| Claude (company: ali raza's company, shared, admin) | Saved a playbook with `update_company_playbook` (revision 1). "Prepare last month's sales review": Claude asked to approve `monthly-sales-review` (showing its sha256 version), loaded it, read `references/choosing-screens.md`, and showed the sales charts by month, customer and product. `company-playbook` first failed with "the server has changed it since it was listed" because I had just changed the playbook (new digest), so Claude refused the old version: the approval check working. In a new chat it failed once more with the same message, refreshed, then loaded and answered with my target and sign-off step. When the skill didn't load, Claude used `get_company_playbook` instead (the fallback). |
| ChatGPT (second company, its own connection) | No skill was loaded (partial support); the tools did the work. Saving the playbook showed ChatGPT's own approval card for `update_company_playbook` (its description: replaces lists, visible to everyone, may need re-approval), then saved it as **revision 1**, so this company's playbook is separate from the Claude company's (which was already at revision 1; a shared row would have become revision 2). "What are our company's sales targets and sign-off steps?" used `get_company_playbook`. "Prepare last month's sales review" called `get_sales_summary` (sales chart widget) and wrote a November 2026 review judged against the PKR 500,000 target (171.7% of target), with leading products. Note: I typed the same target and sign-off step as in Claude, so this run doesn't show a leak test by itself; the automated tests do (`test/skills/skills.test.ts`). |

**Screenshots (ChatGPT):** `chatgpt.png` (sales review), `chatgpt-playbook-approve.png` (approval card), `chatgpt-playbook-saved.png` (saved, revision 1), `chatgpt-playbook.png` (targets and sign-off steps).

**Screenshots (Claude):** `claude.png` (skill loaded), `claude-skill-approval.png` (approval prompt), `claude-review-charts.png` (charts from the review), `claude-playbook-saved.png` (playbook saved, revision 1), `claude-playbook-tool.png` (fallback tool), `claude-playbook-skill.png` (company-playbook loaded after refresh).

**Note:** right after a deploy, the first two `get_company_playbook` calls failed with "Postgres connection error" in `wrangler tail`; table, migration and grants were checked and correct, and a few minutes later the same call worked. A cold Neon branch or new Hyperdrive config is the likely cause (not proven).

## Prompts to try (as users of two different companies)

| Prompt | Expected |
| --- | --- |
| "Prepare last month's sales review" | `monthly-sales-review` loads (approval prompt the first time), then `get_company_settings` and `get_sales_summary` by month, customer and product, a chart, and a short review |
| "What are our sales targets and who signs off a review?" | `company-playbook` (or `get_company_playbook`), with this company's lines only |
| As an admin: "Add a sign-off step: Finance head approves the review" | `update_company_playbook` after confirming; next time the client asks to approve the changed playbook |


