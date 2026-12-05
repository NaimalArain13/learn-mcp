// Step 05: the sales server on Neon, behind the same sign-in.
//
// Every /mcp request must carry an access token issued by our own Better Auth
// server (src/auth.ts). The token names the user and the company they chose
// when they connected; the role is looked up on every request
// (src/identity.ts). Sign-in data stays in D1; business data now lives in
// Neon Postgres (src/db.ts), in the 3NF tables db/migrations/ creates.
//
// Stockroom's customers want to ask about their sales. Three read-only tools
// answer from Neon, always inside the caller's company:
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
import { withDb } from "./db.js";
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
    console.error("Database call failed:", (error as Error).message);
    return { ok: false, error: toolError("The sales database didn't answer just now. Wait a few seconds and try the same call again.") };
  }
}

// Builds a fresh server for every request, so nothing from one request can
// leak into another. Business data lives in Neon, never in a variable. Every
// query below is filtered by identity.orgId, the company from the verified
// token: no tool takes a company id as input.
function createServer(ctx: McpRequestContext): McpServer {
  const identity = identityFrom(ctx);
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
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
      const result = await fromDatabase(() => withDb(env.DATABASE_URL, describeSchema));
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
      const result = await fromDatabase(() => withDb(env.DATABASE_URL, (db) => answerQuestion(db, identity.orgId, question, period, limit)));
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
      const result = await fromDatabase(() => withDb(env.DATABASE_URL, (db) => compareDesigns(db, identity.orgId, question)));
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
      return new Response("Stockroom sales MCP server (step 05). Connect your AI app to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
