# Step 03 notes

Live `/mcp` URL: https://learn-mcp-step-03.naimal-mcp.workers.dev/mcp

## Watching the list-changed notification (against `npm run dev`)

Run `npm run dev` in one WSL terminal, then open two more.

**Terminal 2: hold a `subscriptions/listen` stream open**

```bash
curl -N http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2026-07-28' \
  -H 'mcp-method: subscriptions/listen' \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}}}'
```

It prints `notifications/subscriptions/acknowledged` and then waits.

**Terminal 3: create a note while the stream is open**

```bash
curl http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2026-07-28' \
  -H 'mcp-method: tools/call' \
  -H 'mcp-name: create_note' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"account":"Karachi Foods","title":"Notify test","body":"Testing the list-changed notification."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}}}'
```

Terminal 2 then prints `notifications/resources/list_changed`. Stop it with Ctrl+C.

What I saw: 
```
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":1}}}
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":1}}} 

```

## Why the notification only reaches streams on the same handler (in my words)

- Where does `notify.resourcesChanged()` send the event? Only to the clients whose listen stream is open on the same copy of the Worker.
- What happens when Cloudflare runs my Worker as many copies? A client on another copy never finds out what changed, so it keeps working with a stale resource list, because the note was changed through a different copy.
- Why is that fine for this step? Here I only tested the notification locally (`npm run dev`), where there is just one copy.

## The summarize_notes prompt, and why skills took over

`summarize_notes` takes one optional argument, `tag` (one of the six note tags). It returns one user message telling the model to page through `list_notes`, use any attached `note://` resources, read the rest with `get_note`, and write a summary grouped by account with follow-ups at the end.

**Why MCP prompts are rarely used today.** A prompt only helps if the client shows it, and the person remembers it is there and picks it. Clients show prompts in different places (a slash menu, an attach menu) or not at all, so a server can't count on users ever seeing them. A prompt also does nothing on its own: it only writes the opening message, so the same text could just as well be typed or saved somewhere else. That is why few servers ship prompts now, even though they are still in the spec.

**How a skill served over MCP (step 10) differs.**

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task matches the skill's short description |
| When it loads | Only when the user runs it | Only its name and description are listed at first; the model reads the full instructions (a `skill://` resource) when it needs them |
| Across clients | Works only where the client shows prompts | Built on resources and tools, which most clients support, so the know-how reaches the model even when there is no prompt menu |

So a skill puts the procedure in front of the model at the moment it is needed, without the user having to know it exists.


## Tool, resource or prompt?

The test for each feature is who should decide when it is used: the model (tool), the app or user (resource), or the user (prompt).

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides when it needs to find a note, and chooses `limit` and `cursor` to page. It is read-only, so `readOnlyHint` lets clients run it without asking. |
| `get_note` | Tool | The model decides which note it needs mid-task (for example while running `summarize_notes`). It overlaps the `note://` resource on purpose: some clients don't show resources yet, so the tool keeps the data reachable everywhere. |
| `create_note` | Tool | It changes data. Anything with a side effect must be a tool, because resources and prompts are read-only. |
| `delete_note` | Tool | It changes data and can't be undone, so it is a tool with `destructiveHint`, which lets the client ask the user first. |
| `note://{id}` | Resource (template) | A note is fixed data at a stable address. A rep attaches the note they mean on purpose, instead of hoping the model fetches the right one. |
| `summarize_notes` | Prompt | A task a manager repeats and starts on purpose, with one choice (the tag). It only writes the opening message; the tools do the work. |

**Suggestions for what should move or change**

- **Move `summarize_notes` to a skill in step 10.** As a skill, the model loads the weekly-summary procedure whenever someone asks for a summary, in any client, without anyone finding a prompt menu. Keep the prompt until then, because this step teaches it.
- **Add an optional `tag` filter to `list_notes`.** The prompt asks the model to filter by tag itself, which wastes context once there are many notes. Better to do this in step 4 or later, so step 03 stays focused.
- **Keep `get_note` and the resource side by side.** It looks like duplication, but it is what makes the server portable across Claude and ChatGPT.
- **Nothing should move from a tool to a resource.** `list_notes` takes paging arguments the model chooses, so it fits a tool better than the resource list.

My own view: I agree with every row. get_note looks like a duplicate of the resource, but I'd keep it, because ChatGPT didn't show resources in my test.

## Tests

`npm test` runs **13 tests**, all passing, inside the Workers runtime.

| File | Tests | What they check |
| --- | --- | --- |
| `test/notes.test.ts` | 13 | Notes tools (7): tool list and annotations, create/list/get/delete, paging, a missing id lookup, unknown id, bad input, 404 outside `/mcp`. Resources (3): the `note://{id}` template, a new note listed and read back, a clear error for a missing note. The `summarize_notes` prompt (3): listed with its optional tag, the message it builds, a bad tag rejected. |

## Testing in clients

ChatGPT: the prompt and resources did not show (even after refresh), so I used the tools instead.

## Practice questions

Practice: 1 B, 2 B, 3 B, 4 C, 5 D, 6 A, 7 C, 8 C, 9 _, 10 B

Marked: 6 of 10 right (3, 4, 5, 6, 8, 10). Wrong or blank:

- **1** (I said B, answer D): resources are not read by the model on its own; the host app or the user chooses which to attach. Reread [Field guide F8](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail).
- **2** (I said B, answer A): a menu item a person picks, with an argument, is a prompt. A resource template is data the app attaches. Reread F8.
- **7** (I said C, answer B): clients differ in how they show resources and prompts, so keep tools as a path to the same data. Resources work over remote HTTP too, not only stdio. Reread [17.1](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/mcp-in-one-picture/).
- **9** (blank, answer D): customer text is untrusted wherever it appears, including in resources. Reread [17.7](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/untrusted-output/).


## Reflection

- **What I learned:** Before this step I thought every feature had to be a tool. Now I know that the model picks tools, the user picks resources, and the user picks prompts. So I can design a feature by its job: read-only data becomes a resource, a ready-made template becomes a prompt, and anything that performs CRUD on live data becomes a tool.
- **What was hard and how I got past it:** The hardest part was that ChatGPT did not show me my resources or prompts. After some research I found that ChatGPT only shows tools, so I used the MCP Inspector to test the resources and the prompt instead. Before this I did not know that ChatGPT only allows tools.
- **What I will learn next on my own:** How to use skills with MCP so that a skill loads only when it is needed ("progressive disclosure"). I also want to understand why, after adding the connector, a note I add from one client does not reach a third client right away. I partly know the reason (KV can be delayed, or the connector needs a refresh or to be removed and added again), but I want to understand why that is needed, because I do not yet know the reason behind these fixes.
