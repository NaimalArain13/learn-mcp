// The queue consumer (step 12): the Worker's queue() handler.
//
// The same Worker that serves /mcp consumes two queues (wrangler.jsonc):
// - learn-mcp-step-17-order-imports: the batches bulk_import_orders sends;
// - learn-mcp-step-17-order-imports-dlq: the dead-letter queue, where
//   Cloudflare moves a message after it failed max_retries times.
//
// For each import message:
// 1. Check its shape. A message that isn't one of ours can never succeed, so
//    it is acknowledged (dropped) and logged, never retried.
// 2. Re-check the person in its tenant envelope NOW (resumeFromEnvelope):
//    still a member of that company, and still an admin. The import may have
//    started minutes ago, and they may have been removed or demoted since. If
//    the right is gone, the import is stopped with a reason, the rows are
//    recorded as failed, and no order is written.
// 3. Write the rows through the tenant router (forTenant), in one transaction
//    for that company, so row-level security applies (src/imports.ts).
//
// Which errors retry:
// - bad data in a row (a wrong date, an unknown customer): recorded as a
//   failed row with a reason, and the message is acknowledged. Retrying
//   can't fix the file.
// - the database or D1 didn't answer, or anything unexpected threw: the
//   message is retried later (message.retry), with a growing delay. After
//   max_retries it goes to the dead-letter queue, whose consumer below marks
//   its remaining rows failed, so the import still finishes.
//
// Each message is acknowledged or retried on its own, so one failing message
// never makes the others in the batch run again.

import { traced } from "./observability.js";
import { forTenant } from "./db.js";
import { ImportMessageSchema, deadLetterBatch, importBatch, refuseBatch, type BatchOutcome, type ImportMessage } from "./imports.js";
import { resumeFromEnvelope, routeForCompany } from "./tenant.js";

/** The queue names, as in wrangler.jsonc (production). The step number keeps steps apart. */
export const IMPORT_QUEUE = "learn-mcp-step-19-order-imports";
export const IMPORT_DEAD_LETTER_QUEUE = "learn-mcp-step-19-order-imports-dlq";

/**
 * Step 18: staging's queues have their own names
 * (learn-mcp-step-19-staging-order-imports), so the consumers match a queue
 * by its role, the part after the Worker's prefix, never by its full name.
 */
export function queueRole(name: string): string {
  return name.replace(/^learn-mcp-step-\d{2}(-staging)?-/, "");
}

/** 10 s, 20 s, 40 s ... at most 5 minutes: give a sleeping database time to wake. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

/** Log fields start with the company and the request (never a row's data). */
function logFields(message: ImportMessage) {
  return { org: message.envelope.orgId, requestId: message.envelope.requestId, import: message.import_id, batch: message.batch };
}

/** One message from the import queue. Throws only for errors worth a retry. */
export async function consumeImportMessage(body: unknown, env: Env): Promise<BatchOutcome | { kind: "invalid" }> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "invalid" };
  const message = parsed.data;

  // Authority at run time: the person's membership and role, read now.
  const resumed = await resumeFromEnvelope(env.DB, message.envelope);
  if (!resumed.ok || resumed.tenant.role !== "admin") {
    const reason = !resumed.ok
      ? "The person who started it is no longer a member of the company."
      : "The person who started it is no longer an admin of the company (only admins may import orders).";
    // Record the reason in the company's own database. This route is used
    // only to write the import's own status rows, never orders.
    const route = await routeForCompany(env.DB, message.envelope.orgId);
    if (!route.ok) return { kind: "not_found" };
    const outcome = await forTenant(route.route, (db) => refuseBatch(db, message.envelope.orgId, message, reason));
    console.warn("Import batch refused", { ...logFields(message), reason });
    return outcome;
  }

  const { tenant } = resumed;
  const today = new Date().toISOString().slice(0, 10);
  return forTenant(tenant, (db) => importBatch(db, tenant.orgId, message, today));
}

/** One message from the dead-letter queue. */
export async function consumeDeadLetter(body: unknown, env: Env): Promise<BatchOutcome | { kind: "invalid" }> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "invalid" };
  const message = parsed.data;
  const route = await routeForCompany(env.DB, message.envelope.orgId);
  if (!route.ok) return { kind: "not_found" };
  return forTenant(route.route, (db) => deadLetterBatch(db, message.envelope.orgId, message));
}

/** The request id in a message's tenant envelope, or "unknown" (for spans and logs only). */
export function requestIdOf(body: unknown): string {
  const id = (body as { envelope?: { requestId?: unknown } } | null)?.envelope?.requestId;
  return typeof id === "string" ? id.slice(0, 100) : "unknown";
}

/** The Worker's queue() handler: both queues come here. */
export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const deadLetters = queueRole(batch.queue) === queueRole(IMPORT_DEAD_LETTER_QUEUE);
  if (!deadLetters && queueRole(batch.queue) !== queueRole(IMPORT_QUEUE)) {
    // Not a queue this Worker should consume (a config mistake). Retrying
    // here would only loop, so leave the messages for the queue's own retries
    // and dead-letter queue, and say so loudly.
    console.error("Messages from an unknown queue", { queue: batch.queue, messages: batch.messages.length });
    batch.retryAll({ delaySeconds: 60 });
    return;
  }
  // One message at a time: each is one transaction, and the database is
  // spared a burst (max_concurrency in wrangler.jsonc limits how many
  // batches run at once).
  for (const msg of batch.messages) {
    try {
      // Step 17: one span per message. A queue starts a NEW trace, so the
      // request id from the envelope is the link back to the tool call
      // that sent it (search the logs and traces for it).
      const outcome = await traced("queue consume", { "messaging.destination.name": batch.queue, "messaging.message.delivery_attempt": msg.attempts, "stockroom.request_id": requestIdOf(msg.body) }, () =>
        deadLetters ? consumeDeadLetter(msg.body, env) : consumeImportMessage(msg.body, env),
      );
      if (outcome.kind === "invalid") console.error("Dropped a message that isn't an import batch", { queue: batch.queue, id: msg.id });
      if (outcome.kind === "not_found") console.error("Dropped a batch whose import isn't this company's or this person's", { queue: batch.queue, id: msg.id });
      msg.ack();
    } catch (error) {
      console.error("Import batch failed; it will be retried", {
        queue: batch.queue,
        id: msg.id,
        attempts: msg.attempts,
        code: (error as { code?: string }).code ?? "unknown",
      });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}
