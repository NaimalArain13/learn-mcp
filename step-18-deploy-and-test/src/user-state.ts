// UserState: one Durable Object per person in a company (step 11).
//
// The /mcp handler stays stateless: createMcpHandler builds a fresh server
// for every request and keeps nothing between them (book lesson 17.4). Two
// kinds of state still have to outlive a request, and must be exact:
//
// - a draft order the user builds over several messages (add_to_draft,
//   view_draft, clear_draft, submit_draft), and
// - a count of their recent write-tool calls, for a per-user rate limit.
//
// Neither belongs in Neon (short-lived and per person, not business records)
// or in Workers KV (a KV read can be up to a minute out of date, so two calls
// could both read an old count). A Durable Object fits: every request for
// one name reaches the same single object, which handles them one at a time,
// so its reads and writes are strongly consistent.
//
// How the server finds a user's object: src/index.ts calls
//   env.USER_STATE.getByName(tenantObjectName(tenant))
// which names it "org:<orgId>:user:<userId>" from the VERIFIED token and the
// tenant context, never from tool input. The same person in two companies
// gets two objects, and a model can't ask for someone else's.
//
// This is not the old McpAgent pattern (one Durable Object per MCP session,
// holding the whole MCP server). Here the object holds application state
// only, keyed by who the user is, and any copy of the stateless Worker can
// reach it.
//
// Storage: the SQLite-backed storage's synchronous key-value API
// (ctx.storage.kv). Because get and put don't await, a method that reads,
// decides and writes without an await in between can't be interleaved with
// another call: that's what makes the rate limit exact even when calls
// arrive at the same moment.

import { DurableObject } from "cloudflare:workers";

/** At most this many write-tool calls per user (per company) ... */
export const WRITE_LIMIT = 20;
/** ... in any window of this length (a sliding window, not a clock minute). */
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000;
/** The same limit create_order has. */
export const MAX_DRAFT_LINES = 20;

export interface DraftCustomer {
  name: string;
  email: string;
}

export interface DraftLine {
  /** The product's exact name, as the catalog spells it. */
  product: string;
  quantity: number;
  /** The list price when the line was added; submit_draft uses the price at submit time. */
  list_price: number;
}

export interface Draft {
  /** A new id for every draft; the order saved from it carries it (migration 012). */
  draft_id: string;
  customer: DraftCustomer | null;
  lines: DraftLine[];
  created_at: string;
  updated_at: string;
}

/** A change from add_to_draft. A line's quantity replaces the old one; 0 removes the line. */
export interface DraftChange {
  customer?: DraftCustomer;
  lines?: DraftLine[];
}

export type DraftChangeResult = { ok: true; draft: Draft } | { ok: false; message: string };

export type WriteCheck =
  | { ok: true; remaining: number }
  | { ok: false; retry_after_seconds: number; retry_at: string };

// The keys in this object's own storage. The object already belongs to one
// person in one company, so the keys need no company or user in them.
const DRAFT = "draft";
const WRITE_CALLS = "write-calls";

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call, or refuses it if the user has already made
   * WRITE_LIMIT in the last WRITE_WINDOW_MS. No await anywhere in here, so
   * two simultaneous calls are handled strictly one after the other and can
   * never both take the last free slot.
   */
  takeWriteCall(): WriteCheck {
    const now = Date.now();
    // The times of the calls still inside the window, oldest first.
    const recent = (this.ctx.storage.kv.get<number[]>(WRITE_CALLS) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // A slot frees up when the oldest call in the window leaves it.
      const freeAt = recent[0]! + WRITE_WINDOW_MS;
      this.ctx.storage.kv.put(WRITE_CALLS, recent);
      return {
        ok: false,
        retry_after_seconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
        retry_at: new Date(freeAt).toISOString(),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITE_CALLS, recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  /** The current draft, or null if there is none. */
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  /**
   * Applies one add_to_draft change. The products and customer were already
   * checked against Neon by the tool; this only merges them into the draft.
   */
  async changeDraft(change: DraftChange): Promise<DraftChangeResult> {
    const now = new Date();
    const draft: Draft = this.getDraft() ?? {
      draft_id: crypto.randomUUID(),
      customer: null,
      lines: [],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    if (change.customer) draft.customer = change.customer;

    // One line per product (names compared without case), in the order they
    // were first added. A new quantity replaces the old one, so the same
    // call twice leaves the same draft; quantity 0 takes the line out.
    const lines = new Map(draft.lines.map((line) => [line.product.toLowerCase(), line]));
    for (const line of change.lines ?? []) {
      const key = line.product.toLowerCase();
      if (line.quantity === 0) lines.delete(key);
      else lines.set(key, line);
    }
    if (lines.size > MAX_DRAFT_LINES) {
      return {
        ok: false,
        message: `A draft can hold at most ${MAX_DRAFT_LINES} products, and this would make ${lines.size}. Nothing was changed. Submit this draft first, or remove a line with quantity 0.`,
      };
    }
    draft.lines = [...lines.values()];
    draft.updated_at = now.toISOString();
    this.ctx.storage.kv.put(DRAFT, draft);

    // Every change pushes the clean-up back to a full day from now. One
    // alarm per object: setting it again replaces the old time.
    await this.ctx.storage.setAlarm(now.getTime() + DRAFT_IDLE_MS);
    return { ok: true, draft };
  }

  /**
   * Throws the draft away. With a draft id (from submit_draft), only that
   * draft: if the user started a new one in between, it is kept.
   */
  async clearDraft(draftId?: string): Promise<boolean> {
    const draft = this.getDraft();
    if (!draft || (draftId !== undefined && draft.draft_id !== draftId)) return false;
    this.ctx.storage.kv.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * Runs when the alarm fires, even if no request has arrived for a day: the
   * runtime wakes the object up just for this. Clears a draft left untouched
   * for DRAFT_IDLE_MS. If the draft was changed since the alarm was set, it
   * sets the alarm again for the new time instead.
   */
  async alarm(): Promise<void> {
    const draft = this.getDraft();
    if (draft) {
      const idleUntil = Date.parse(draft.updated_at) + DRAFT_IDLE_MS;
      if (Date.now() < idleUntil) {
        await this.ctx.storage.setAlarm(idleUntil);
        return;
      }
      this.ctx.storage.kv.delete(DRAFT);
    }
    // If no write call is still inside the rate-limit window either, the
    // object has nothing worth keeping: delete all its storage. An idle
    // object with no storage costs nothing and is simply recreated, empty,
    // the next time the user needs it.
    const recent = (this.ctx.storage.kv.get<number[]>(WRITE_CALLS) ?? []).filter((t) => t > Date.now() - WRITE_WINDOW_MS);
    if (recent.length === 0) await this.ctx.storage.deleteAll();
  }
}
