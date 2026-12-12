# Step 15 notes: Events

**Live server:** `https://learn-mcp-step-15.naimal-mcp.workers.dev/mcp` (deployed 2026-12-09)

## What this step adds

- **Two business events**, for the caller's company only (the company comes from the token, never from params):

  | Event | When | Payload (small on purpose) | Subscription arguments |
  | --- | --- | --- | --- |
  | `order.created` | `create_order` or `submit_draft` saves a new order | `order_ref`, `total`, `customer_name`, `ordered_on` | `min_total` (optional): only orders worth at least this |
  | `sales.threshold_reached` | a month's sales reach the company's `sales_threshold` setting (0 = off) | `month`, `total`, `threshold` | none |

  No email, city or order lines in a payload: a model that wants them calls `get_order`, which checks who is asking. The customer name is still someone else's text, so `list_recent_events` quotes the data as data.
- **The transactional outbox (migration `016_event_outbox.sql`).** `create_order` writes its events into `event_outbox` in the **same transaction** as the order, still under the company's order-numbering lock. A rolled-back order writes no event; a committed one always has its event, even if the queue message sent after the commit is lost. Because the lock is held until commit, a company's events commit in `seq` order, so a cursor never skips one. The table has row-level security like every business table, and the connector may not delete from it.
- **Once per month and threshold.** `sales.threshold_reached` has a `dedupe_key` (`sales.threshold_reached:<YYYY-MM>:<threshold>`) with a unique index, so the 2nd, 3rd... order that month writes nothing. That key is "the last threshold sent", stored where the decision is made, in the same transaction. If an admin changes the threshold, the new one can fire once too.
- **The Events extension (`io.modelcontextprotocol/events`, Beta, spec 2026-07-28)**, registered by hand like Tasks in step 14 (`src/event-methods.ts`), and declared in `server/discover`:
  - `events/list`: the two types with their argument and payload JSON Schemas (from the Zod schemas) and `delivery: ["poll", "webhook"]`.
  - `events/poll`: reads the outbox straight away. `cursor: null` = start from now. Returns `events`, `cursor`, `truncated`, `hasMore`, `nextPollMs` (30 s). Replay goes back at most 30 days (or `maxAgeMs`), with `truncated: true` if events were skipped.
  - `events/subscribe` / `events/unsubscribe`: webhooks (below).
  - `events/stream` (push): **not offered**, answered with `Unsupported` (-32026). Push needs one long-lived open request per subscriber, and this server is a stateless Worker. The spec makes no mode mandatory.
  - Errors use the spec's codes: `NotFound` -32023, `Unsupported` -32026, `ResourceExhausted` -32025, `CallbackEndpointError` -32027, `InvalidParams` -32602. An `events/*` request whose `Mcp-Name` header isn't the event name gets 400 `HeaderMismatch` (-32020); the SDK doesn't check this for `events/*`, so `serveMcp` does.
- **Webhooks, through a queue.** After the commit, `create_order` puts one small message on the new **`learn-mcp-step-15-events`** queue ("look for new events in company X") and answers. The queue consumer (`src/event-consumer.ts`) reads the new events from the company's own database and hands them to the company's **`EventHub` Durable Object** (`src/event-hub.ts`), which POSTs them. A slow webhook never slows `create_order`.
  - Every delivery is signed the Standard Webhooks way (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<HMAC-SHA256>`, plus `X-MCP-Subscription-Id`), with the **client's** `whsec_` secret.
  - Before anything is delivered, the endpoint must echo a signed **challenge** (so nobody can subscribe someone else's URL and flood it).
  - Each subscription keeps a **watermark** (the last event its endpoint accepted). An accepted event is never POSTed to it again; a failed one is retried with the **same `webhook-id`** (10 s, 20 s, 40 s... through the queue), and given up after 5 attempts or 15 minutes (it is still in the outbox, so poll and `list_recent_events` still have it).
  - The subscription id is derived from (company, person, url, event, arguments), so subscribing again is a refresh, and two people (or companies) with the same URL get two subscriptions. TTL: 1 hour by default, at most a day, at least a minute.
  - **Authority at run time:** before each delivery round the object checks every subscriber's membership in D1 **now**. A removed member gets a signed `terminated` envelope (-32024 Forbidden) and their subscription is deleted.
  - The object wakes every 5 minutes while it has subscriptions, drops expired ones and asks for a publish, which catches an event whose queue message was lost.
- **I check every webhook address myself** (`src/webhooks.ts`), not relying on Cloudflare to block internal addresses: https only, port 443, no `user:password@`, no `localhost`/`*.local`/`*.internal`/single-label names, IP literals must be public (the IANA special-purpose ranges for IPv4 and IPv6 are refused, including `169.254.169.254` and IPv4-mapped IPv6), and the name is resolved over DNS-over-HTTPS and **every** address must be public. The check runs at subscribe **and again before every delivery** (DNS rebinding), and redirects are never followed. One limit: a Worker's `fetch()` resolves the name again itself, so it can't connect to the exact address I checked; Cloudflare's own block on private destinations is the second layer there.
- **`list_recent_events`** (read-only, any member): the fallback tool for clients without the extension. The company's events, newest first, filter by name, up to 30 days back. Each event comes with **next steps the server suggests** (built from ids and the month, never from payload text): `get_order` for a new order; for a threshold month, `generate_sales_report` for that month (a report task, step 14) or `get_sales_summary` by product (the sales chart widget, step 9). Now **30 tools**.
- **Envelope:** each outbox row carries `org_id`, `caused_by` (user) and `request_id`; each queue message carries `{ orgId, userId, requestId }`. The publisher runs as the server's own service identity: it only reads the company's events and sends them to subscribers whose membership it has just checked. It never acts with the rights of the person in the envelope.

## Where subscriptions and threshold state live (the trade-off)

- **Threshold state:** in Neon, as the outbox's unique `dedupe_key`, not in a Durable Object. The "already sent?" check and the event write are then one transaction with the order, so two orders at the same moment can't both send it, and a rolled-back order can't mark it sent.
- **Poll subscriptions:** nowhere. The client brings name, arguments and cursor on every poll (the spec's "client owns the state").
- **Webhook subscriptions:** one **EventHub object per company** (`org:<orgId>`, from `tenantObjectName(tenant, "company")`), not each user's `UserState`. Both events are company-wide: per user, the publisher would have to find and wake every member's object for every event; per company, it asks one object, which has the whole list. The cost is that this one object holds every member's subscriptions, so no method takes a subscription id: unsubscribe is matched on (person from the token, url, event, arguments), and a subscription is keyed by its owner.

## Example flow: an event leads to a task and a widget

1. An order takes June's sales past the threshold. `sales.threshold_reached` is written with the order.
2. ChatGPT (webhook) gets it pushed; Claude (no Events yet) sees it when the user asks "anything new?" and the model calls `list_recent_events`.
3. The event's `follow_up` suggests `generate_sales_report { from_month: "2025-06", to_month: "2025-06" }`: the model starts a report task (step 14), with its TaskStatus widget, or calls `get_sales_summary` by product, which shows the sales chart (step 9).
4. Receiving the event gives no right to do anything: the report tool checks the user and company again, like any call.

## Setup (in WSL, in `step-15-events/`)

**Shared resources (set up 2026-12-09).** The free plan is full (D1 10/10, Hyperdrive 10/10, Neon branches 10/10), and every step stays live until step 21. So step 15 makes **no D1, no Neon branch and no Hyperdrive config**:

- **D1: step 13's** (`learn-mcp-step-13-auth`), like step 14. Same accounts and company ids. **`BETTER_AUTH_SECRET` must be step 13's.**
- **Shared database: step 08's** `neondb` (+ its `HYPERDRIVE` config). **Enterprise database: step 11's** `stockroom_enterprise` (+ its `TENANT_DB_ENTERPRISE` config). Neither has been shared yet (step 12 used 11/09, 13 used 10/08, 14 used 09/07). Steps 08 and 11 never read the new tables, and step 15's migrations (up to 016) only add, so they keep working.
- Step 15 still gets its own KV (`learn-mcp-step-15-config`), its own queues (`learn-mcp-step-15-order-imports`, `-dlq`, and the new `learn-mcp-step-15-events`, `-events-dlq`), its own Workflow (`learn-mcp-step-15-sales-report`) and the new `EventHub` Durable Object class (made by deploy).

1. `npm install`
2. `npm run setup:step -- --dry-run --share-d1=13 --share-shared=08 --share-enterprise=11`, then read the plan: no branch, no D1, no Hyperdrive, KV and **four** queues to create, migrations on step 08's `neondb` and step 11's `stockroom_enterprise`.
3. The same command without `--dry-run`, then `y`.
4. **`.dev.vars`:** a copy of step 14's (same `step-08-dev` strings, same secret).
5. `npm test`
6. `npx wrangler secret put BETTER_AUTH_SECRET` with **step 13's value**, then `npm run deploy`.
7. Connect in Claude and ChatGPT with the step 13 accounts, and seed both companies into step 15's databases (shared company into step 08's `neondb`, dedicated one into step 11's `stockroom_enterprise`; the dedicated company's `tenant` row is already in the shared D1).
8. To see a threshold event: `update_company_settings` with a `sales_threshold` just above this month's sales, then create an order.

## Client support

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-09): **Claude** (web, Desktop, Code): no Events support listed. **ChatGPT**: Events by **webhook** only. So in Claude the events come through `list_recent_events`; ChatGPT may subscribe by webhook (this server offers it), otherwise it uses the tool too.

| Client | What I saw |
| --- | --- |
| Claude | 2026-12-12, Ali Raza's company (shared tier). SR-10601 (PKR 6,270), then "Anything new?": `list_recent_events` showed one `order.created`, with `get_order` as the next step. Set the threshold to PKR 10,000 (from 0), then SR-10602 (PKR 15,675): December reached 21,945, so `sales.threshold_reached` came once. SR-10603 added another `order.created` but **no second threshold event**. Claude has no Events extension, so everything came through the tool. |
| ChatGPT | 2026-12-12, Rehman's company (dedicated tier). SR-10601 (PKR 6,270), "Anything new?" showed the new order, threshold set to PKR 6,271, then SR-10602 (PKR 15,675): the sales chart marked December above the threshold. ChatGPT read events through `list_recent_events`; it did not subscribe by webhook. |

**Tenant isolation seen in the clients:** in Claude (Ali's company) I asked for the threshold I had just set in ChatGPT: it said PKR 0, with no December orders or events. That's correct, because the threshold and the orders were in Rehman's company.

**Screenshots:** `claude.png` (three orders, the threshold event only once), `claude-order-events.png` (first order and its event), `claude-threshold.png` (threshold set, second order). `chatgpt.png` (Anything new? after the first order), `chatgpt-order.png`, `chatgpt-threshold-set.png`, `chatgpt-second-order.png`, `chatgpt-threshold-reached.png`.

## Prompts to try

| Prompt | Expected |
| --- | --- |
| "Create an order for Karachi Foods: 2 Cooking Oil 5L." then "Anything new in my company?" | `list_recent_events`: the `order.created` event for that SR- number, with `get_order` as the next step |
| "Set our monthly sales threshold to <just above this month's sales>." then create an order | `list_recent_events` shows `sales.threshold_reached` once; a further order doesn't add a second |
| "We hit the target, what next?" | the model offers `generate_sales_report` for the month (a task) or the sales chart |

## Tests

`npm test` builds the widgets, then runs **256 tests** in 16 files inside the Workers runtime (offline test embedder; webhook receivers and DNS answers are faked by replacing `fetch` in the test, so no network). Each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both and drops them at the end. The events queue is the real local queue: the webhook tests wait for the consumer to deliver.

Last passed: all 256 in Claude's cloud copy (local Postgres 16 with pgvector), 2026-12-09. On my Neon `step-08-dev` branch (WSL), 2026-12-09: the full run passed 252 of 256 (46 minutes); the 4 failures were database timeouts ("The sales database didn't answer just now") in `isolation.test.ts`, `tenancy/cross-tenant.test.ts` and `widgets/widgets.test.ts`, and a rerun of those 3 files passed 55 of 55.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (steps 04 to 07). |
| `test/sales.test.ts` | 16 | The sixteen migrations (016 adds the event outbox), the 1NF to 3NF data, the read-only tools, and which tools are read-only or destructive (now 30 tools: `list_recent_events` is read-only). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog, the data matrix with every table (now `event_outbox`: B can't read, change, delete or insert A's events) and every tool (now `list_recent_events`), and the query check (now every events read: head, poll, publisher, recent). |
| `test/tenancy/context.test.ts` | 11 | Tenant context, tenant keys and object names, the envelope and the router (step 07). |
| `test/tenancy/cross-tenant.test.ts` | 26 | A shared and a dedicated company, every tool both ways, resources and keys, drafts, imports, reports, tasks, plus **step 15**: each company's events are stored only in its own tier's database, and poll (with its own cursor, the other's cursor, or from the very start) and `list_recent_events` show only its own; both companies subscribe the SAME webhook URL and get two subscriptions, and each receives only its own company's events, and one can't unsubscribe the other's. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (step 07). |
| `test/search/policies.test.ts` | 22 | Search by meaning (step 08). |
| `test/widgets/widgets.test.ts` | 15 | The MCP Apps widgets (step 09). |
| `test/widgets/views.test.tsx` | 13 | The screens rendered with sample results (steps 09 and 14). |
| `test/skills/skills.test.ts` | 13 | Skills over MCP (step 10); the server now declares Events next to Skills, MCP Apps and Tasks. |
| `test/state/user-state.test.ts` | 13 | Drafts and the rate limit (step 11). |
| `test/queues/imports.test.ts` | 13 | Bulk imports through the queue (step 12). |
| `test/workflows/reports.test.ts` | 12 | Year-end reports as a Workflow (step 13). |
| `test/tasks/report-tasks.test.ts` | 18 | Reports as MCP tasks (step 14). |
| `test/events/events.test.ts` | 24 | **Step 15.** **Pieces:** cursors hold only a position; `whsec_` secrets of 24 to 64 bytes only; the signature matches Standard Webhooks (checked with `node:crypto`); public vs private/special IPv4 and IPv6; callback URLs that aren't public https are refused. **Outbox:** `create_order` writes `order.created` with only id, total, name and date (no email) and who caused it; a rolled-back order and a refused one write nothing; `sales.threshold_reached` fires once per month and threshold, again for a new threshold, never when the threshold is 0; a submitted draft writes one event. **Extension:** declared in `server/discover`; `events/list` with schemas and modes; NotFound, InvalidParams (bad or extra arguments, a forged cursor), Unsupported for push; a wrong `Mcp-Name` is 400 HeaderMismatch. **Poll:** starts from now; each event once per cursor; a repeated delivery has the **same eventId** (so a client drops the copy); `min_total` filter; paging with `maxEvents`/`hasMore`; `truncated` when the cursor is older than `maxAgeMs`. **list_recent_events:** newest first, follow-ups (`get_order`, `generate_sales_report`, `get_sales_summary`), and the suggested report really runs; an injection-looking customer name stays quoted data. **Webhooks:** non-public addresses and bad secrets refused before any contact; a name that resolves to a private address refused; an endpoint that doesn't echo the challenge gets nothing; a signed delivery arrives **through the real queue** after `create_order` answered, with the same eventId as poll; publishing again sends nothing (duplicate ignored); refresh keeps the id; unsubscribe; a failed delivery is retried with the same `webhook-id` while a healthy subscription gets the event exactly once; a removed member's subscription is terminated with a signed envelope and gets no more events; a name that later points at a private address (DNS rebinding) gets nothing. |

**Planted bugs** (each undone after, events file only):

| Bug | What failed |
| --- | --- |
| The hub no longer re-checks a subscriber's membership before delivering | 1 test: the removed member's subscription wasn't terminated |
| The hub ignores each subscription's watermark | 1 test: the healthy subscription got the same event again on every publish |
| No address check at delivery time (only at subscribe) | 3 tests: private addresses and the DNS-rebinding name were contacted |
| The threshold event written without its dedupe key | 1 test: the threshold fired on every later order that month |

## Practice questions

(Not answered yet.)
