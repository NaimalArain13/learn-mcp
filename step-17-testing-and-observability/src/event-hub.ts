// EventHub: one Durable Object per company (step 15), holding that
// company's WEBHOOK subscriptions and sending their deliveries.
//
// Where subscriptions live, and why here (the trade-off is in NOTES.md):
// - Poll subscriptions need no server state at all: the client brings its
//   name, arguments and cursor on every events/poll.
// - Webhook subscriptions must be kept somewhere, because the server calls
//   the client later. Both events are COMPANY events: one order.created or
//   sales.threshold_reached goes to every subscribed person in the company.
//   Kept per person (in each UserState object, step 11), the publisher would
//   have to find and wake every member's object for every event. Kept in one
//   object per company, it asks one object, which has the whole list and
//   sends to each subscriber in turn. The cost: this object holds every
//   member's subscriptions (each keyed by its owner), so it must never hand
//   one person's subscription to another; no method takes a subscription id,
//   only (person, url, name, arguments), and the person always comes from
//   the verified token.
//
// The object's name is tenantObjectName(tenant, "company") = "org:<orgId>",
// from the verified company, never from tool input: two companies can never
// share an object, so they can never share a subscription list.
//
// Delivery (deliver(), called by the events queue consumer with new outbox
// rows):
// 1. Each subscriber's membership is checked again NOW (authority at run
//    time): a person removed from the company since they subscribed gets a
//    signed "terminated" envelope and their subscription is deleted. Nothing
//    more is sent to them.
// 2. For each subscription, the events after its watermark (the last one its
//    endpoint acknowledged), in order: an event that doesn't match its name
//    and arguments just moves the watermark on; a matching one is POSTed,
//    signed. A 2xx moves the watermark on; a failure stops that subscription
//    for this round (the queue tries again with a growing delay), and after
//    5 attempts or 15 minutes the event is given up for that subscription.
// 3. The watermark is the cursor in every delivery: everything up to it has
//    been acknowledged or given up, so it is always safe for the client to
//    store (the spec's "safe-to-persist watermark").
//
// Duplicates: a retry keeps its webhook-id, and every event keeps its
// eventId, so a receiver that sees one twice can drop the copy.

import { DurableObject } from "cloudflare:workers";
import { resumeFromEnvelope } from "./tenant.js";
import { encodeEventCursor, eventMatches, occurrence, type EventName, type StoredEvent } from "./events.js";
import { newWebhookId, parseWebhookSecret, sameText, sendSigned, type DeliveryError } from "./webhooks.js";

/** At most this many webhook subscriptions per person in a company. */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;
/** A refresh can't ask for less than this (the spec's "clamp up" floor). */
export const MIN_TTL_MS = 60_000;
/** Without a suggestion, and the most a refresh is granted: a day (the spec's guidance). */
export const DEFAULT_TTL_MS = 60 * 60 * 1000;
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** How often the object wakes to drop expired subscriptions and sweep for missed events. */
export const SWEEP_MS = 5 * 60 * 1000;
/** An event is given up for one subscription after this many failed attempts... */
export const MAX_ATTEMPTS = 5;
/** ...or this long after its first attempt. */
export const MAX_RETRY_WINDOW_MS = 15 * 60 * 1000;
/** At most this many POSTs per deliver() call (each also costs two DNS lookups). */
export const MAX_POSTS_PER_ROUND = 10;
/** A verified (person, url) stays verified this long, then the handshake runs again. */
export const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
/** After a secret rotation, deliveries are signed with the old one too for this long. */
export const ROTATION_GRACE_MS = 10 * 60 * 1000;

export interface Subscription {
  /** sub_<16 hex>: a routing handle (X-MCP-Subscription-Id), never accepted as input. */
  id: string;
  orgId: string;
  userId: string;
  url: string;
  name: EventName;
  arguments: Record<string, unknown>;
  secret: string;
  /** The secret before the last rotation, and until when it still signs. */
  previousSecret: { secret: string; until: number } | null;
  /** When it expires unless refreshed (ms since 1970). */
  refreshBefore: number;
  /** The last outbox seq acknowledged or given up for this subscription. */
  watermark: number;
  /** The event being retried: kept so every retry carries the same webhook-id. */
  pending: { seq: number; webhookId: string; attempts: number; firstAttemptAt: number } | null;
  lastDeliveryAt: number | null;
  lastError: DeliveryError | null;
  failedSince: number | null;
}

export interface SubscribeInput {
  orgId: string;
  userId: string;
  requestId: string;
  id: string;
  url: string;
  name: EventName;
  arguments: Record<string, unknown>;
  secret: string;
  ttlMs: number;
  /** Where delivery starts for a NEW subscription (from the client's cursor, or "now"). */
  startSeq: number;
}

export type SubscribeResult =
  | { ok: true; subscription: Pick<Subscription, "id" | "refreshBefore" | "watermark">; refreshed: boolean; deliveryStatus: DeliveryStatus | null }
  | { ok: false; kind: "limit"; max: number }
  | { ok: false; kind: "endpoint"; reason: DeliveryError };

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: DeliveryError | null;
  failedSince?: string;
}

export interface DeliverResult {
  /** Some subscription has an event to try again later. */
  retry: boolean;
  /** This round stopped early (the POST cap): call again soon. */
  more: boolean;
  posted: number;
}

const SUB = "sub:";
const VERIFIED = "verified:";
const ORG = "org";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export class EventHub extends DurableObject<Env> {
  /** deliver() calls run one at a time (see deliver), chained here. */
  private delivering: Promise<unknown> = Promise.resolve();

  private subscriptions(): Subscription[] {
    return [...this.ctx.storage.kv.list<Subscription>({ prefix: SUB })].map(([, sub]) => sub);
  }

  private save(sub: Subscription) {
    this.ctx.storage.kv.put(SUB + sub.id, sub);
  }

  /** Signs with the current secret, and with the previous one during a rotation. */
  private secretsFor(sub: Subscription, now: number): Uint8Array[] {
    const secrets = [parseWebhookSecret(sub.secret)!];
    if (sub.previousSecret && sub.previousSecret.until > now) secrets.push(parseWebhookSecret(sub.previousSecret.secret)!);
    return secrets;
  }

  private status(sub: Subscription): DeliveryStatus {
    return {
      active: true,
      lastDeliveryAt: iso(sub.lastDeliveryAt),
      lastError: sub.lastError,
      ...(sub.failedSince ? { failedSince: iso(sub.failedSince)! } : {}),
    };
  }

  /**
   * The endpoint's consent, before anything is delivered to it (the spec's
   * anti-flooding rule): a signed "verification" envelope with a one-time
   * challenge, which the endpoint must echo back. Otherwise anyone could
   * subscribe somebody else's URL and flood it. Cached per (person, url).
   */
  private async verifyEndpoint(input: SubscribeInput, now: number): Promise<DeliveryError | null> {
    const key = `${VERIFIED}${input.userId}:${input.url}`;
    const until = this.ctx.storage.kv.get<number>(key);
    if (until && until > now) return null;
    const challenge = crypto.randomUUID();
    const sent = await sendSigned(input.url, input.id, newWebhookId("verification"), JSON.stringify({ type: "verification", challenge }), [parseWebhookSecret(input.secret)!]);
    if (!sent.ok) return sent.error;
    let echoed: unknown;
    try {
      echoed = (JSON.parse(sent.body) as { challenge?: unknown }).challenge;
    } catch {
      echoed = undefined;
    }
    if (typeof echoed !== "string" || !sameText(echoed, challenge)) return "challenge_failed";
    this.ctx.storage.kv.put(key, now + VERIFIED_FOR_MS);
    return null;
  }

  /**
   * events/subscribe: creates the subscription, or refreshes it (same
   * person, url, name and arguments: the same id). A refresh grants a new
   * TTL, replaces the secret (signing with the old one too for a short
   * while) and keeps the watermark: a live subscription's position never
   * moves back because a client sent an older cursor.
   */
  async subscribe(input: SubscribeInput): Promise<SubscribeResult> {
    const now = Date.now();
    this.ctx.storage.kv.put(ORG, input.orgId);
    const existing = this.ctx.storage.kv.get<Subscription>(SUB + input.id);
    const live = existing && existing.refreshBefore > now ? existing : undefined;
    if (!live) {
      const mine = this.subscriptions().filter((s) => s.userId === input.userId && s.refreshBefore > now && s.id !== input.id);
      if (mine.length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, kind: "limit", max: MAX_SUBSCRIPTIONS_PER_USER };
    }
    const failed = await this.verifyEndpoint(input, now);
    if (failed) return { ok: false, kind: "endpoint", reason: failed };

    // Read again after the await: another call may have changed it meanwhile.
    const current = this.ctx.storage.kv.get<Subscription>(SUB + input.id);
    const stillLive = current && current.refreshBefore > Date.now() ? current : undefined;
    const refreshBefore = Date.now() + input.ttlMs;
    const sub: Subscription = stillLive
      ? {
          ...stillLive,
          secret: input.secret,
          previousSecret: stillLive.secret !== input.secret ? { secret: stillLive.secret, until: Date.now() + ROTATION_GRACE_MS } : stillLive.previousSecret,
          refreshBefore,
        }
      : {
          id: input.id,
          orgId: input.orgId,
          userId: input.userId,
          url: input.url,
          name: input.name,
          arguments: input.arguments,
          secret: input.secret,
          previousSecret: null,
          refreshBefore,
          watermark: input.startSeq,
          pending: null,
          lastDeliveryAt: null,
          lastError: null,
          failedSince: null,
        };
    this.save(sub);
    // Wake up later to drop it if it isn't refreshed, and to sweep.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    return {
      ok: true,
      subscription: { id: sub.id, refreshBefore: sub.refreshBefore, watermark: sub.watermark },
      refreshed: Boolean(stillLive),
      deliveryStatus: stillLive ? this.status(sub) : null,
    };
  }

  /** events/unsubscribe. Only the person's own subscription can match: the id includes them. */
  unsubscribe(id: string, userId: string): boolean {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    if (!sub || sub.userId !== userId) return false;
    return this.ctx.storage.kv.delete(SUB + id);
  }

  /** The lowest watermark of the live subscriptions: where the publisher starts reading. Null if there are none. */
  lowestWatermark(): number | null {
    const now = Date.now();
    const live = this.subscriptions().filter((s) => s.refreshBefore > now);
    return live.length === 0 ? null : Math.min(...live.map((s) => s.watermark));
  }

  /** How many live subscriptions (for tests and logs). */
  liveCount(): number {
    const now = Date.now();
    return this.subscriptions().filter((s) => s.refreshBefore > now).length;
  }

  /**
   * Delivers new events (oldest first) to every live subscription. Calls are
   * chained so two never run at once: a POST is an outside call, and while
   * it waits the object could otherwise take another deliver() and send the
   * same event twice.
   */
  deliver(events: StoredEvent[]): Promise<DeliverResult> {
    const run = this.delivering.then(() => this.deliverNow(events));
    this.delivering = run.catch(() => {});
    return run;
  }

  private async deliverNow(events: StoredEvent[]): Promise<DeliverResult> {
    const result: DeliverResult = { retry: false, more: false, posted: 0 };
    const now = Date.now();
    const members = new Map<string, boolean>();

    for (const listed of this.subscriptions()) {
      if (listed.refreshBefore <= now) {
        this.ctx.storage.kv.delete(SUB + listed.id);
        continue;
      }
      // Authority at run time: is the subscriber STILL a member of the company?
      if (!members.has(listed.userId)) {
        const check = await resumeFromEnvelope(this.env.DB, { orgId: listed.orgId, userId: listed.userId, requestId: `event-hub-${crypto.randomUUID()}` });
        members.set(listed.userId, check.ok);
      }
      if (!members.get(listed.userId)) {
        await this.terminate(listed, "Access revoked: you are no longer a member of this company.");
        continue;
      }

      const sub = this.ctx.storage.kv.get<Subscription>(SUB + listed.id);
      if (!sub) continue;
      for (const event of events) {
        if (event.seq <= sub.watermark) continue;
        if (event.name !== sub.name || !eventMatches(sub.name, sub.arguments, event.data)) {
          sub.watermark = event.seq;
          continue;
        }
        if (result.posted >= MAX_POSTS_PER_ROUND) {
          result.more = true;
          break;
        }
        const pending = sub.pending?.seq === event.seq ? sub.pending : { seq: event.seq, webhookId: newWebhookId(), attempts: 0, firstAttemptAt: Date.now() };
        const body = JSON.stringify({ ...occurrence(event), cursor: encodeEventCursor(event.seq) });
        const sent = await sendSigned(sub.url, sub.id, pending.webhookId, body, this.secretsFor(sub, Date.now()));
        result.posted++;
        if (sent.ok || !sent.retry) {
          // Accepted (2xx), or refused for good (410 Gone, 413): move on.
          sub.watermark = event.seq;
          sub.pending = null;
          if (sent.ok) {
            sub.lastDeliveryAt = Date.now();
            sub.lastError = null;
            sub.failedSince = null;
          } else {
            sub.lastError = sent.error;
          }
          continue;
        }
        pending.attempts++;
        sub.lastError = sent.error;
        sub.failedSince ??= Date.now();
        if (pending.attempts >= MAX_ATTEMPTS || Date.now() - pending.firstAttemptAt > MAX_RETRY_WINDOW_MS) {
          // Given up for this subscription. The client can still find it
          // with events/poll or list_recent_events (the outbox keeps it).
          console.warn("Webhook event given up", { org: sub.orgId, subscription: sub.id, seq: event.seq, error: sent.error });
          sub.watermark = event.seq;
          sub.pending = null;
          continue;
        }
        sub.pending = pending;
        result.retry = true;
        break;
      }
      this.save(sub);
    }
    return result;
  }

  /** Ends a subscription: a signed "terminated" envelope (best effort), then it is deleted. */
  private async terminate(sub: Subscription, reason: string): Promise<void> {
    this.ctx.storage.kv.delete(SUB + sub.id);
    const body = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason } } });
    const sent = await sendSigned(sub.url, sub.id, newWebhookId("terminated"), body, this.secretsFor(sub, Date.now()));
    console.warn("Webhook subscription terminated", { org: sub.orgId, subscription: sub.id, delivered: sent.ok });
  }

  /**
   * Every SWEEP_MS while any subscription is live: drop the expired ones,
   * and ask the publisher to look for events. That catches an event whose
   * queue message was never sent (the order committed, then the send
   * failed): the outbox still has it, and this sweep delivers it.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const sub of this.subscriptions()) if (sub.refreshBefore <= now) this.ctx.storage.kv.delete(SUB + sub.id);
    const orgId = this.ctx.storage.kv.get<string>(ORG);
    if (this.liveCount() === 0 || !orgId) {
      // Nothing to deliver to: keep only the verification cache (it expires by date).
      return;
    }
    await this.ctx.storage.setAlarm(now + SWEEP_MS);
    await this.env.EVENTS.send(publishMessage(orgId, "event-hub-sweep"));
  }
}

// ---------------------------------------------------------------------------
// The events queue's message: "look for new events in this company"

/**
 * The tenant envelope (step 7) every queue message carries. For the sweep
 * there is no person behind the work: it runs as the publisher's own
 * service identity, which may only read the company's events and send them
 * to subscribers whose membership it checks first.
 */
export function publishMessage(orgId: string, userId: string, requestId: string = crypto.randomUUID()) {
  return { kind: "publish" as const, envelope: { orgId, userId, requestId } };
}
