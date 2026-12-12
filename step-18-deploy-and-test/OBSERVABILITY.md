# Observability: where to look when something breaks (step 17)

Three tools, three questions:

| Question | Look at | Where in the Cloudflare dashboard |
| --- | --- | --- |
| *What happened to this one call?* | **Logs**: one JSON line per tool call | Workers & Pages → `learn-mcp-step-18` (or `learn-mcp-step-18-staging`) → **Observability** → Events (or **Logs**) |
| *Where did the time go?* | **Traces**: one trace per request, with a span per tool, database transaction, queue send and Workflow call | Same page → **Traces** |
| *Is it getting worse?* | **Metrics**: requests, errors, CPU time, duration | Workers & Pages → `learn-mcp-step-18` (or `learn-mcp-step-18-staging`) → **Metrics** |

Logs and traces are switched on in `wrangler.jsonc` (`observability`, with `logs` and `traces` both enabled and sampling at 1, every request). Lower `head_sampling_rate` if traffic grows: the free plan has a daily limit on stored events.

## The tool-call log line

Every tool call writes exactly one line (`src/observability.ts`, `logToolCall`):

```json
{"event":"tool_call","tool":"list_orders","org":"<org id>","user":"<user id>","client":"https://claude.ai/...","request_id":"<uuid>","tier":"shared","outcome":"ok","error_type":null,"duration_ms":182}
```

| Field | Meaning |
| --- | --- |
| `outcome` | `ok`, `error`, `refused` (a 403 for the role, a failed confirmation) or `confirm` (asked the person to confirm) |
| `error_type` | Why an error happened: `database`, `rate_limit`, `durable_object`, `queue`, `workflow`, `ai`, `refused`, `tool_error` (a clear, recoverable answer like "not found") or `exception` (the tool threw: a bug) |
| `request_id` | The same id is in the audit row (`list_audit_log`), on the trace (`stockroom.request_id`), and in the tenant envelope of any queue message or Workflow run the call started |

**Never in a log line or a span:** tokens, secrets, passwords, tool arguments, results, customer names or emails. Only ids and the shape of the outcome. `test/observability/observability.test.ts` and `test/security/audit-limits-secrets.test.ts` check this.

Useful searches (Observability → Events, Query builder):

- every error for one company: `event = tool_call` and `org = <id>` and `outcome = error`
- what kind of errors: group by `error_type`
- slowest tools: `event = tool_call`, group by `tool`, P95 of `duration_ms`
- one call end to end: `request_id = <id>` (then open its trace)

## The spans in a trace

| Span | Opened in | Attributes |
| --- | --- | --- |
| `tool <name>` | the tool wrapper in `src/index.ts` | `mcp.tool.name`, `stockroom.org`, `stockroom.request_id`, `stockroom.tier`, `stockroom.outcome`, `stockroom.error_type` |
| `db transaction` | `forTenant()` in `src/db.ts` | `db.system.name`, `stockroom.database` (which Hyperdrive binding) |
| `queue send` | `bulk_import_orders`, `requestPublish` (events) | `messaging.destination.name`, batch size |
| `queue consume` | the import queue consumer | `messaging.destination.name`, delivery attempt, `stockroom.request_id` |
| `workflow create` / `send_event` / `status` | the report tools | `workflow.instance_id` (the report id) |

Cloudflare adds its own spans inside these (the `fetch`, Durable Object and Hyperdrive calls). A queue consumer and a Workflow run start **new** traces: follow them with the `request_id` (queue) or the report id (Workflow: dashboard → Workflows → `learn-mcp-step-17-sales-report` → the instance).

## When a client reports a problem

1. Ask for the time and what they asked. Find the call: `event = tool_call`, the tool, around that time, their `org`.
2. `outcome` and `error_type` say what kind of failure it was:
   - `database`: open the trace. A long `db transaction` span with little inside is the wait for a connection (Neon waking up, Hyperdrive). Check the Neon branch isn't suspended and Hyperdrive is healthy.
   - `rate_limit`: the person made over 20 changes a minute (step 11). Expected.
   - `refused`: a member called an admin tool, or a confirmation was wrong or expired. Check their role (`list_company_members`).
   - `exception`: a bug. The Worker's own error log (same page, level error) has the stack.
   - `queue` / `workflow`: the background part didn't start. Check Queues or Workflows in the dashboard.
3. For "it said done, but nothing was saved": search the `request_id`, then follow the queue message or Workflow instance it started.
4. `list_audit_log` (admin tool) shows the same calls from the company's side, without needing the dashboard.

## Metrics

Workers & Pages → `learn-mcp-step-18` (or `learn-mcp-step-18-staging`) → Metrics shows requests, errors (by status), CPU time and wall time, with no code. A jump in errors with no deploy usually means a dependency (Neon, Workers AI) is down; a jump right after a deploy means the deploy. Roll back with `npx wrangler rollback` while you look.
