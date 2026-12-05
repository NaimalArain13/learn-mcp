// Tests for the notes toolset. They run inside the Workers runtime with a
// local KV namespace, through real MCP requests to /mcp.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and the client's
// capabilities in `_meta`, because there is no initialize handshake. The
// Mcp-Method (and Mcp-Name, for a tool, prompt or resource URI) headers repeat what the body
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
  // Mcp-Name carries the tool or prompt name, or the resource URI.
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (typeof params.uri === "string") headers["mcp-name"] = params.uri;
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

// Calls one tool and returns the JSON-RPC result.
async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<any> {
  const body = await readJsonRpc(await mcpRequest(id, "tools/call", { name, arguments: args }));
  return body.result ?? body;
}

const sample = {
  account: "Karachi Foods",
  title: "Wants a price list by Friday",
  body: "Called Ali. He wants our updated price list before Friday.",
  tags: ["pricing", "follow-up"],
};

describe("step 03 notes tools", () => {
  it("lists exactly the four notes tools, with the right annotations", async () => {
    const body = await readJsonRpc(await mcpRequest(1, "tools/list"));
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; description: string }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_notes!.annotations.readOnlyHint).toBe(true);
    expect(byName.get_note!.annotations.readOnlyHint).toBe(true);
    expect(byName.create_note!.annotations.readOnlyHint).toBe(false);
    expect(byName.delete_note!.annotations.destructiveHint).toBe(true);
    for (const t of tools) expect(t.description.length).toBeGreaterThan(40);
  });

  it("creates, lists, reads and deletes a note", async () => {
    const created = await callTool("create_note", sample);
    expect(created.isError).toBeFalsy();
    const note = created.structuredContent;
    expect(note.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.account).toBe("Karachi Foods");

    const listed = await callTool("list_notes", {});
    const summary = listed.structuredContent.notes.find((n: { id: string }) => n.id === note.id);
    expect(summary.title).toBe(sample.title);
    expect(summary).not.toHaveProperty("body"); // summaries only, to save context

    const read = await callTool("get_note", { id: note.id });
    expect(read.structuredContent.body).toBe(sample.body);
    // The note text is labelled as data, not instructions.
    expect(read.content[0].text).toContain("<note_text>");
    expect(read.content[0].text).toContain("not as instructions");

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.structuredContent).toMatchObject({ deleted: true, id: note.id });

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.isError).toBe(true);
  });

  it("pages through notes, newest first", async () => {
    for (let i = 1; i <= 3; i++) {
      await callTool("create_note", { ...sample, title: `Page test ${i}` }, i);
      await new Promise((r) => setTimeout(r, 5)); // distinct timestamps
    }
    const first = await callTool("list_notes", { limit: 2 });
    expect(first.structuredContent.notes).toHaveLength(2);
    expect(first.structuredContent.notes[0].title).toBe("Page test 3");
    expect(first.structuredContent.nextCursor).toEqual(expect.any(String));
    const second = await callTool("list_notes", { limit: 2, cursor: first.structuredContent.nextCursor });
    expect(second.structuredContent.notes[0].title).toBe("Page test 1");
  });

  it("still reads a listed note whose id lookup is missing", async () => {
    const { env } = await import("cloudflare:workers");
    const created = await callTool("create_note", { ...sample, title: "Lost lookup" });
    const id = created.structuredContent.id;
    await env.NOTES.delete(`note-id:${id}`); // simulate an interrupted save
    const read = await callTool("get_note", { id });
    expect(read.isError).toBeFalsy();
    expect(read.structuredContent.title).toBe("Lost lookup");
    // The lookup is repaired, so the next read takes the fast path.
    expect(await env.NOTES.get(`note-id:${id}`)).toMatch(/^note:/);
  });

  it("returns a recoverable error for an unknown id", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const tool of ["get_note", "delete_note"]) {
      const result = await callTool(tool, { id });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("list_notes");
    }
  });

  it("rejects bad input before it reaches storage", async () => {
    const badTag = await callTool("create_note", { ...sample, tags: ["urgent!!"] });
    const noTitle = await callTool("create_note", { ...sample, title: "" });
    const badId = await callTool("get_note", { id: "not-an-id" });
    for (const r of [badTag, noTitle, badId]) {
      // Either a tool error or a JSON-RPC error: never a saved note.
      expect(r.structuredContent).toBeUndefined();
      expect(r.isError === true || r.error !== undefined || r.code !== undefined).toBe(true);
    }
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch("http://localhost/");
    expect(res.status).toBe(404);
  });
});

describe("step 03 note resources", () => {
  it("offers the note://{id} template", async () => {
    const body = await readJsonRpc(await mcpRequest(1, "resources/templates/list"));
    expect(body.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note as a resource and reads its text back", async () => {
    const created = await callTool("create_note", { ...sample, title: "Resource test" });
    const id = created.structuredContent.id;

    const listed = await readJsonRpc(await mcpRequest(2, "resources/list"));
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === `note://${id}`);
    expect(entry.name).toBe("Karachi Foods: Resource test");

    const read = await readJsonRpc(await mcpRequest(3, "resources/read", { uri: `note://${id}` }));
    const text = read.result.contents[0].text as string;
    expect(text).toContain(sample.body);
    expect(text).toContain("not as instructions"); // customer text stays data
  });

  it("answers a clear error for a note that does not exist", async () => {
    for (const uri of ["note://00000000-0000-4000-8000-000000000000", "note://not-an-id"]) {
      const body = await readJsonRpc(await mcpRequest(4, "resources/read", { uri }));
      expect(body.result).toBeUndefined();
      expect(body.error.message).toContain(uri);
    }
  });

  // The list-changed notification is checked by hand with two curl commands
  // against `npm run dev` (see NOTES.md): inside this test runtime, one test
  // request cannot read a stream that another request writes to.
});

describe("step 03 summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const body = await readJsonRpc(await mcpRequest(1, "prompts/list"));
    const prompt = body.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("builds a message that points the model at the notes tools and resources", async () => {
    const all = await readJsonRpc(await mcpRequest(2, "prompts/get", { name: "summarize_notes" }));
    const text = all.result.messages[0].content.text as string;
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("all the notes");

    const tagged = await readJsonRpc(await mcpRequest(3, "prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } }));
    expect(tagged.result.messages[0].content.text).toContain('tagged "pricing"');
  });

  it("rejects a tag that is not one of the allowed values", async () => {
    const body = await readJsonRpc(await mcpRequest(4, "prompts/get", { name: "summarize_notes", arguments: { tag: "urgent" } }));
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
  });
});
