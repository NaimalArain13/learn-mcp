// Where the notes live: Workers KV, bound as NOTES.
//
// A Worker may run as many copies at once, in many places, and any copy can
// answer the next call. A note kept in a variable would exist only in the copy
// that created it, and vanish when that copy is recycled. KV is shared by every
// copy, so a note written by one is readable by all (within about a minute
// everywhere, because KV is eventually consistent).
//
// From step 4 every key starts with the caller's company and user, built by
// noteScope() in identity.ts from the verified token:
//   org:<orgId>:user:<userId>:note:<inverted time>:<noteId>   the note
//   org:<orgId>:user:<userId>:note-id:<noteId>                id -> full key
// Every function takes that `scope` and only reads, lists or deletes keys
// under it, so one user's call can never reach another user's notes, even
// with the right note id.

import { z } from "zod";

// One schema gives the TypeScript type, the runtime check and the JSON Schema.
export const NOTE_TAGS = ["follow-up", "pricing", "order", "meeting", "complaint", "general"] as const;

export const NoteSchema = z.object({
  id: z.string(),
  account: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.enum(NOTE_TAGS)),
  createdAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

// What list_notes returns per note: enough to choose one, not the full body.
export const NoteSummarySchema = NoteSchema.pick({
  id: true,
  account: true,
  title: true,
  tags: true,
  createdAt: true,
});
export type NoteSummary = z.infer<typeof NoteSummarySchema>;

// The kinds of key under a user's scope.
const NOTE = "note:";
const NOTE_ID = "note-id:";

// Keys sort by time, newest first: KV lists keys in lexicographic order, so the
// key starts with (a large number minus the creation time), zero-padded.
function keyFor(scope: string, createdAt: Date, id: string): string {
  const inverted = (9_999_999_999_999 - createdAt.getTime()).toString().padStart(13, "0");
  return `${scope}${NOTE}${inverted}:${id}`;
}

// The id is part of the key, so a second key maps an id to its full key.
const idKey = (scope: string, id: string) => `${scope}${NOTE_ID}${id}`;

export async function createNote(
  kv: KVNamespace,
  scope: string,
  input: Pick<Note, "account" | "title" | "body" | "tags">,
): Promise<Note> {
  const now = new Date();
  const note: Note = { id: crypto.randomUUID(), createdAt: now.toISOString(), ...input };
  const key = keyFor(scope, now, note.id);
  const summary: NoteSummary = NoteSummarySchema.parse(note);
  // Write the id lookup first. If the second write fails, the note never
  // shows up in list_notes, so the model can't be handed an id it can't read.
  await kv.put(idKey(scope, note.id), key);
  // The summary rides along as metadata, so listing needs no extra reads.
  await kv.put(key, JSON.stringify(note), { metadata: summary });
  return note;
}

// Finds a note's full key from its id. Normally one read of the id lookup.
// If that lookup is missing (an interrupted save, or KV not yet showing the
// write in this location), fall back to scanning the listed keys, which end
// in ":<id>", and repair the lookup so the next read is fast again.
async function findKey(kv: KVNamespace, scope: string, id: string): Promise<string | null> {
  const key = await kv.get(idKey(scope, id));
  // The lookup lives under the same scope, but check its value anyway: a key
  // outside this user's notes is never followed.
  if (key) return key.startsWith(`${scope}${NOTE}`) ? key : null;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: `${scope}${NOTE}`, cursor });
    const match = page.keys.find((k) => k.name.endsWith(`:${id}`));
    if (match) {
      await kv.put(idKey(scope, id), match.name);
      return match.name;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return null;
}

export async function getNote(kv: KVNamespace, scope: string, id: string): Promise<Note | null> {
  const key = await findKey(kv, scope, id);
  if (!key) return null;
  const raw = await kv.get(key);
  if (!raw) return null;
  // Parse what comes back from storage too, rather than trusting its shape.
  return NoteSchema.parse(JSON.parse(raw));
}

export async function deleteNote(kv: KVNamespace, scope: string, id: string): Promise<Note | null> {
  const key = await findKey(kv, scope, id);
  if (!key) return null;
  const raw = await kv.get(key);
  const note = raw ? NoteSchema.parse(JSON.parse(raw)) : null;
  await kv.delete(key);
  await kv.delete(idKey(scope, id));
  return note;
}

export async function listNotes(
  kv: KVNamespace,
  scope: string,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list<NoteSummary>({ prefix: `${scope}${NOTE}`, limit, cursor });
  const notes = page.keys
    .map((k) => NoteSummarySchema.safeParse(k.metadata))
    .filter((r) => r.success)
    .map((r) => r.data);
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
