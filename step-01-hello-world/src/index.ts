// Step 01: a minimal remote MCP server on Cloudflare Workers.
//
// The Worker answers MCP requests at /mcp over Streamable HTTP. It is
// stateless: since the 2026-07-28 spec there are no protocol sessions, so
// every request carries everything the server needs, and any copy of this
// Worker, anywhere in the world, can answer it.

import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Builds a brand-new MCP server with its tools. The handler below calls this
// once for every request, so nothing from one request (a user's name, a
// half-finished call) can leak into another. Anything that must last between
// calls belongs in a store such as KV or a database, never in a variable.
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet, welcome or say hi to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // The tool only builds a string: it reads nothing and changes nothing.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a specific time zone. Use this when the user asks what time or date it is, here or somewhere else.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe(
            "An IANA time zone name such as 'Asia/Karachi' or 'America/New_York'. Leave it out for UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      // Not idempotent: the answer changes every second.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can fix the argument and retry.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Use an IANA name such as "Europe/London" or "Asia/Karachi".`,
            },
          ],
        };
      }
      const result = { timezone: zone, iso: now.toISOString(), formatted };
      return {
        content: [{ type: "text", text: `It is ${formatted} (${zone}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}

// The handler is created once, when the Worker starts. It holds no request
// data: for each request it calls createServer() to get a fresh server.
// It serves /mcp only and answers other paths with 404.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
