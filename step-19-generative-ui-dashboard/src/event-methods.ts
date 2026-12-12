// The Events extension's methods, on one request's server (step 15).
//
//   events/list         the two event types, their argument and payload
//                       schemas, and the delivery modes (poll, webhook)
//   events/poll         one subscription's new events since a cursor
//   events/subscribe    register (or refresh) a webhook: the endpoint must
//                       echo a signed challenge first; returns the
//                       subscription id, its expiry and a safe cursor
//   events/unsubscribe  remove one of your own webhooks
//   events/stream       push: not offered (Unsupported), see src/events.ts
//
// Every method runs for the caller's company only: the company comes from
// the verified token (the tenant context), never from params, and reads go
// through forTenant (row-level security). A poll can only read the caller's
// company's outbox, whatever cursor it sends; a webhook subscription is
// stored in the caller's company's EventHub object, keyed by the caller.
//
// Membership is checked on every request (src/tenant.ts), so a removed
// member's next poll is refused. Their webhooks are ended at the next
// delivery (src/event-hub.ts). Receiving an event never gives any right to
// act: what the model does next goes through the tools' own checks.
//
// MCP SDK v2 has no Events runtime (as with Tasks in step 14), so the
// methods are registered by hand, each with a Zod schema for its params, and
// the extension is declared in the server's capabilities.

import { env } from "cloudflare:workers";
import { eventHubNamespace } from "./durable-objects.js";
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db.js";
import {
  EVENTS_EXTENSION_ID,
  MAX_EVENTS_PER_POLL,
  NEXT_POLL_MS,
  decodeEventCursor,
  encodeEventCursor,
  eventDescriptors,
  headSeq,
  isEventName,
  parseEventArgs,
  pollEvents,
  replayStart,
  type EventName,
} from "./events.js";
import { DEFAULT_TTL_MS, MAX_TTL_MS, MIN_TTL_MS, publishMessage } from "./event-hub.js";
import { checkCallbackUrl, parseWebhookSecret } from "./webhooks.js";
import { EVENTS_QUEUE } from "./event-consumer.js";
import { traced } from "./observability.js";
import { tenantObjectName, type TenantContext } from "./tenant.js";

/** The extension's error codes (its spec, "Error Handling"). */
export const EventErrorCode = {
  InvalidParams: ProtocolErrorCode.InvalidParams,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

const NameSchema = z.string().min(1).max(100);
const ArgsSchema = z.record(z.string(), z.unknown()).optional();
const CursorParam = z.string().max(100).nullable().optional();
const MaxAgeParam = z.number().int().min(0).max(365 * 24 * 60 * 60 * 1000).optional();

const PollParams = z.object({ name: NameSchema, arguments: ArgsSchema, cursor: CursorParam, maxAgeMs: MaxAgeParam, maxEvents: z.number().int().min(1).max(1000).optional() });
const StreamParams = z.object({ name: NameSchema, arguments: ArgsSchema });
const SubscribeParams = z.object({
  name: NameSchema,
  arguments: ArgsSchema,
  delivery: z.object({ mode: z.literal("webhook").optional(), url: z.string().max(2000), secret: z.string().max(200) }),
  cursor: CursorParam,
  maxAgeMs: MaxAgeParam,
  // null asks for no expiry; this server grants at most a day instead.
  ttlMs: z.number().int().min(0).nullable().optional(),
});
const UnsubscribeParams = z.object({ name: NameSchema, arguments: ArgsSchema, delivery: z.object({ url: z.string().max(2000) }) });

/** The event type, or NotFound. */
function eventNamed(name: string): EventName {
  if (!isEventName(name)) throw new ProtocolError(EventErrorCode.NotFound, `No event called "${name}". Call events/list for the ones this server has.`, { kind: "event" });
  return name;
}

function argsFor(name: EventName, args: unknown): Record<string, unknown> {
  const parsed = parseEventArgs(name, args);
  if (!parsed.ok) throw new ProtocolError(EventErrorCode.InvalidParams, parsed.message);
  return parsed.args;
}

function cursorFrom(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  const seq = decodeEventCursor(cursor);
  if (seq === null) throw new ProtocolError(EventErrorCode.InvalidParams, "That cursor wasn't made by this server. Start again with cursor: null.");
  return seq;
}

/** Arguments in a fixed key order, so the same arguments always give the same subscription. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The subscription's id: derived from (company, person, url, name,
 * arguments), so the same subscribe again is a refresh, and two people (or
 * companies) subscribing the same URL get two subscriptions.
 */
export async function subscriptionId(tenant: Pick<TenantContext, "orgId" | "userId">, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical([tenant.orgId, tenant.userId, url, name, args])));
  return `sub_${[...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A database failure, without detail. */
function unavailable(tenant: TenantContext, error: unknown): ProtocolError {
  console.error("Events call failed", { org: tenant.orgId, requestId: tenant.requestId, code: (error as { code?: string }).code ?? "unknown", message: (error as Error).message });
  return new ProtocolError(ProtocolErrorCode.InternalError, "The event store didn't answer just now. Try again in a few seconds.");
}

/** Asks the publisher to look for events now (best effort: the sweep catches a lost one). */
export async function requestPublish(tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">): Promise<void> {
  try {
    await traced("queue send", { "messaging.system": "cloudflare_queues", "messaging.destination.name": EVENTS_QUEUE }, () =>
      env.EVENTS.send(publishMessage(tenant.orgId, tenant.userId, tenant.requestId)),
    );
  } catch (error) {
    console.error("Couldn't queue an event publish; the next one (or the sweep) will catch up", { org: tenant.orgId, requestId: tenant.requestId, message: (error as Error).message });
  }
}

/** Declares the Events extension and registers its methods on one request's server. */
export function attachEvents(server: McpServer, tenant: TenantContext): void {
  const low = server.server;
  // listChanged: false: the two event types never change while the server runs.
  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
  const hub = () => eventHubNamespace(env).getByName(tenantObjectName(tenant, "company"));

  low.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  low.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    const name = eventNamed(params.name);
    const args = argsFor(name, params.arguments);
    const afterSeq = cursorFrom(params.cursor);
    const maxEvents = Math.min(params.maxEvents ?? MAX_EVENTS_PER_POLL, MAX_EVENTS_PER_POLL);
    try {
      const answer = await forTenant(tenant, (db) => pollEvents(db, tenant.orgId, { name, args, afterSeq, maxAgeMs: params.maxAgeMs, maxEvents }));
      return { resultType: "complete", ...answer, nextPollMs: NEXT_POLL_MS };
    } catch (error) {
      throw unavailable(tenant, error);
    }
  });

  low.setRequestHandler("events/stream", { params: StreamParams }, async (params) => {
    eventNamed(params.name);
    throw new ProtocolError(EventErrorCode.Unsupported, "Push delivery (events/stream) isn't offered by this server. Use events/poll, or events/subscribe for a webhook.", {
      feature: "deliveryMode",
      value: "push",
    });
  });

  low.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params) => {
    const name = eventNamed(params.name);
    const args = argsFor(name, params.arguments);
    const checked = checkCallbackUrl(params.delivery.url);
    if (!checked.ok) throw new ProtocolError(EventErrorCode.InvalidParams, checked.reason);
    if (!parseWebhookSecret(params.delivery.secret)) {
      throw new ProtocolError(EventErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes (a Standard Webhooks secret).");
    }
    const afterSeq = cursorFrom(params.cursor);
    // The TTL: the client suggests, the server grants. Too short is raised
    // to a minute, too long (or "no expiry") is cut to a day.
    const ttlMs = params.ttlMs === undefined ? DEFAULT_TTL_MS : Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, params.ttlMs ?? MAX_TTL_MS));

    // Where a NEW subscription starts: "now", or the client's cursor (within the replay window).
    let start: { seq: number; truncated: boolean };
    try {
      start = await forTenant(tenant, async (db) => {
        if (afterSeq === null) return { seq: await headSeq(db, tenant.orgId), truncated: false };
        const { truncated } = await replayStart(db, tenant.orgId, afterSeq, params.maxAgeMs);
        return { seq: truncated ? await headSeq(db, tenant.orgId) : afterSeq, truncated };
      });
    } catch (error) {
      throw unavailable(tenant, error);
    }

    const url = checked.url.toString();
    const id = await subscriptionId(tenant, url, name, args);
    const result = await hub().subscribe({
      orgId: tenant.orgId,
      userId: tenant.userId,
      requestId: tenant.requestId,
      id,
      url,
      name,
      arguments: args,
      secret: params.delivery.secret,
      ttlMs,
      startSeq: start.seq,
    });
    if (!result.ok && result.kind === "limit") {
      throw new ProtocolError(EventErrorCode.ResourceExhausted, `You already have ${result.max} webhook subscriptions in this company. Unsubscribe one first.`, {
        limit: "subscriptions",
        max: result.max,
      });
    }
    if (!result.ok) {
      throw new ProtocolError(EventErrorCode.CallbackEndpointError, "The callback endpoint didn't confirm it wants these deliveries (it must echo the challenge).", {
        reason: result.reason,
      });
    }
    // Replay (a cursor) or a quiet stretch: let the publisher look now.
    await requestPublish(tenant);
    return {
      resultType: "complete",
      id: result.subscription.id,
      refreshBefore: new Date(result.subscription.refreshBefore).toISOString(),
      cursor: encodeEventCursor(result.subscription.watermark),
      truncated: !result.refreshed && start.truncated,
      ...(result.deliveryStatus ? { deliveryStatus: result.deliveryStatus } : {}),
    };
  });

  low.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params) => {
    const name = eventNamed(params.name);
    const args = argsFor(name, params.arguments);
    const checked = checkCallbackUrl(params.delivery.url);
    const notFound = () => new ProtocolError(EventErrorCode.NotFound, "You have no webhook subscription with that event, arguments and URL.", { kind: "subscription" });
    if (!checked.ok) throw notFound();
    const removed = await hub().unsubscribe(await subscriptionId(tenant, checked.url.toString(), name, args), tenant.userId);
    if (!removed) throw notFound();
    return { resultType: "complete" };
  });
}

/**
 * The spec's routing header for Streamable HTTP: events/poll, stream,
 * subscribe and unsubscribe carry the event name in Mcp-Name, and a request
 * whose header is missing or different is refused (400, HeaderMismatch
 * -32020). The SDK checks this for tools/call and tasks/*, but doesn't know
 * the events/* methods, so serveMcp() calls this first.
 */
export async function checkEventsNameHeader(request: Request): Promise<Response | null> {
  const method = request.headers.get("mcp-method") ?? "";
  if (!["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"].includes(method)) return null;
  let name: unknown;
  try {
    name = ((await request.clone().json()) as { params?: { name?: unknown } }).params?.name;
  } catch {
    return null; // Not JSON: the SDK answers that itself.
  }
  const header = request.headers.get("mcp-name");
  if (typeof name !== "string" || header === name) return null;
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32020, message: `HeaderMismatch: the Mcp-Name header must be the event name ("${name}").` } },
    { status: 400 },
  );
}
