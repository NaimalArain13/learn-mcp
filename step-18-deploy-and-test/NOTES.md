# Step 18 notes: Deploying and testing

**Live server (production):** `https://learn-mcp-step-18.naimal-mcp.workers.dev/mcp`
**Staging:** `https://learn-mcp-step-18-staging.naimal-mcp.workers.dev/mcp`

Deployed 2026-12-12: production version `6126b3fa-a2c5-4473-a340-40b6e4150b0f`, staging version `5bc03c10-5720-4719-b904-b67346fa66d3` (before secrets). No custom domain: I kept `workers.dev` to save time.

## What this step adds

- **Environments** (`wrangler.jsonc`): production is the top-level config (Worker `learn-mcp-step-18`), staging is `env.staging` (Worker `learn-mcp-step-18-staging`), dev is `npm run dev` on my machine. Scripts: `deploy:staging`, `deploy:production` (`deploy` = production), `release:upload`, `release:status`, `db:migrate:all:staging`, `db:seed:staging`, `embed:staging`, `evals:gate`.
- **Queues work in both environments**: the consumers match a queue by its role (`queueRole()` in `src/import-consumer.ts`), so `learn-mcp-step-18-staging-order-imports` reaches the same handler as `learn-mcp-step-18-order-imports`.
- **Eval gate**: `npm run evals:gate` (`run-evals.ts --min-pass=0.9`) passes when each part is at 90% or more, the level I accepted in step 17 (27/30 and 9/9).
- **CI/CD** (`.github/workflows/step-18-ci.yml`): tests on every push; on `main`: deploy staging, cross-tenant suite on staging's Neon branch (optional secret), evals against staging, then production after my approval.
- **[TEST-PLAN.md](TEST-PLAN.md)**: every tool and widget in claude.ai, Claude Desktop and ChatGPT.
- **[RELEASE.md](RELEASE.md)**: versioning, changelog, gradual rollout, what to watch, rollback.

## Environments

| | dev (my machine) | staging | production |
| --- | --- | --- | --- |
| Worker | `wrangler dev` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Sign-in (D1) | local D1 | `learn-mcp-step-13-auth` (shared) | `learn-mcp-step-13-auth` (shared) |
| Shared-tier data (Neon) | dev branch (`.dev.vars`) | step 09's `neondb` (Hyperdrive `5aec75c4…`) | step 08's `neondb` (Hyperdrive `2508c198…`) |
| Dedicated company (Rehman) | dev branch | step 07's `stockroom_enterprise` (`8deb504e…`) | step 10's `stockroom_enterprise` (`da32cb19…`) |
| KV | local | `learn-mcp-step-18-staging-config` | `learn-mcp-step-18-config` |
| Queues | local | `learn-mcp-step-18-staging-*` (4) | `learn-mcp-step-18-*` (4) |
| Workflow | local | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Rate-limit counters | local | 1811, 1812 | 1801, 1802 |
| Secrets | `.dev.vars` | `--env staging` | top level |

**What is shared, and why.** The free plan has no D1 database or Hyperdrive config left, so:

- Both environments sign in against step 13's D1 (same accounts and company ids, like steps 14 to 17), so `BETTER_AUTH_SECRET` is step 13's value in both. Tokens are still separate: each is issued for its own `/mcp` URL and refused by the other.
- Production uses the **same** Neon databases as step 17 (08 and 10), staging uses step 14's pair (step 09's `neondb` and step 07's `stockroom_enterprise`). Business data and company settings are never shared between staging and production; `test/environments/environments.test.ts` fails if a KV namespace, Hyperdrive config, queue, Workflow or rate-limit counter is ever shared, or if staging misses a binding.
- Step 18 adds no Neon or D1 migration, so steps 07 to 17 keep working.

## Setup (by hand, in WSL)

```bash
cd /mnt/d/Q5/learn-mcp/step-18-deploy-and-test
npm install
```

1. **Check staging's Hyperdrive points at** `neondb`**:** `npx wrangler hyperdrive get 5aec75c4b190401eb07a641165225aae` → origin database should be `neondb`. (Done first for step 07's `fe0708b9…`: it pointed at `stockroom_enterprise`, so staging moved to step 09's config.)
2. **Production KV and all 8 queues:** `npm run setup:step -- --dry-run --share-d1=13 --share-shared=08 --share-enterprise=11`, read the plan, then run it without `--dry-run`. It writes the KV id into `wrangler.jsonc`.
3. **Staging KV:** `npx wrangler kv namespace create learn-mcp-step-18-staging-config`, then put its id in place of `REPLACE_WITH_STEP_18_STAGING_KV_ID` in `wrangler.jsonc`.
4. **Staging databases** (`.dev.vars.staging` is ready, git-ignored): `npm run db:migrate:all:staging` (adds any of migrations 016 and 017 that step 14's databases are missing; they only add).
5. **Secrets** (BETTER_AUTH_SECRET must be step 13's PRODUCTION value, the one in `.dev.vars.production`, not `.dev.vars`; `tr -d '\r\n'` drops the Windows line ending, which first made sign-in fail with "Failed to decrypt private key"; REQUEST_STATE_SECRET is new and different per environment):
   ```bash
      grep '^BETTER_AUTH_SECRET=' .dev.vars.production | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put BETTER_AUTH_SECRET --env staging
      openssl rand -base64 32 | npx wrangler secret put REQUEST_STATE_SECRET --env staging
      npm run deploy:staging
      grep '^BETTER_AUTH_SECRET=' .dev.vars.production | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put BETTER_AUTH_SECRET
      openssl rand -base64 32 | npx wrangler secret put REQUEST_STATE_SECRET
      npm run deploy:production
   ```

      (If `secret put` says the Worker doesn't exist yet, deploy first, then put the secrets.)
6. **Staging data:** if ChatGPT shows no sales on staging, seed the company: `npm run db:seed:staging -- <company id>` (Rehman: `npm run db:seed:staging -- TbSXPFlTYt8zN3zyX3op34iLPyMfhddu ENTERPRISE`), then `npm run embed:staging`.

## CI/CD

Set up once in GitHub (my fork):

1. **Cloudflare API token**: dashboard → My Profile → API Tokens → Create Token → template **Edit Cloudflare Workers** (add D1 Edit, Queues Edit, Workers KV Edit, Hyperdrive Read if asked) → copy it.
2. **Secrets** (Settings → Secrets and variables → Actions → New repository secret): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ANTHROPIC_API_KEY` (a key for evals only, with a spend limit), `EVAL_EMAIL`, `EVAL_PASSWORD`. Optional: `STAGING_TEST_DATABASE_URL`.
3. **Variable** (same page, Variables tab): `EVAL_MCP_URL` = the staging `/mcp` URL above.
4. **Environments** (Settings → Environments): `staging` (no rules) and `production` with **Required reviewers** = me.
5. The `wrangler.jsonc` KV ids must be committed (ids are not secrets).

Each push to `main` that touches step 18 runs the evals once (about $1 with Opus).

CI result (run on commit `fdf6f37`, push to `main`, 2026-12-12): `test` ✅ (322 tests, architecture check, type-check), `deploy-staging` ✅, `cross-tenant-staging` ✅ (skipped with a warning: no `STAGING_TEST_DATABASE_URL`), `evals-staging` ❌ **the gate blocked the release**: choice-only 26/30 = 87% (needs 90%), connector 9/9. So `deploy-production` was never offered for approval, which is exactly what the gate is for. Production stays on the version I deployed and rolled back to by hand (`a2a88ac6…`), the same code. I re-ran the failed job once (attempt 2, 2026-12-12 19:06 UTC): choice-only **25/30 = 83%**, connector 9/9, gate failed again. Misses in attempt 2: E13, E18, E28 (the model reads first: `get_report_status`, `get_company_settings`, `view_draft`, the same three as step 17), plus E22 (answered without a tool) and E26 (`view_draft` first). The model's choice varies between runs (27/30 in step 17, 26 and 25 now). After two failed attempts I decided not to spend more API credit (about $2.80 in total for these two runs). The fix belongs in the tool descriptions (E13, E18, E26, E28: say when to act directly instead of reading first), through the pipeline, not in lowering the bar. Results: the `eval-results-fdf6f37…` artifact of the run.

## Tests

`npm test` builds the widgets, then runs **322 tests** in 27 files inside the Workers runtime. Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. `npm run check:architecture` is separate (CI runs both).

Last passed: all 322 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-12. Not yet in GitHub Actions or on Neon.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 13 | The seventeen migrations, the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (29 tools). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the data matrix with every table and every tool, and the query check. |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 26 | A shared and a dedicated company, every tool both ways, guessed ids, resources and keys, drafts, imports, reports, tasks and events. |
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
| `test/security/tokens.test.ts` | 13 | Step 16: token audience, expiry, issuer, tampering, scopes. |
| `test/security/confirmations.test.ts` | 9 | Step 16: sealed confirmations, replays, expiry, the two-call fallback. |
| `test/security/injection.test.ts` | 6 | Step 16: prompt injection through CSV cells and names. |
| `test/security/validation.test.ts` | 2 | Step 16: every input has limits; oversized input refused. |
| `test/security/audit-limits-secrets.test.ts` | 8 | Step 16: audit outcomes, rate limits, no secrets in source or logs. |
| `test/security/authority.test.ts` | 2 | Step 16: removal and demotion mid-run. |
| `test/observability/observability.test.ts` | 11 | Step 17: one `tool_call` log line per call, no personal data, custom spans. |
| `test/evals/eval-set.test.ts` | 8 | Step 17: the eval set against the real `tools/list`, and the scoring. |
| `test/evals/eval-token.test.ts` | 2 | Step 17: the evals' read-only sign-in. |
| `test/architecture/boundaries.test.ts` | 2 | Step 17, rule R8: no tool input takes a company or user id. |
| `test/environments/environments.test.ts` | 6 | **Step 18.** Two Workers with their own URLs; staging has every binding production has; no KV, Hyperdrive config, queue, Workflow or rate-limit counter is shared; queue and Workflow names carry their own Worker's name; staging's queues reach the same consumers; only the D1 sign-in database is shared, on purpose. |

## Release and practice rollback

(fill in after doing it, see RELEASE.md)

| | |
| --- | --- |
| Version deployed | 1.0.0, `npm run deploy:production` at 18:18 UTC 2026-12-12 → `f5ebcc62-1ec5-4da7-8203-1d0e01e6818b` |
| Previous version id | `a2a88ac6-ef0b-4849-9035-1fea51cd456a` (the version made by the corrected `BETTER_AUTH_SECRET`, 18:02 UTC) |
| New version id | `f5ebcc62-1ec5-4da7-8203-1d0e01e6818b` |
| Rollback command and time taken | `npx wrangler rollback` with message "want to go back to the previous dpeloyment", 18:24:42 UTC: `a2a88ac6…` serves 100% again, live within seconds (`npx wrangler deployments list`). |
| Check that the old version answered | ChatGPT, "Which companies am I in?" at 23:26 PKT: answered (Rehman Ali's company, admin, shared). [chatgpt-after-rollback.png](chatgpt-after-rollback.png) |
| Logs and traces after the release | Observability: `tool_call` `list_my_companies`, `outcome: "ok"`, 7 ms, `scriptVersion` `a2a88ac6…` (the rolled-back version), client `https://chatgpt.com/oauth/client.json`, with a trace id. [rollback-log.png](rollback-log.png) |

Lesson: the very first version (`6126b3fa…`) was made before the secrets were set, and the next two had the wrong `BETTER_AUTH_SECRET`; rolling back to any of them would have broken sign-in. A rollback restores a version's code AND its secrets, so pick a version known to work.

## Cross-client test plan results

[TEST-PLAN.md](TEST-PLAN.md) on production, signed in as Rehman (dedicated company). Because of my Claude limit, ChatGPT runs the plan; Claude gets one or two rows.

| Host | Rows run | Passed | Notes |
| --- | --- | --- | --- |
| ChatGPT | 1, 2, 3 (rehman.sixteen@example.com) | 3/3 | Connected after the secret fix. Rehman Ali's company is **shared** tier here and has no sales yet, so the chart and the category answer show empty results (correct for no data). Screenshots `chatgpt-companies.png`, `chatgpt.png`, `chatgpt-question.png`. |
| Claude Desktop | 1 (rehman.sixteen@example.com) | 1/1 | `claude.png`. |
| claude.ai | not tested (quota) | | |

Screenshots: `chatgpt.png`, `claude.png`.
