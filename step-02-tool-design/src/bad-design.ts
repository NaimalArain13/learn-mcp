// A DELIBERATELY BAD tool, kept only for the comparison in
// tool-design-comparison.md. It is never registered on the server.
// Compare it with the four notes tools in index.ts.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Vague name: no user would ever say "do notes stuff".
    "notes",
    {
      // No description, so the model has to guess what this does.
      // Loose schema: any action, any id, any text, no limits.
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        data: z.any(), // `any` on purpose: this is the anti-pattern being shown
      }),
      // No annotations: the host can't tell a read from a delete.
    },
    async ({ action, id, data }) => {
      if (action === "get") return { content: [{ type: "text", text: (await kv.get(id ?? "")) ?? "ERR_404" }] };
      if (action === "del") {
        await kv.delete(id ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "add") {
        await kv.put(crypto.randomUUID(), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      // An opaque failure the model can't recover from.
      throw new Error("bad action");
    },
  );
}
