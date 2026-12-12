// The one place a widget talks to the host, using only the standard MCP Apps
// API (@modelcontextprotocol/ext-apps): nothing Claude-only or ChatGPT-only,
// so the same widget works in both.
//
// - The host sends the tool's input and result: ontoolinput, ontoolresult.
// - The widget calls tools on OUR server through the host: callServerTool.
//   The host sends that call to /mcp with the user's own token, so the server
//   resolves the company again and row-level security applies, exactly as
//   for a call the model makes. The widget never holds a token or a company id.
// - The host's theme, colours and fonts arrive in the host context, and
//   useHostStyles applies them to this page as CSS variables.

import { useCallback, useState } from "react";
import { useApp, useHostStyles, type App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import type { CallOutcome } from "./types.ts";

type ToolResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };

/** The text of a result's first text block: our tools put their message there. */
export function resultText(result: ToolResult): string {
  return result.content?.find((c) => c.type === "text")?.text ?? "Something went wrong, and the server didn't say what.";
}

export interface StockroomApp<T> {
  app: App | null;
  /** The structured result of the tool call that opened this widget. */
  data: T | null;
  /** The arguments the model called the tool with. */
  input: Record<string, unknown> | null;
  /** A message to show instead of the data (tool error, cancelled, no connection). */
  error: string | null;
  hostContext: McpUiHostContext | undefined;
  /** Calls a tool on our server through the host. */
  callTool<R>(name: string, args: Record<string, unknown>): Promise<CallOutcome<R>>;
}

export function useStockroomApp<T>(name: string): StockroomApp<T> {
  const [data, setData] = useState<T | null>(null);
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows what we render, so the chat never shows a
    // scrollbar inside a scrollbar.
    autoResize: true,
    // Handlers are set before connecting, so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments as Record<string, unknown> | undefined) ?? {});
      created.ontoolresult = (result) => {
        if (result.isError) {
          setError(resultText(result));
        } else {
          setError(null);
          setData((result.structuredContent as T | undefined) ?? null);
        }
      };
      created.ontoolcancelled = () => setError("The request was cancelled before it finished.");
      created.onhostcontextchanged = (ctx) => setHostContext((prev) => ({ ...prev, ...ctx }));
    },
  });

  // Theme (light or dark), the host's colour and font variables.
  useHostStyles(app, app?.getHostContext());

  const callTool = useCallback(
    async <R,>(tool: string, args: Record<string, unknown>): Promise<CallOutcome<R>> => {
      if (!app) return { ok: false, message: "Still connecting to the chat. Try again in a moment." };
      try {
        const result = await app.callServerTool({ name: tool, arguments: args });
        if (result.isError) return { ok: false, message: resultText(result) };
        return { ok: true, data: result.structuredContent as R };
      } catch {
        // The host refused or the network failed: say what to do next.
        return { ok: false, message: "The request didn't reach the server. Check your connection and try again." };
      }
    },
    [app],
  );

  return {
    app,
    data,
    input,
    error: error ?? (connectError ? "This screen couldn't connect to the chat. The answer above has the same data as text." : null),
    hostContext: hostContext ?? app?.getHostContext(),
    callTool,
  };
}
