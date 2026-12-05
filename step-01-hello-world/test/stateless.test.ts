// Proves the server keeps no state between requests: 20 calls to `greet`
// run at the same time, and each must get back its own name.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and the client's
// capabilities in `_meta`, because there is no initialize handshake. The
// Mcp-Method (and, for tools/call, Mcp-Name) headers repeat what the body
// says, so proxies can route a request without reading its body.
const PROTOCOL_VERSION = "2026-07-28";

function mcpRequest(id: number, method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    // Real clients always send Host, and the handler checks it to block DNS
    // rebinding. A fetch made inside the test runtime has none, so set it.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
}

// A response may be plain JSON or a short SSE stream; read either.
// `any` because the test pokes into JSON-RPC results of several shapes and
// asserts on them directly; a typo shows up as a failed expectation.
async function readJsonRpc(response: Response): Promise<any> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .at(-1);
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

describe("step 01 MCP server", () => {
  it("lists the greet and get_time tools", async () => {
    const res = await mcpRequest(1, "tools/list");
    expect(res.status).toBe(200);
    const body = await readJsonRpc(res);
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner ${i + 1}`);
    const responses = await Promise.all(
      names.map((name, i) =>
        mcpRequest(i + 1, "tools/call", { name: "greet", arguments: { name } }),
      ),
    );
    const bodies = await Promise.all(responses.map(readJsonRpc));
    bodies.forEach((body, i) => {
      expect(body.id).toBe(i + 1);
      expect(body.result.structuredContent.greeting).toContain(names[i]);
      // No other learner's name may appear in this response.
      for (const other of names) {
        if (other !== names[i]) {
          expect(body.result.structuredContent.greeting).not.toContain(`${other}!`);
        }
      }
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const res = await mcpRequest(1, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });
    const body = await readJsonRpc(res);
    expect(body.result.isError).toBe(true);
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch("http://localhost/");
    expect(res.status).toBe(404);
  });
});
