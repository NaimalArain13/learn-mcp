# Release checklist (step 18)

Use this for every production release of `learn-mcp-step-18`. CI does steps 2 to 4 for you on a push to `main`; this page is what you check and what to do when something goes wrong.

## 1. Before the release

- [ ] **Version.** Bump `version` in `package.json` (semver: patch = fix, minor = new tool or field, major = a change that breaks a client, such as a renamed field or tool). Use the same number in the server's `name`/`version` in `src/index.ts`.
- [ ] **Changelog.** Add a line under "Changelog" below: version, date, what changed for users, anything a client must do (reconnect, new scope).
- [ ] **Breaking changes.** A renamed or removed field or tool keeps the old one for one release and says so in the changelog (practice question 6).
- [ ] **Migrations only add.** A Neon migration never drops or renames in the same release that stops using it. Run `npm run db:migrate:all:staging` first, then `npm run db:migrate:all:production`.
- [ ] **Secrets.** Any new secret exists in both environments: `npx wrangler secret list --env staging` and `npx wrangler secret list`.

## 2. CI (automatic on a push to `main`)

- [ ] **test** job green: architecture check, type-check, every test (cross-tenant suite and environment checks included).
- [ ] **deploy-staging** green.
- [ ] **cross-tenant-staging** green (or the warning that it isn't set up yet).
- [ ] **evals-staging** green: both parts at 90% or more (step 17 accepted 27/30 and 9/9). Download the `eval-results-…` artifact if it fails.

## 3. Check staging by hand (10 minutes)

- [ ] ChatGPT, signed in as Rehman: rows 1, 2, 4, 7 and 11 of [TEST-PLAN.md](TEST-PLAN.md) against the **staging** URL.
- [ ] Logs for `learn-mcp-step-18-staging` show those calls with `outcome: "ok"`.

## 4. Approve production

- [ ] In GitHub: Actions → the run → **Review deployments** → `production` → **Approve and deploy**.

**Gradual rollout (for a risky change, by hand instead of the CI deploy):**

```bash
npm run release:upload                          # uploads a NEW version, serves 0% of traffic
npx wrangler versions list                      # note the new and the current version ids
npx wrangler versions deploy <new>@10% <current>@90% -y   # 10% of requests get the new one
# watch for 15 minutes (section 5), then
npx wrangler versions deploy <new>@100% -y
npm run release:status                          # which versions serve how much
```

A release that adds a Durable Object class or changes `migrations` in `wrangler.jsonc` can't be rolled out gradually: deploy it with `npm run deploy:production`.

## 5. Watch after the release (first hour)

Workers & Pages → `learn-mcp-step-18` → **Observability** and **Metrics** ([OBSERVABILITY.md](OBSERVABILITY.md)):

- [ ] **Error rate**: `tool_call` lines with `outcome` not `ok`, by `error_type`. More than a few `exception` or `database` errors after the release = roll back.
- [ ] **Duration**: tool calls clearly slower than before the release.
- [ ] **Traces**: open one slow call and see which span (`db transaction`, `queue send`, `workflow ...`) grew.
- [ ] **Background work**: queues (Queues → `learn-mcp-step-18-*`) not piling up in the dead-letter queues; Workflow runs not failing.
- [ ] One prompt in ChatGPT on production (TEST-PLAN.md row 2).

## 6. Roll back

If anything above looks wrong, roll back **first** and fix later through the pipeline (practice question 3):

```bash
npx wrangler rollback                 # back to the previous version (asks for a reason)
npx wrangler rollback <version-id> -m "why"   # or a chosen version
npx wrangler deployments list         # confirm what is live now
```

A rollback changes **code and config**, not data: a Neon migration, a KV value, a queued message or a Durable Object's storage stays as the new version left it. That is why migrations only add (section 1). Secrets are not rolled back either.

## Practice rollback (done once for step 18)

Record it in NOTES.md, "Release": the two version ids, the command, the time it took, and the check that the old version answered.

## Changelog

| Version | Date | What changed | Clients must |
| --- | --- | --- | --- |
| 1.0.0 | 2026-12-12 | Step 18: staging and production environments, CI/CD with an eval gate. Same 29 tools as step 17. | Add the new connector URL |
