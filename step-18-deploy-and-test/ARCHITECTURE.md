# Architecture: Stockroom sales MCP server (step 17)

When coding agents write most of the changes, nobody reads every line. So this file names the few **boundaries** every change must stay inside, and `scripts/check-architecture.sh` fails any change that crosses one (book lesson [15.10 Architecture is the control](https://agentfactory.panaversity.org/building-ai-workers/code-review/architecture-is-the-control/)). CI runs the check on every push, next to the tests.

> **Status: proposed by Claude from what the code does today, decided by Naimal on 2026-12-12 (all nine rules kept).** Each rule below has a "Decision" line. Change a rule only in its own commit, never in the same commit as the code it governs: an agent may *propose* a rule change, but a rule bent to fit new code is no rule.

## The shape of the server

```
AI app (Claude, ChatGPT)
   │  OAuth token (Better Auth, D1)
   ▼
src/index.ts        /mcp: token → tenant context → one McpServer per request
   │                every tool registered through ONE wrapper: scope check,
   │                audit row, log line, trace span (src/scopes.ts, src/audit.ts,
   │                src/observability.ts)
   ├─ src/tenant.ts  who and which company (from the verified token only);
   │                 tenantKey() and tenantObjectName() build every key and name
   ├─ src/db.ts      the tenant router: the ONLY door to Neon (forTenant)
   ├─ Durable Objects (user-state.ts, event-hub.ts), named by tenantObjectName
   ├─ Queues (import-consumer.ts, event-consumer.ts), carrying the tenant envelope
   └─ Workflow (report-workflow.ts), re-checking the person before each write
```

## The rules

| Rule | What it says | Why | Checked by |
| --- | --- | --- | --- |
| **R1** | Only `src/db.ts` imports the database driver (`pg`). Tools, resources, widgets, consumers and Durable Objects reach Neon only through `forTenant()`. | One door means row-level security and the company are set the same way on every query. A tool with its own driver import could skip both. | `check-architecture.sh` |
| **R2** | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) or sets the tenant (`set_config('app.tenant_id', …)`). A `SAVEPOINT` inside the router's transaction is allowed. | The tenant is set per transaction, with `true` (local), in one helper. A second place that sets it is a second place to get it wrong. | `check-architecture.sh` |
| **R3** | Durable Object stubs are made only with `getByName(tenantObjectName(…))`. No `idFromName`, `idFromString` or `newUniqueId` on raw strings. | Object names start with the verified company (and user), so no input can point at another company's object. | `check-architecture.sh` |
| **R4** | KV keys and object names start with the company only through `src/tenant.ts` (`tenantKey`, `tenantObjectName`); only `src/settings.ts` touches the `CONFIG` KV namespace. | No shared cache entry between companies. | `check-architecture.sh` |
| **R5** | Secrets are read from `env` in one place each: `BETTER_AUTH_SECRET` in `src/auth.ts`, `REQUEST_STATE_SECRET` in `src/index.ts` (handed to the confirmation codec). | A secret read in many places is a secret logged in one of them. | `check-architecture.sh` |
| **R6** | `src/` imports nothing from `scripts/`, `test/` or `widgets/`; `widgets/` import no Worker code (only the built `src/widgets.generated.ts`, for the preview page). | The Worker bundle holds only Worker code; a widget runs in the client's sandbox and must not carry server code. | `check-architecture.sh` |
| **R7** | Only `src/observability.ts` opens custom trace spans and writes the tool-call log line. | One place decides what goes into logs and traces, so personal data stays out of both. | `check-architecture.sh` |
| **R8** | No tool's input schema has a company, tenant or user id field. The company and user come only from the verified token. | AGENTS.md, multi-tenancy: no tool ever takes a company or user id. | `test/architecture/boundaries.test.ts` (asks the server's `tools/list`) |
| **R9** | Row-level security is forced on every business table, and the app role can't bypass it. | The third guard: even a bug in the tool or the scope check can't read another company's rows. | `test/isolation.test.ts`, `test/tenancy/cross-tenant.test.ts` |

**Decisions (Naimal):**

- R1: keep
- R2: keep. Note: the first version of this rule also caught `ROLLBACK TO SAVEPOINT` in `src/imports.ts`, which is inside the router's transaction. Claude proposed narrowing the rule (above) rather than changing the code.
- R3: keep
- R4: keep
- R5: keep
- R6: keep
- R7: keep
- R8: keep
- R9: keep

## What the check cannot catch

A text search is not a compiler. It misses a forbidden thing written another way (a dynamic `import("p" + "g")`, a re-export, `env["BETTER_" + "AUTH_SECRET"]`), code inside a multi-line string, and anything about behaviour. That is why R8 and R9 are tests, and why the check's top comment lists its blind spots. Treat it as a tripwire for the common mistake, with the tests as the other half.

## How to change a rule

1. Write why in one paragraph, in its own commit that changes only this file and the check.
2. Review that commit on its own (GitHub Desktop shows just those two files).
3. Only then commit the code that needed the new rule.
