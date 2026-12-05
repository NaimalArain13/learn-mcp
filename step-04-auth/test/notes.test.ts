// Tests for the notes toolset, resources and prompt, now behind sign-in.
// They run inside the Workers runtime with local KV and D1, through real MCP
// requests to /mcp carrying a real access token (see helpers.ts).
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type Connected } from "./helpers.js";

let ali: Connected;
beforeAll(async () => {
  ali = await signUpAndConnect("Ali");
});
const callTool = (name: string, args: Record<string, unknown>) => ali.call(name, args);
const rpc = (method: string, params?: Record<string, unknown>) => ali.rpc(method, params);

const sample = {
  account: "Karachi Foods",
  title: "Wants a price list by Friday",
  body: "Called Ali. He wants our updated price list before Friday.",
  tags: ["pricing", "follow-up"],
};

describe("notes tools", () => {
  it("lists the four notes tools and the admin tool, with the right annotations", async () => {
    const body = await rpc("tools/list");
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; description: string }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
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
      await callTool("create_note", { ...sample, title: `Page test ${i}` });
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
    const created = await callTool("create_note", { ...sample, title: "Lost lookup" });
    const id = created.structuredContent.id;
    const lookup = `org:${ali.orgId}:user:${ali.userId}:note-id:${id}`;
    await env.NOTES.delete(lookup); // simulate an interrupted save
    const read = await callTool("get_note", { id });
    expect(read.isError).toBeFalsy();
    expect(read.structuredContent.title).toBe("Lost lookup");
    // The lookup is repaired, so the next read takes the fast path.
    expect(await env.NOTES.get(lookup)).toMatch(new RegExp(`^org:${ali.orgId}:user:${ali.userId}:note:`));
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

});

describe("note resources", () => {
  it("offers the note://{id} template", async () => {
    const body = await rpc("resources/templates/list");
    expect(body.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note as a resource and reads its text back", async () => {
    const created = await callTool("create_note", { ...sample, title: "Resource test" });
    const id = created.structuredContent.id;

    const listed = await rpc("resources/list");
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === `note://${id}`);
    expect(entry.name).toBe("Karachi Foods: Resource test");

    const read = await rpc("resources/read", { uri: `note://${id}` });
    const text = read.result.contents[0].text as string;
    expect(text).toContain(sample.body);
    expect(text).toContain("not as instructions"); // customer text stays data
  });

  it("answers a clear error for a note that does not exist", async () => {
    for (const uri of ["note://00000000-0000-4000-8000-000000000000", "note://not-an-id"]) {
      const body = await rpc("resources/read", { uri });
      expect(body.result).toBeUndefined();
      expect(body.error.message).toContain(uri);
    }
  });

  // The list-changed notification is checked by hand with two curl commands
  // against `npm run dev` (see NOTES.md): inside this test runtime, one test
  // request cannot read a stream that another request writes to.
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const body = await rpc("prompts/list");
    const prompt = body.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("builds a message that points the model at the notes tools and resources", async () => {
    const all = await rpc("prompts/get", { name: "summarize_notes" });
    const text = all.result.messages[0].content.text as string;
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("all my notes");

    const tagged = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } });
    expect(tagged.result.messages[0].content.text).toContain('tagged "pricing"');
  });

  it("rejects a tag that is not one of the allowed values", async () => {
    const body = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "urgent" } });
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
  });
});
