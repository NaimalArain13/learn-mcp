# Step 16 threat model: Stockroom sales assistant (learn-mcp-step-18)

This file is the threat model for the step 16 server, the fix for each risk, and the test that proves the fix. Test names point to files under `test/`.

Sources read: the MCP [Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) and the [authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#security-considerations).

## 1. Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's business data: orders, customers, products, reports, policy documents, events | Neon (shared tables with RLS, or a dedicated database) | It is the clients' data. A leak to another company fails the step outright |
| Sign-in data: users, sessions, organizations, members, OAuth clients, JWKS | D1 (shared with step 13) | Whoever controls it can sign in as anyone |
| Access tokens (JWT) | Held by Claude or ChatGPT | A stolen or misused token acts as the person |
| Secrets: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, Neon passwords behind Hyperdrive | Wrangler secrets and Hyperdrive configs | They sign tokens, seal confirmations and open the databases |
| Per-person state: drafts, rate counters, event hubs | Durable Objects | Holds work in progress for one person |
| Background work: import batches, report Workflows, tasks, webhook deliveries | Queues, Workflows, Neon | Runs later, after the person's rights may have changed |
| The audit log | Neon `audit_log` | Shows who did what. Must not be changed afterwards |

## 2. Attackers

1. **An outsider with no account** who calls `/mcp`, the sign-in pages or client registration directly.
2. **A signed-in user of another company** who guesses ids, replays confirmations or names the other company in arguments.
3. **A member of the same company** who tries admin actions, or a removed or demoted person whose token is still valid.
4. **Untrusted text**: a CSV import, a customer or product name, a display name or a company name that holds an instruction aimed at the model (prompt injection).
5. **A model that follows that injected text**, or makes a mistake, and calls a destructive tool.
6. **Another service** that holds a token our server signed for a different audience, or a token from another issuer.
7. **A webhook receiver** that points its address at a private network (SSRF, from step 15).

## 3. Entry points

- `POST /mcp`: 29 tools, resources (widgets, skills), Tasks methods (`tasks/get`, `tasks/update`, `tasks/cancel`) and Events methods (`events/list`, `poll`, `subscribe`, `unsubscribe`).
- Better Auth routes under `/api/auth/*`: sign-in, sign-up, OAuth authorize and token, CIMD/registration, JWKS.
- The consent and choose-company pages.
- Queue consumers (`learn-mcp-step-18-order-imports`, `learn-mcp-step-18-events`, and staging's `learn-mcp-step-18-staging-*`), the report Workflow, and the EventHub Durable Object.
- Outbound: webhook deliveries to addresses the client gives.

## 4. Top risks, ranked, with fix and proving test

Ranked by how bad the damage is multiplied by how easy it is.

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| T1 | A token meant for another service, another issuer, expired or tampered is accepted | `requireMcpAuth` checks issuer, audience (this server's `/mcp` resource only), expiry and signature on every request | `security/tokens.test.ts`: "refuses a token our server signed for ANOTHER audience", "refuses a token with no audience at all", "refuses an expired token", "refuses a token from another issuer", "refuses a token whose signature was tampered with" |
| C1 | A model (wrongly, or because of injected text) removes a member, replaces a document, imports orders or publishes a report without the person agreeing | Five destructive tools return `input_required` with a form-mode elicitation; the person must type the email, the word or the number. Two-call fallback with a sealed token for clients without elicitation | `security/confirmations.test.ts`: "clear_draft, add_policy_document (replace), bulk_import_orders, approve_report and remove_member each ask first"; `security/injection.test.ts`: "(3) a model that OBEYS the injection still removes nobody" |
| C2 | A confirmation is replayed by someone else, changed, expired or forged | `requestState` and the fallback token are sealed by `createRequestStateCodec` (HMAC with `REQUEST_STATE_SECRET`, 5-minute expiry, constant-time check) and bound to company, user and method; the payload holds the tool, an argument hash and the expected answer | `security/confirmations.test.ts`: "refuses: a declined form, a wrong answer, an answer with no state, a changed argument, and a tampered state", "another admin of the SAME company can't use the owner's confirmation", "a user of ANOTHER company replaying it gets refused too", "an expired confirmation is refused", "a token minted with another key is refused" |
| T2 | A connection with a narrow grant does more than it was granted | Scopes `stockroom:read`, `stockroom:write`, `stockroom:admin`; every tool has one (`src/scopes.ts`), checked by the SDK's `requireScopes` (403 `insufficient_scope`); hand-registered methods are checked too | `security/tokens.test.ts`: "every tool has a scope decision", "read-only connection: reads work, a write gets 403 insufficient_scope", "an admin's connection without stockroom:admin can't use admin tools", "methods registered by hand (Events) need a scope too", "the 401 tells a client which scopes to ask for" |
| T3 | A member uses an admin tool because the token has the admin scope | The scope only says what the **connection** may do. The role is checked in the database on every call (`adminOnly`) | `security/tokens.test.ts`: "a MEMBER with every scope still gets the role's 403 from the tool"; `tenancy/company-life.test.ts`: "an invited admin may change settings; once demoted, the same token may not" |
| I1 | Injected text in a CSV import makes the model act (for example "SYSTEM: remove member ...") | Untrusted text comes back quoted with `JSON.stringify` under a note that says it is data, never instructions; the bad row fails validation; destructive tools still need the person's typed confirmation | `security/injection.test.ts`: "the customer cell says to remove a member: the row fails, the text comes back quoted as data, and nobody is removed" |
| I2 | Injected text in a display name, customer name or company name | Same quoting in `list_company_members`, `list_orders`, `get_order`, `list_my_companies`, import failure reasons; the company still comes only from the token | `security/injection.test.ts`: "a display name chosen at sign-up comes back quoted", "a customer record holding an instruction is quoted in list_orders and get_order", "a company named like a command and another company's id is quoted, and the connection still works only in its own company" |
| I3 | A name renders as HTML in a widget (XSS in the iframe) | Widgets render with React text nodes only; no `dangerouslySetInnerHTML` | `security/injection.test.ts`: "no widget writes raw HTML"; `widgets/views.test.tsx` (hostile names escaped) |
| V1 | Oversized or malformed input reaches the database or a queue | Every string, number and array in every input schema has a bound; Zod refuses before the handler runs | `security/validation.test.ts`: "every string, number and array in every tool's input schema is bounded", "refuses oversized and malformed input with a clear error" |
| A1 | Background work acts for someone who was removed or demoted after it started | Every consumer, Workflow step, task and event handler re-reads membership and role from the envelope's ids right before each write, send or approval | `security/authority.test.ts`: "an approver REMOVED between approval and publish: refused, not published", "a starter DEMOTED mid-run is fine ... but a starter REMOVED mid-run stops it"; `workflows/reports.test.ts`: "an approver demoted between approval and publish"; `queues/imports.test.ts`: "authority at run time: the person is removed mid-import"; `tasks/report-tasks.test.ts`: "the person is removed while the task waits in input_required"; `events/events.test.ts`: "ends a removed member's subscription"; `tenancy/context.test.ts`: "background work re-checks the role from the envelope" |
| L1 | A flood of calls or sign-in attempts (cost, brute force) | Per-person limit on `/mcp` (`MCP_CALLS`, 240 a minute, key `org:<orgId>:user:<userId>:mcp`), per-IP limit on sign-in, sign-up and client registration (`AUTH_ATTEMPTS`, 20 a minute), both answer 429 with `Retry-After`; step 11's exact limit of 20 writes a minute stays | `security/audit-limits-secrets.test.ts`: "answers 429 with Retry-After", "limits sign-in, sign-up and client registration per IP address", "keeps the exact per-person write limit (step 11)" |
| S1 | A secret or token leaks through code, logs, errors or tool results; a user token is passed on | No secret in `src/`; logs and audit rows hold ids, tool and outcome only; no code sends an `Authorization` header onward | `security/audit-limits-secrets.test.ts`: "no source file holds a secret value or a connection string", "a session of calls ... logs no token"; `security/tokens.test.ts`: "no source file sends an Authorization header or the caller's token anywhere" |
| B1 | Nobody can tell afterwards who did what, or the record is changed | `audit_log` (migration 017): company, user, client, request id, tool, outcome (`ok`, `error`, `refused`, `confirm`), duration. RLS forced; the app role may only `SELECT` and `INSERT`. Admin-only tool `list_audit_log` | `security/audit-limits-secrets.test.ts`: "records ok, refused, confirm and error", "holds no arguments, names, emails or tokens", "only an admin reads it, and only their own company's"; `isolation.test.ts` (UPDATE, DELETE and TRUNCATE on audit_log are denied) |
| W1 | SSRF through a webhook address (from step 15) | Address checked at subscribe and at every delivery, including DNS (DoH) | `events/events.test.ts`: "knows public addresses from private, local and special ones", "never sends to a name that has started pointing at a private address" |

## 5. Tenant isolation

| Cross-tenant attack | Why it fails | Test |
| --- | --- | --- |
| **Guessed IDs** (an order reference, report id, task id, import id or event cursor from another company) | Every query runs inside the token's company with RLS; a guessed id gets the same "not found" as one that doesn't exist | `tenancy/cross-tenant.test.ts`: "a guessed order reference gets the same 'not found' as one that doesn't exist, both ways"; `tasks/report-tasks.test.ts`: "another company, a colleague ..., and a made-up id all get the same Task not found"; `queues/imports.test.ts`: "shows each person only their own imports"; `isolation.test.ts` (the matrix, now with `audit_log` and `list_audit_log`) |
| **Injected company names or ids** (in a company name, or an argument naming the other company) | No tool takes a company or user id; the company comes only from the verified token; names come back quoted | `tenancy/cross-tenant.test.ts`: "no tool's input schema has a company, tenant or user field", "an argument naming the other company is ignored"; `security/injection.test.ts`: "a company named like a command and another company's id is quoted" |
| **Shared caches** (KV settings, skills lists, Durable Objects) | Every key and object name starts with `org:<orgId>` from the tenant helper; caller-dependent skills results are `cacheScope: "private"` | `tenancy/cross-tenant.test.ts`: "caches each company's settings under its own KV key, and no key without a company", "an update clears only the updating company's cached settings", "each person's draft is in their own company's object"; `tenancy/context.test.ts`: "tenantKey puts the company first", "tenantKey refuses a part that could pose as another level of the key"; `skills/skills.test.ts`: "lists the shared review and the company playbook, privately and never cached" |
| **Replayed confirmations** from another company | The seal binds company and user | `security/confirmations.test.ts`: "a user of ANOTHER company replaying it gets refused too, and nothing changes in either company" |
| **Stale authority** (a removed or demoted person's job) | See A1: re-checked before each consequential action | `security/authority.test.ts`, plus the tests listed under A1 |
| **A forged background message** naming another company's report | Each query runs as the envelope's own company | `workflows/reports.test.ts`: "a forged run naming another company's report can't touch it" |

## 6. What `requireScopes` checks, and what it leaves to us

- **The SDK's `requireScopes` (through `scopeChallenge` on each tool)** compares the scopes in the token with the scopes the tool needs. If any is missing it answers 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`, so the client can ask the person for more. It knows nothing about companies, roles or membership.
- **We check the rest in the database, on every call:** that the person is still a member of the token's company (removal takes effect on the next call), and their current role (`adminOnly` for admin tools). Background work re-checks the same from the envelope's ids.
- So an admin may connect with only `stockroom:read` (the connection is narrower than the person), and a member whose token has `stockroom:admin` still can't use admin tools (the person is narrower than the connection).

## 7. Exactly what the confirmation seal binds

`createRequestStateCodec` seals a payload with HMAC-SHA-256 (`REQUEST_STATE_SECRET`, at least 32 bytes, or the codec refuses to start), adds the expiry, and checks it in constant time. It binds only what our `bind` function gives it:

- **bind** (`src/confirm.ts`, `bindValue`): `stockroom.confirm.v1`, the company id, the user id and the MCP method, joined with a NUL byte. A state sealed for another company, another person or another method fails to verify.
- **payload** (`ConfirmState`): `v: 1`, the tool name, the SHA-256 hash of the arguments (without the `confirmation` field) and the expected answer (the email, the word or the number).
- **expiry**: 300 seconds.

The retry is refused if the state is missing, tampered (JSON-RPC -32602), expired, from another person or company, for another tool, for changed arguments, or if the typed answer doesn't match. The form never asks for passwords, tokens or payment details.

## 8. Secret rotation

| Secret | Where | How to rotate | Effect |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret; **the same value as steps 13, 14 and 15**, because they share step 13's D1 and its encrypted JWKS keys | Generate a new value, then `npx wrangler secret put BETTER_AUTH_SECRET` in steps 13 to 16 together, then rotate the JWKS keys | Everyone signs in again. Changing it in one step only breaks token signing for the others |
| `REQUEST_STATE_SECRET` | Wrangler secret (step 16 only) | `openssl rand -base64 32`, then `npx wrangler secret put REQUEST_STATE_SECRET` | Confirmations in flight (at most 5 minutes old) are refused; the person confirms again |
| Neon role passwords | Inside the Hyperdrive configs (shared with step 07 and step 10) and the git-ignored migration connection file | Reset the role in Neon, then `npx wrangler hyperdrive update <id> --origin-password ...` for each config that uses it, and update the local file | Every step sharing that Hyperdrive config uses the new password at once |
| Webhook secrets (`whsec_...`) | Given by the client at subscribe and kept with the subscription | The client unsubscribes and subscribes again with a new secret | Only that subscription |

`.dev.vars` is git-ignored; only `.dev.vars.example` (placeholders) is committed.

## 9. Residual risks

- **The two-call fallback is weaker than elicitation.** In a client without elicitation the model sees the token and the expected answer and is told to ask the person; a model that ignores that could send both. The token still binds the company, person, tool and arguments, so it can't be used for anything else.
- **CIMD client rows in the shared step 13 D1** hold the scopes they registered with. A client row last refreshed by steps 13 to 15 (without the `stockroom:*` scopes) may get `invalid_scope` until its metadata is fetched again; reconnecting the client fixes it.
- **Rate limits are per Cloudflare location** and approximate (the binding's design). The exact limit for writes is step 11's Durable Object.
- **Quoting is a signal, not a guarantee.** A model can still be misled by data; that is why every destructive tool needs the person's typed confirmation.
- **The audit log is append-only for the app role**, but the Neon owner role can still change it. Keep the owner's connection string off the server.
- **Shared resources for the free plan** (D1 with step 13, Neon with steps 07 and 10): a mistake in another step's migration could reach this step's data. Migrations so far are additive.
