# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.naimal-mcp.workers.dev/mcp

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. `createMcpHandler` is created once at module level and builds a fresh `McpServer` per request with four tools: `list_notes`, `get_note`, `create_note`, `delete_note`. Tools reach KV through `env` from `cloudflare:workers`. |
| `src/notes-store.ts` | Reads and writes notes in Workers KV (binding `NOTES`). Zod schemas for a note and a note summary. Keys sort newest first; summaries are stored as KV metadata so listing needs no extra reads. A second key maps each id to its note; if it is missing, `get_note` finds the note by listing and repairs it. |
| `src/bad-design.ts` | A deliberately bad `notes` tool, never registered, for the comparison. |
| `tool-design-comparison.md` | Why the good tools get called correctly more often. |
| `test/notes.test.ts` | 7 tests in the Workers runtime: tool list and annotations, create/list/get/delete, paging, a note whose id lookup is missing, not-found errors, bad input rejected, 404 outside `/mcp`. |
| `wrangler.jsonc` | Worker `learn-mcp-step-02`, `compatibility_date` 2026-12-05, KV binding `NOTES`. |

Wrangler is 4.171.0 and `@cloudflare/vitest-plugin` 1.10.3 here (step 01 had 4.169.0 and 1.10.0): the older runtime only supported compatibility dates up to 2026-12-04.

## Tests

`npm test` runs **7 tests**, all passing, inside the Workers runtime.

| File | Tests | What they check |
| --- | --- | --- |
| `test/notes.test.ts` | 7 | The tool list and annotations, create/list/get/delete, paging, a note whose id lookup is missing, not-found errors, bad input rejected, and 404 outside `/mcp`. |

## Why the notes can't live in memory

Cloudflare runs many copies of the Worker, in many places, and any copy may answer the next call. A note kept in a variable exists only in the copy that created it, and is gone when that copy is recycled. KV is shared by every copy. It is eventually consistent: a new note can take up to a minute to show up in other regions, which is fine for notes.

## Run, test, deploy

From WSL, inside `step-02-tool-design/`:

```bash
npm install
npm run typecheck
npm test
npm run dev        # http://localhost:8787/mcp
npx wrangler kv namespace create learn-mcp-step-02-notes   # paste the id into wrangler.jsonc
npm run deploy
```

## Practice questions

Practice: 1 B, 2 A, 3 B, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

3 wrong, answer C

## Reflection

- **What I learned:** The model chooses a tool only from its name, description and schema. I asked "Write down that Ali…" without naming a tool, and Claude still picked `create_note`, because the model understand the intent and gets the write tool because the request and create tool description intent matches. I also learned that notes can't live in the Worker's memory, because a server is not a single program that run on one computer. Cloudflare can run different copies of a worker in different data centres around the world and a request can go to any copy also it may fails because a copy can also be shut down or replaced at any moment. That's why the better option is KV which is a shared filing store that every copy can open. 
- **What was hard and how I got past it:**`get_note` failing on one note was hardest. I worked it out by reading the tool log bottom-up showed Claude used the right tools, so the bug was in how the note was stored, not in the tool design., and next time I will first read the tool calls, to tell a model mistake from a code bug.
- **What I will learn next on my own:** I got practice question 3 wrong, so I will read up on 17.2 How does the model pick the right tool?. I also want to understand how KV's delay in showing new data everywhere ("eventual consistency") works, since I saw a version of that today before step 3.
