// Step 06: the sales server, production-ready.
//
// Every /mcp request must carry an access token issued by our own Better Auth
// server (src/auth.ts). The token names the user and the company they chose
// when they connected; the role is looked up on every request
// (src/identity.ts). Sign-in data stays in D1; business data lives in Neon
// Postgres, reached through Cloudflare Hyperdrive as the least-privileged
// role stockroom_app (src/db.ts).
//
// Every tool runs its queries through forTenant(identity, ...): one
// transaction with the company set by set_config(..., true), so row-level
// security (db/migrations/006) hides every other company's rows even if a
// query forgets its org_id filter.
//
// Paging and writing orders:
// - list_orders: orders newest first, with filters and cursor pagination;
// - get_order: one order with its lines;
// - get_sales_summary: totals by month, product or customer;
// - create_order: a new order and its lines, in one transaction.
// Explaining the data, unchanged from step 5:
// - describe_schema: the tables, columns and keys, so the model can explain
//   the design;
// - answer_business_question: one of ten named questions, each a fixed,
//   parameterized query in src/sales.ts;
// - compare_designs: one question asked of the old flat spreadsheet and of
//   the normalized tables, with the anomalies the flat design causes.
// Admins also get list_company_members, unchanged from step 4.

import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, mcpResource, type AuthEnv } from "./auth.js";
import { forTenant } from "./db.js";
import { resolveIdentity, type Identity } from "./identity.js";
import { servePage } from "./pages.js";
import {
  COMPARISONS,
  COMPARISON_NAMES,
  QUESTIONS,
  QUESTION_NAMES,
  RowSchema,
  TableSchema,
  answerQuestion,
  compareDesigns,
  describeSchema,
  type Row,
} from "./sales.js";
import {
  OrderDetailSchema,
  OrderSummarySchema,
  SUMMARY_GROUP_NAMES,
  createOrder,
  decodeCursor,
  getOrder,
  listOrders,
  salesSummary,
} from "./orders.js";

// A clear, recoverable error: says what went wrong and what to do next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The identity travels from the auth check to the server factory inside the
// SDK's AuthInfo, which the handler passes through untouched.
function identityFrom(ctx: McpRequestContext): Identity {
  const identity = ctx.authInfo?.extra?.identity as Identity | undefined;
  // Never reached through fetch() below, which always sets it. Failing loudly
  // beats serving data with no owner.
  if (!identity) throw new Error("No verified identity for this request.");
  return identity;
}

// A whole day, written YYYY-MM-DD.
const Day = z.iso.date();

/** Rows as a short plain-text table, so the text summary is readable too. */
function rowsAsText(rows: Row[], max = 20): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0]!);
  const lines = rows.slice(0, max).map((r) => columns.map((c) => String(r[c] ?? "")).join(" | "));
  const more = rows.length > max ? `\n... and ${rows.length - max} more row(s) in the structured result.` : "";
  return [columns.join(" | "), ...lines].join("\n") + more;
}

/**
 * Runs a database call and turns a failure into a clear, recoverable error.
 * The message names no table or connection detail, only what to do next.
 */
async function fromDatabase<T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: ReturnType<typeof toolError> }> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    // Log the Postgres error code only. A message or detail can quote the
    // row that failed (a customer's email in a unique-key error, say), and
    // logs must never hold another company's data (book lesson 19.10).
    console.error("Database call failed", { code: (error as { code?: string }).code ?? "unknown" });
    return { ok: false, error: toolError("The sales database didn't answer just now. Wait a few seconds and try the same call again.") };
  }
}

// Builds a fresh server for every request, so nothing from one request can
// leak into another. Business data lives in Neon, never in a variable. Every
// query below runs inside forTenant(identity, ...) and is filtered by
// identity.orgId, the company from the verified token: no tool takes a
// company id as input.
function createServer(ctx: McpRequestContext): McpServer {
  const identity = identityFrom(ctx);
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the sales database is designed: each table, what it is for, its columns and its keys (primary, unique and foreign). " +
        "Use this when the user asks how the data is organized, what a table or column means, how tables link, or why it is designed this way. " +
        "It returns structure only, never rows; to answer a question about sales, use answer_business_question.",
      inputSchema: z.object({}),
      outputSchema: z.object({ tables: z.array(TableSchema) }),
      annotations: readOnly,
    },
    async () => {
      const result = await fromDatabase(() => forTenant(identity, describeSchema));
      if (!result.ok) return result.error;
      const tables = result.value;
      const text = tables
        .map((t) => `${t.table}: ${t.purpose}\n  columns: ${t.columns.map((c) => c.name).join(", ")}\n  keys: ${t.keys.join("; ")}`)
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );

  const questionList = QUESTION_NAMES.map((q) => `${q} (${QUESTIONS[q].description})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the signed-in user's company's sales from the database. Pick the closest named question: " +
        questionList +
        ". Optionally limit it to a period with from and to (whole days, YYYY-MM-DD, both included), for example last month. " +
        "If none of the questions fits, say so rather than guessing.",
      inputSchema: z
        .object({
          question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
          from: Day.optional().describe("First day to include, YYYY-MM-DD. Leave out to start at the first sale."),
          to: Day.optional().describe("Last day to include, YYYY-MM-DD. Leave out to go up to the latest sale."),
          limit: z.number().int().min(1).max(50).default(10).describe("Most rows to return, 1 to 50. Defaults to 10."),
        })
        .refine((i) => !i.from || !i.to || i.from <= i.to, { message: "from must be on or before to.", path: ["from"] }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        title: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        rows: z.array(RowSchema),
      }),
      annotations: readOnly,
    },
    async ({ question, from, to, limit }) => {
      const period = { from: from ?? null, to: to ?? null };
      const result = await fromDatabase(() => forTenant(identity, (db) => answerQuestion(db, identity.orgId, question, period, limit)));
      if (!result.ok) return result.error;
      const rows = result.value;
      const span = from || to ? ` from ${from ?? "the start"} to ${to ?? "the latest sale"}` : "";
      const text = rows.length
        ? `${QUESTIONS[question].title}${span}:\n${rowsAsText(rows)}`
        : `No sales match ${QUESTIONS[question].title.toLowerCase()}${span}. Your company may have no sales data yet, or none in that period.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title: QUESTIONS[question].title, period, rows },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Ask one question of both the old flat sales spreadsheet and the normalized tables, and list the differences and anomalies the flat design causes " +
        "(for example a customer with two cities, or a product in two categories). " +
        "Use this when the user asks why the old spreadsheet gave odd answers, or why the database is normalized. Questions: " +
        COMPARISON_NAMES.map((q) => `${q} (${COMPARISONS[q]})`).join("; ") +
        ".",
      inputSchema: z.object({ question: z.enum(COMPARISON_NAMES).describe("Which question to ask of both designs.") }),
      outputSchema: z.object({
        question: z.enum(COMPARISON_NAMES),
        asked: z.string(),
        flat: z.array(RowSchema),
        normalized: z.array(RowSchema),
        anomalies: z.array(z.string()),
      }),
      annotations: readOnly,
    },
    async ({ question }) => {
      const result = await fromDatabase(() => forTenant(identity, (db) => compareDesigns(db, identity.orgId, question)));
      if (!result.ok) return result.error;
      const c = result.value;
      const text = [
        `Question: ${c.asked}`,
        c.anomalies.length ? `Anomalies in the flat spreadsheet:\n${c.anomalies.map((a) => `- ${a}`).join("\n")}` : "No differences found.",
        `Flat spreadsheet:\n${rowsAsText(c.flat)}`,
        `Normalized tables:\n${rowsAsText(c.normalized)}`,
      ].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: { ...c } };
    },
  );

  // -------------------------------------------------------------------------
  // Paging, summarizing and writing orders (step 6)

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company's orders, newest first, one page at a time: reference, date, customer, number of lines and total. " +
        "Narrow it with from and to (whole days, YYYY-MM-DD, both included), customer (part of a name or email) and product (part of a product name). " +
        "The first page also gives the count and revenue of everything that matches. If next_cursor is not null there are more orders: " +
        "call again with the same filters and cursor set to next_cursor. Don't page through everything to answer a total; " +
        "use get_sales_summary for totals and get_order for one order's lines.",
      inputSchema: z
        .object({
          from: Day.optional().describe("First day to include, YYYY-MM-DD."),
          to: Day.optional().describe("Last day to include, YYYY-MM-DD."),
          customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name or email, for example 'karachi'."),
          product: z.string().trim().min(1).max(100).optional().describe("Part of a product's name: only orders with that product."),
          cursor: z.string().min(1).max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
          limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
        })
        .refine((i) => !i.from || !i.to || i.from <= i.to, { message: "from must be on or before to.", path: ["from"] }),
      outputSchema: z.object({
        orders: z.array(OrderSummarySchema),
        next_cursor: z.string().nullable(),
        matching: z.object({ orders: z.number(), revenue: z.number() }).nullable(),
      }),
      annotations: readOnly,
    },
    async ({ from, to, customer, product, cursor, limit }) => {
      const position = cursor ? decodeCursor(cursor) : null;
      if (cursor && !position) {
        return toolError("That cursor isn't valid. Leave cursor out to start from the first page, or pass next_cursor exactly as the last page returned it.");
      }
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      const result = await fromDatabase(() => forTenant(identity, (db) => listOrders(db, identity.orgId, filters, position, limit)));
      if (!result.ok) return result.error;
      const page = result.value;
      const head = page.matching
        ? `${page.matching.orders} order(s) match, worth ${page.matching.revenue.toFixed(2)} in total. `
        : "";
      const text = page.orders.length
        ? `${head}This page has ${page.orders.length}:\n` +
          page.orders.map((o) => `${o.order_ref} | ${o.date} | ${o.customer} | ${o.lines} line(s) | ${o.total.toFixed(2)}`).join("\n") +
          (page.next_cursor ? `\nMore orders: call list_orders again with cursor "${page.next_cursor}".` : "\nThat's the last page.")
        : "No orders match. Try wider dates or a shorter customer or product name.";
      return { content: [{ type: "text", text }], structuredContent: { ...page } };
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description:
        "Get one order of the signed-in user's company by its reference (for example SR-1042): date, customer, every line with quantity and the price paid, and the total.",
      inputSchema: z.object({
        order_ref: z.string().trim().toUpperCase().regex(/^SR-\d{1,12}$/, "An order reference looks like SR-1042.").describe("The order's reference, like SR-1042."),
      }),
      outputSchema: z.object({ order: OrderDetailSchema }),
      annotations: readOnly,
    },
    async ({ order_ref }) => {
      const result = await fromDatabase(() => forTenant(identity, (db) => getOrder(db, identity.orgId, order_ref)));
      if (!result.ok) return result.error;
      const order = result.value;
      // One message for "doesn't exist" and "belongs to another company".
      if (!order) return toolError(`No order ${order_ref} in your company. Check the reference with list_orders.`);
      const text =
        `${order.order_ref} on ${order.date} for ${order.customer} (${order.city}):\n` +
        order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price.toFixed(2)} = ${l.line_total.toFixed(2)}`).join("\n") +
        `\nTotal: ${order.total.toFixed(2)}`;
      return { content: [{ type: "text", text }], structuredContent: { order } };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals for the signed-in user's company: number of orders, revenue and average order value, plus a breakdown by month, product or customer " +
        "(by: month, product or customer; products and customers come biggest first). Optionally limit it to a period with from and to (YYYY-MM-DD). " +
        "Use this for totals and trends instead of paging through list_orders.",
      inputSchema: z
        .object({
          by: z.enum(SUMMARY_GROUP_NAMES).default("month").describe("How to break the totals down: month, product or customer."),
          from: Day.optional().describe("First day to include, YYYY-MM-DD."),
          to: Day.optional().describe("Last day to include, YYYY-MM-DD."),
          limit: z.number().int().min(1).max(50).default(12).describe("Most breakdown rows, 1 to 50. Defaults to 12."),
        })
        .refine((i) => !i.from || !i.to || i.from <= i.to, { message: "from must be on or before to.", path: ["from"] }),
      outputSchema: z.object({
        by: z.enum(SUMMARY_GROUP_NAMES),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        totals: z.object({ orders: z.number(), revenue: z.number(), average_order_value: z.number() }),
        rows: z.array(RowSchema),
      }),
      annotations: readOnly,
    },
    async ({ by, from, to, limit }) => {
      const period = { from: from ?? null, to: to ?? null };
      const result = await fromDatabase(() => forTenant(identity, (db) => salesSummary(db, identity.orgId, by, period, limit)));
      if (!result.ok) return result.error;
      const s = result.value;
      const text =
        `${s.totals.orders} order(s), revenue ${s.totals.revenue.toFixed(2)}, average order ${s.totals.average_order_value.toFixed(2)}.\n` +
        `By ${by}:\n${rowsAsText(s.rows)}`;
      return { content: [{ type: "text", text }], structuredContent: { ...s } };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for the signed-in user's company: an existing customer (exact email or exact name) and one or more products " +
        "(exact names) with quantities. Each line is priced at the product's current list price. The order gets the next SR- reference. " +
        "The order and all its lines are saved together, or not at all. Confirm the customer, products and quantities with the user before calling.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(200).describe("The customer's exact email or exact name."),
        ordered_on: Day.optional().describe("The order date, YYYY-MM-DD, not in the future. Defaults to today."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("The product's exact name."),
              quantity: z.number().int().min(1).max(10_000).describe("How many, 1 to 10,000."),
            }),
          )
          .min(1)
          .max(20)
          .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
            message: "Each product may appear once. Add the quantities together instead.",
          })
          .describe("The order lines, 1 to 20, each product once."),
      }),
      outputSchema: z.object({ order: OrderDetailSchema }),
      // It writes, but adds rather than changes or deletes, so it isn't
      // destructive. Calling it twice makes two orders: not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, ordered_on, items }) => {
      const today = new Date().toISOString().slice(0, 10);
      const day = ordered_on ?? today;
      if (day > today) return toolError(`The order date ${day} is in the future. Use today (${today}) or an earlier day.`);
      const result = await fromDatabase(() => forTenant(identity, (db) => createOrder(db, identity.orgId, { customer, ordered_on: day, items })));
      if (!result.ok) return result.error;
      const outcome = result.value;
      if (!outcome.ok) return toolError(outcome.message);
      const { order } = outcome;
      const text =
        `Created ${order.order_ref} on ${order.date} for ${order.customer}:\n` +
        order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price.toFixed(2)} = ${l.line_total.toFixed(2)}`).join("\n") +
        `\nTotal: ${order.total.toFixed(2)}`;
      return { content: [{ type: "text", text }], structuredContent: { order } };
    },
  );

  // Admin-only. It's listed for everyone, and the role is checked here, on
  // every call: hiding a tool from a list never stops someone calling it by
  // name. The role comes from the member table on this request, not from the
  // token, so a demotion takes effect at once.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List the people in the signed-in user's company, with their email and role (member or admin). " +
        "Only company admins may use this; for anyone else it returns a 403 Forbidden error. " +
        "Use it when an admin asks who is in their company or who has which role.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (identity.role !== "admin") {
        return toolError(
          "403 Forbidden: only an admin of your company can list its members. Your role is member. Ask a company admin if you need this.",
        );
      }
      // The company comes from the verified token, never from tool input.
      const { results } = await env.DB.prepare(
        `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
           FROM "member" m JOIN "user" u ON u."id" = m."userId"
          WHERE m."organizationId" = ?
          ORDER BY m."createdAt" LIMIT 100`,
      )
        .bind(identity.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((m) => ({ ...m, joinedAt: new Date(m.joinedAt).toISOString() }));
      const lines = members.map((m) => `- ${m.name} <${m.email}> · ${m.role}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  return server;
}

// The handler is created once, when the Worker starts. It holds no request
// data: for each request it calls createServer() with that request's verified
// identity to get a fresh server.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

/** A JSON-RPC error response, the shape MCP clients expect from /mcp. */
function jsonRpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32_003, message }, id: null }, { status });
}

/**
 * Serves /mcp for a caller whose token has already been verified. Kept apart
 * from the token check so the tests can drive it with a known identity.
 */
export async function serveMcp(request: Request, env: Env, claims: unknown): Promise<Response> {
  const result = await resolveIdentity(env.DB, claims);
  if (!result.ok) return jsonRpcError(result.status, result.message);
  const { identity } = result;
  return mcpHandler.fetch(request, {
    authInfo: {
      // The handler passes this through to createServer() untouched; it does
      // no token checks of its own.
      token: "verified",
      clientId: identity.clientId,
      scopes: [],
      extra: { identity },
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The auth instance is built per request (see createAuth in auth.ts).
    const auth = createAuth(env as AuthEnv);

    // Better Auth's API (sign-in, authorize, token, JWKS...) and the discovery
    // documents clients read after a 401:
    //   /.well-known/oauth-protected-resource/mcp   which auth server guards /mcp
    //   /.well-known/oauth-authorization-server/... where to sign in and get tokens
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in, choose-company and consent pages.
    const pageResponse = servePage(request);
    if (pageResponse) return pageResponse;

    if (url.pathname === "/mcp") {
      // Checks the bearer token's signature (against our own JWKS), issuer,
      // audience (must be this /mcp resource) and expiry. With no valid token
      // it answers 401 with a WWW-Authenticate header pointing at the
      // protected-resource metadata, which is how a client learns where to
      // send the user to sign in.
      const protectedMcp = requireMcpAuth(auth, (req, claims) => serveMcp(req, env, claims), {
        resource: mcpResource(env.BETTER_AUTH_URL),
      });
      return protectedMcp(request);
    }

    if (url.pathname === "/") {
      return new Response("Stockroom sales MCP server (step 06). Connect your AI app to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
