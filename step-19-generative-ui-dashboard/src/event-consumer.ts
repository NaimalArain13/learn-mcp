// The events queue consumer (step 15): the publisher.
//
// create_order (and submit_draft) write their events to the outbox in the
// order's own transaction, then, after the commit, put one small message on
// the events queue: "look for new events in company X". The tool answers at
// once. Later, here:
//
// 1. Check the message's shape and its tenant envelope (company, who caused
//    it, request id). A message that isn't ours is dropped and logged.
// 2. Ask the company's EventHub object (src/event-hub.ts) where its slowest
//    live webhook subscription is (its watermark). No subscriptions: mark
//    the events published (nobody to send them to) and stop.
// 3. Read the events after that point from the company's own database, as
//    the company (forTenant: row-level security applies), and hand them to
//    the object, which checks each subscriber's membership NOW and POSTs.
// 4. Mark what was read as published. If a delivery failed, retry the
//    message later (10 s, 20 s, 40 s...); after max_retries it goes to the
//    dead-letter queue, whose consumer below only logs it. Nothing is lost
//    there: the outbox still has every event, poll clients read it directly,
//    and the object's sweep alarm asks for a publish every few minutes.
//
// Who is acting: nobody in particular. The publisher is the server's own
// service identity: it may read the company's events and send them to the
// company's subscribers, nothing else, and it never acts with the rights of
// the person in the envelope (who may have left since). Each SUBSCRIBER's
// right to receive is what gets checked, at delivery time.
//
// Delivery is at least once (a message can arrive twice): the object's
// watermarks mean an event already acknowledged is never POSTed again, and
// an event that is (after a crash, say) carries the same eventId.

import { z } from "zod";
import { forTenant } from "./db.js";
import { eventsAfter, headSeq, markPublished, REPLAY_WINDOW_MS } from "./events.js";
import { routeForCompany, tenantObjectName, TenantEnvelopeSchema } from "./tenant.js";
import { queueRole, retryDelaySeconds } from "./import-consumer.js";
import { eventHubNamespace } from "./durable-objects.js";

/** The queue names, as in wrangler.jsonc (production; staging's carry "-staging", see queueRole). */
export const EVENTS_QUEUE = "learn-mcp-step-19-events";
export const EVENTS_DEAD_LETTER_QUEUE = "learn-mcp-step-19-events-dlq";

/** Events read per message. More waiting: another message is sent. */
export const EVENTS_PER_MESSAGE = 50;

export const PublishMessageSchema = z.object({ kind: z.literal("publish"), envelope: TenantEnvelopeSchema });
export type PublishMessage = z.infer<typeof PublishMessageSchema>;

export type PublishOutcome =
  | { kind: "invalid" }
  | { kind: "no_company" }
  | { kind: "no_subscribers"; head: number }
  | { kind: "delivered"; read: number; posted: number; retry: boolean; more: boolean };

/** One publish message. Throws only for errors worth a retry (the database or the object didn't answer). */
export async function publishEvents(body: unknown, env: Env): Promise<PublishOutcome> {
  const parsed = PublishMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "invalid" };
  const { orgId } = parsed.data.envelope;
  const route = await routeForCompany(env.DB, orgId);
  if (!route.ok) return { kind: "no_company" };

  const hub = eventHubNamespace(env).getByName(tenantObjectName({ orgId, userId: "publisher" }, "company"));
  const from = await hub.lowestWatermark();
  if (from === null) {
    // No webhook subscriptions: nothing to send. Poll clients read the
    // outbox themselves, so the events stay there for them.
    const head = await forTenant(route.route, async (db) => {
      const latest = await headSeq(db, orgId);
      await markPublished(db, orgId, latest);
      return latest;
    });
    return { kind: "no_subscribers", head };
  }

  const notBefore = new Date(Date.now() - REPLAY_WINDOW_MS);
  const events = await forTenant(route.route, (db) => eventsAfter(db, orgId, from, notBefore, EVENTS_PER_MESSAGE + 1));
  const batch = events.slice(0, EVENTS_PER_MESSAGE);
  const result = await hub.deliver(batch);
  const last = batch.at(-1);
  if (last) await forTenant(route.route, (db) => markPublished(db, orgId, last.seq));
  return { kind: "delivered", read: batch.length, posted: result.posted, retry: result.retry, more: result.more || events.length > EVENTS_PER_MESSAGE };
}

/** The Worker's queue() handler for the events queue and its dead-letter queue. */
export async function handleEventsQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (queueRole(batch.queue) === queueRole(EVENTS_DEAD_LETTER_QUEUE)) {
    // Out of retries. The events are still in the outbox (poll and
    // list_recent_events see them) and the hub's sweep will try again, so
    // there is nothing to repair here: record it and let it go.
    for (const msg of batch.messages) {
      const parsed = PublishMessageSchema.safeParse(msg.body);
      console.error("Event publish gave up after retries", { org: parsed.success ? parsed.data.envelope.orgId : "unknown", id: msg.id });
      msg.ack();
    }
    return;
  }
  for (const msg of batch.messages) {
    try {
      const outcome = await publishEvents(msg.body, env);
      if (outcome.kind === "invalid") console.error("Dropped a message that isn't an event publish", { queue: batch.queue, id: msg.id });
      if (outcome.kind === "no_company") console.error("Dropped an event publish for a company that can't be routed", { queue: batch.queue, id: msg.id });
      if (outcome.kind === "delivered" && outcome.retry) {
        // A webhook didn't accept an event: try this message again later.
        msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
        continue;
      }
      if (outcome.kind === "delivered" && outcome.more) await env.EVENTS.send(msg.body);
      msg.ack();
    } catch (error) {
      console.error("Event publish failed; it will be retried", { queue: batch.queue, id: msg.id, attempts: msg.attempts, message: (error as Error).message });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}
