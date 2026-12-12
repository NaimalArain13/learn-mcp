// Step 19: the Worker's configuration for the Cloudflare CLI (`cf` 1.x),
// converted from step 18's wrangler.jsonc with `cf migrate` and then tidied
// by hand. `npm run dev` (cf dev), `npm run deploy` (cf deploy) and the tests
// (vitest.config.ts, `config: true`) all read this one file. It is
// TypeScript, so a misspelt binding or option fails the typecheck instead of
// the deploy. See NOTES.md, "Moving to the Cloudflare CLI".
//
// What changed from wrangler.jsonc, besides the spelling (camelCase):
// - bindings live under `env`, made with the bindings.* helpers;
// - queue consumers are `triggers`, and the Durable Object classes and the
//   Workflow are declared under `exports` (no more `migrations` list);
// - "alias" (zod/v4) moved to vite.config.ts, and the "Text" rule for *.md
//   files became `?raw` imports in src/skills.ts;
// - step 18's staging environment is not carried over (see NOTES.md).
import { bindings, defineConfig, exports, triggers } from "cf/config";

/** One Worker per step, so earlier steps stay live while they are graded. */
const NAME = "learn-mcp-step-19";

export default defineConfig({
  worker: {
    name: NAME,
    // The day this step was created (UTC). No nodejs_compat flag is needed:
    // Node.js compatibility is on by default from 2026-08-04 (pg uses it).
    compatibilityDate: "2026-12-12",
    entrypoint: "src/index.ts",

    // Step 17: logs and traces for every request (head sampling 1 = all).
    // Query strings are cut from logged URLs, since an OAuth redirect can
    // carry a code in one. See OBSERVABILITY.md.
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
      logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 1 },
    },

    // Step 12 and 15: this Worker CONSUMES its own queues (the queue()
    // handler in src/index.ts). A queue has ONE consumer, so the names carry
    // the step number: a later step that kept them would take these messages.
    triggers: [
      // Bulk order imports: up to 5 messages (about 250 rows) per batch, at
      // most 3 retries (10 s, 20 s, 40 s...), then the dead-letter queue, and
      // at most 2 batches at once so a big import can't flood Neon.
      triggers.queue({
        name: `${NAME}-order-imports`,
        maxBatchSize: 5,
        maxBatchTimeout: 5,
        maxRetries: 3,
        deadLetterQueue: `${NAME}-order-imports-dlq`,
        maxConcurrency: 2,
      }),
      // Marks the rows of messages that ran out of retries as failed.
      triggers.queue({ name: `${NAME}-order-imports-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 3 }),
      // Step 15: the events publisher (src/event-consumer.ts).
      triggers.queue({
        name: `${NAME}-events`,
        maxBatchSize: 10,
        maxBatchTimeout: 1,
        maxRetries: 5,
        deadLetterQueue: `${NAME}-events-dlq`,
        maxConcurrency: 2,
      }),
      // Only logs what ran out of retries (the hub's sweep tries again).
      triggers.queue({ name: `${NAME}-events-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 1 }),
    ],

    env: {
      // The public address of this Worker: Better Auth's OAuth issuer, and
      // `${BETTER_AUTH_URL}/mcp` is the resource every token is issued for.
      // .dev.vars overrides it locally.
      BETTER_AUTH_URL: bindings.text(`https://${NAME}.naimal-mcp.workers.dev`),

      // Secrets are never in this file. The learner sets them in their own
      // terminal, pasting the value at the hidden prompt:
      //   npx cf workers secrets update BETTER_AUTH_SECRET
      //   npx cf workers secrets update REQUEST_STATE_SECRET
      // BETTER_AUTH_SECRET must be step 13's (the D1 below is shared, and
      // Better Auth encrypts its signing keys in it with this secret).

      // Better Auth's tables (users, companies, members, OAuth clients,
      // signing keys). SHARED with step 13, like steps 14 to 18: the free
      // plan's 10 D1 databases are used. Its migrations are in migrations/;
      // `cf d1 migrations apply` takes them with --dir (package.json).
      DB: bindings.d1({ name: "learn-mcp-step-13-auth", id: "ec8a78bc-acb0-439f-abb8-1752abc14bde" }),

      // Neon, only through Hyperdrive, logged in as the connector role
      // stockroom_app (never the owner), with query caching OFF: the cache
      // can't see the company set_config put in the transaction (lesson 19.9).
      // SHARED with steps 17 and 18 (no free Hyperdrive config is left):
      // HYPERDRIVE = step 08's neondb, TENANT_DB_ENTERPRISE = step 10's
      // stockroom_enterprise (the dedicated company). Step 19 adds no Neon
      // migration, so sharing them changes nothing for those steps.
      // Locally, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> in
      // .dev.vars gives each one a connection string instead.
      HYPERDRIVE: bindings.hyperdrive({ id: "2508c198e7b040ec866559ef68ceca90" }),
      TENANT_DB_ENTERPRISE: bindings.hyperdrive({ id: "da32cb19e7cf4507bc8ccf059fee54ea" }),

      // A cache of each company's settings, under org:<orgId>:settings.
      //   npx cf kv namespaces create --title learn-mcp-step-19-config
      CONFIG: bindings.kv({ id: "2fd66eb3dae341afaf556a3ce6e196eb" }),

      // Producers: bulk_import_orders sends CSV batches, create_order sends
      // "look for new events". Create the four queues once:
      //   npx cf queues create --queue-name learn-mcp-step-19-order-imports (and -dlq)
      //   npx cf queues create --queue-name learn-mcp-step-19-events (and -dlq)
      ORDER_IMPORTS: bindings.queue({ name: `${NAME}-order-imports` }),
      EVENTS: bindings.queue({ name: `${NAME}-events` }),

      // Step 11: one UserState per person (org:<orgId>:user:<userId>);
      // step 15: one EventHub per company (org:<orgId>). Both classes are
      // exported by this Worker (exports below).
      USER_STATE: bindings.durableObject({ worker: NAME, exportName: "UserState" }),
      EVENT_HUB: bindings.durableObject({ worker: NAME, exportName: "EventHub" }),

      // Step 13: the year-end report Workflow (also step 14's Tasks).
      SALES_REPORTS: bindings.workflow({ name: `${NAME}-sales-report`, worker: NAME, exportName: "SalesReportWorkflow" }),

      // Workers AI: bge-m3 embeddings (step 08). No token, no id.
      AI: bindings.ai({}),

      // Step 16: rate limits (the namespace is just a number unique in the
      // account). Every /mcp call per company and person; sign-in per IP.
      MCP_CALLS: bindings.rateLimit({ namespace: "1901", simple: { limit: 240, period: 60 } }),
      AUTH_ATTEMPTS: bindings.rateLimit({ namespace: "1902", simple: { limit: 20, period: 60 } }),
    },

    exports: {
      // SQLite-backed storage (the free plan's kind). This replaces
      // wrangler.jsonc's "migrations" list of new_sqlite_classes.
      UserState: exports.durableObject({ storage: "sqlite" }),
      EventHub: exports.durableObject({ storage: "sqlite" }),
      // The name is account-wide, so it carries the step number.
      SalesReportWorkflow: exports.workflow({ name: `${NAME}-sales-report` }),
    },
  },
});
