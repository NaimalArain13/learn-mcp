// Confirmations for destructive and irreversible tools (step 16).
//
// Before remove_member, clear_draft, add_policy_document, bulk_import_orders
// or approve_report does anything, the person (not the model) must confirm,
// by typing the word or value the tool names. Two ways, one rule:
//
// 1. ELICITATION (clients that declare it). The tool answers input_required
//    with a form-mode elicitation: the client shows the person a form that
//    says exactly what will happen and asks them to type, say, the member's
//    email. The client then calls the tool AGAIN with the answer
//    (inputResponses) and the requestState we sent (spec: basic/patterns/mrtr).
// 2. TWO CALLS (clients without elicitation). The first call answers with a
//    summary and a sealed confirmation token. The second call must send the
//    same arguments, the token, and what the person typed. This relies on the
//    model asking the person, which elicitation does not, so it is the
//    weaker of the two (SECURITY.md says so).
//
// Either way the server is stateless: nothing waits in memory between the
// two calls. Everything the second call needs comes back from the client,
// which means it is ATTACKER-CONTROLLED. So it is sealed with an HMAC by MCP
// SDK v2's createRequestStateCodec, with a key only the server has
// (REQUEST_STATE_SECRET, a Wrangler secret), and refused if anything differs.
//
// What is sealed, exactly:
// - the codec's BIND value (bindValue below): the company and the user from
//   the verified token, and the MCP method. The codec stores only an HMAC tag
//   of it, never the ids themselves, and recomputes it on the retry from the
//   retry's OWN token: another user's or another company's retry gets a
//   different tag and is refused ("bind").
// - the PAYLOAD (ConfirmState): the tool's name, a SHA-256 of its arguments
//   (without the confirmation itself) and what the person must type. The
//   payload is signed, NOT encrypted: a client can read it, so it holds no
//   secret and no personal data, only a hash of the arguments.
// - the EXPIRY: the codec adds one (CONFIRM_TTL_SECONDS) and refuses the
//   state after it.
// The codec only binds what bindValue gives it: leave the user out and any
// colleague could replay your confirmation; leave the arguments out of the
// payload and a confirmation to remove one person could remove another.

import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";

/** How long a confirmation stays valid: long enough to read and type, no more. */
export const CONFIRM_TTL_SECONDS = 300;

/** What a sealed confirmation carries (readable by the client: no secrets). */
export interface ConfirmState {
  v: 1;
  /** The tool the confirmation is for. */
  tool: string;
  /** SHA-256 (base64url) of the tool's arguments, without `confirmation`. */
  args: string;
  /** What the person must type, compared without case or outer spaces. */
  expect: string;
}

/** The argument every confirmed tool accepts for the two-call fallback. */
export const ConfirmationArgSchema = z
  .object({
    token: z.string().min(10).max(4000).describe("The confirmation_token from the first call, unchanged."),
    typed: z.string().min(1).max(200).describe("Exactly what the user typed to confirm (the word or value the first call named)."),
  })
  .optional()
  .describe(
    "Only for the second call of a confirmation, when the app can't show a confirmation form: the token the first call returned and what the user typed. " +
      "Never fill this in yourself: ask the user, and send what they typed.",
  );
export type ConfirmationArg = z.infer<typeof ConfirmationArgSchema>;

/** The form the person fills in (form-mode elicitation): one short text field. */
export const ConfirmFormSchema = z.object({
  typed: z.string().min(1).max(200).describe("Type it exactly as shown to confirm."),
});

/** The company, the person and the method: what bindValue seals the state to. */
export function bindValue(tenant: Pick<TenantContext, "orgId" | "userId">, method: string): string {
  // \0 can't appear in an id or a method name, so no two triples join the same.
  return `stockroom.confirm.v1\0${tenant.orgId}\0${tenant.userId}\0${method}`;
}

/**
 * The codec for one request. The key must be the same on every Worker that
 * may get the retry, so it is a secret, not a random value per isolate.
 * The bind function reads the tenant of THIS request (the retry's own
 * token), never anything the client sent.
 */
export function confirmCodec(key: string, tenant: Pick<TenantContext, "orgId" | "userId">, ttlSeconds = CONFIRM_TTL_SECONDS): RequestStateCodec<ConfirmState> {
  if (!key || new TextEncoder().encode(key).length < 32) {
    // Fail closed: without a proper key no destructive tool can run at all.
    throw new Error("REQUEST_STATE_SECRET is missing or shorter than 32 bytes. Set it with `npx wrangler secret put REQUEST_STATE_SECRET`.");
  }
  return createRequestStateCodec<ConfirmState>({
    key,
    ttlSeconds,
    bind: (ctx) => bindValue(tenant, ctx.mcpReq.method),
  });
}

/** Sorts object keys, so the same arguments always hash the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** SHA-256 of a tool's arguments, leaving out the confirmation itself. */
export async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const { confirmation: _ignored, ...rest } = args;
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(rest)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Does the client say it can show a form-mode elicitation on this request? */
export function clientSupportsFormElicitation(ctx: Pick<ServerContext, "mcpReq">, capabilitiesKey: string): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[capabilitiesKey] as { elicitation?: Record<string, unknown> } | undefined;
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  // { elicitation: {} } means form mode (the spec's default); otherwise form must be named.
  return Object.keys(elicitation).length === 0 || "form" in elicitation;
}

/** What a confirmed tool tells confirmFirst. */
export interface ConfirmRequest {
  tool: string;
  args: Record<string, unknown>;
  /** One or two sentences: exactly what will happen, in plain words. */
  summary: string;
  /** What the person must type to confirm: an email, a name, or a word like CLEAR. */
  expect: string;
  /** How to name it to the person, e.g. "the member's email address". */
  expectLabel: string;
}

export type ConfirmOutcome =
  | { ok: true }
  | { ok: false; result: CallToolResult | InputRequiredResult; refused: boolean };

const refuse = (text: string): ConfirmOutcome => ({ ok: false, refused: true, result: { isError: true, content: [{ type: "text", text }] } });

/**
 * Decides whether a destructive call may go ahead now. Returns ok: true only
 * when this very call carries a valid confirmation for this tool, these
 * arguments, this company and this person. Otherwise it returns what to
 * answer: the confirmation request, or a refusal that says why.
 */
export async function confirmFirst(
  ctx: ServerContext,
  codec: RequestStateCodec<ConfirmState>,
  request: ConfirmRequest,
  confirmation: ConfirmationArg,
  capabilitiesKey: string,
): Promise<ConfirmOutcome> {
  const argsHash = await hashArgs(request.args);
  const nothing = "Nothing was changed.";

  // --- The two-call fallback: the token came back as an argument. ---------
  if (confirmation) {
    let state: ConfirmState;
    try {
      // The same codec checks: the HMAC, the expiry and the binding to this
      // company, this person and this method. Its error is a fixed reason
      // code (malformed, mac, expired, bind), never data.
      state = await codec.verify(confirmation.token, ctx);
    } catch (error) {
      const reason = (error as Error).message;
      const why =
        reason === "expired"
          ? "the confirmation has expired"
          : reason === "bind"
            ? "the confirmation was made for another person or company"
            : "the confirmation token isn't valid";
      return refuse(`Refused: ${why}. ${nothing} Call ${request.tool} again without a confirmation to get a new one, and ask the user.`);
    }
    if (state.v !== 1 || state.tool !== request.tool || state.args !== argsHash) {
      return refuse(`Refused: the confirmation was for a different action or different arguments. ${nothing} Call ${request.tool} again without a confirmation to get a new one.`);
    }
    if (!same(confirmation.typed, state.expect)) {
      return refuse(`Refused: what was typed doesn't match ${request.expectLabel}. ${nothing} Ask the user to type it exactly, then try the second call again.`);
    }
    return { ok: true };
  }

  // --- Elicitation: the answer and our state came back with the retry. ----
  const responses = ctx.mcpReq.inputResponses;
  const raw = ctx.mcpReq.requestState<ConfirmState | string>();
  const hasAnswer = responses !== undefined && Object.keys(responses).length > 0;
  if (hasAnswer || raw !== undefined) {
    // With the verify hook set (src/index.ts), a state that failed the HMAC,
    // expiry or binding never reaches here: the SDK refuses the request with
    // -32602. A retry with answers but NO state is refused here, so nobody
    // can skip the question by inventing an answer.
    if (raw === undefined || typeof raw === "string") {
      return refuse(`Refused: the confirmation came back without its sealed state. ${nothing} Call ${request.tool} again to be asked again.`);
    }
    if (raw.v !== 1 || raw.tool !== request.tool || raw.args !== argsHash) {
      return refuse(`Refused: the confirmation was for a different action or different arguments. ${nothing}`);
    }
    const view = inputResponse(responses, "confirm");
    if (view.kind === "elicit" && view.action !== "accept") {
      // isError: the action did not happen (and a tool with an output
      // schema may only return its structured result when it did).
      return { ok: false, refused: true, result: { isError: true, content: [{ type: "text", text: `Cancelled by the user. ${nothing}` }] } };
    }
    const answer = acceptedContent(responses, "confirm", ConfirmFormSchema);
    if (!answer) return refuse(`Refused: no confirmation answer came back. ${nothing}`);
    if (!same(answer.typed, raw.expect)) {
      return refuse(`Refused: what was typed doesn't match ${request.expectLabel}. ${nothing} Call ${request.tool} again to be asked again.`);
    }
    return { ok: true };
  }

  // --- First call: ask. -----------------------------------------------------
  const state: ConfirmState = { v: 1, tool: request.tool, args: argsHash, expect: request.expect };
  const sealed = await codec.mint(state, ctx);
  if (clientSupportsFormElicitation(ctx, capabilitiesKey)) {
    return {
      ok: false,
      refused: false,
      result: inputRequired({
        requestState: sealed,
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${request.summary} This can't be undone. To confirm, type ${request.expectLabel}: ${request.expect}`,
            requestedSchema: ConfirmFormSchema,
          }),
        },
      }),
    };
  }
  return {
    ok: false,
    refused: false,
    result: {
      // isError: the action has NOT happened, and the model must not report
      // it as done. The text tells it how to finish, with the user.
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Confirmation needed, nothing was changed yet. ${request.summary} This can't be undone.\n` +
            `Ask the user to confirm by typing ${request.expectLabel} (${request.expect}). Then call ${request.tool} again with the SAME arguments plus ` +
            `confirmation: { token: "<confirmation_token>", typed: "<exactly what the user typed>" }. Don't type it for them. ` +
            `The token is valid for ${CONFIRM_TTL_SECONDS / 60} minutes and only for this user, this tool and these arguments.\n` +
            `confirmation_token: ${sealed}`,
        },
      ],
    },
  };
}
