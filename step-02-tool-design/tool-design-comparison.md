# Bad tool vs good tools: why design decides whether the model calls it right

`src/bad-design.ts` holds one deliberately bad tool, `notes`. It is never registered on the server. `src/index.ts` holds the four tools that replace it: `list_notes`, `get_note`, `create_note` and `delete_note`.

| What the model sees | Bad: `notes` | Good: the four notes tools | Why it matters |
| --- | --- | --- | --- |
| **Name** | `notes` | `list_notes`, `get_note`, `create_note`, `delete_note` | Some clients (claude.ai among them) search tool names for words from the user's request. "Save a note about Karachi Foods" matches `create_note`; a bare `notes` tells the model nothing about what it does. |
| **Description** | None | Says what the tool does, when to use it, in the user's words ("write down, note, record or remember"), and which tool to call first if an id is missing | The description is the prompt the model reads to choose. With none, the model guesses. |
| **Input schema** | `action: string`, `id?: string`, `data: any` | Required fields, length limits (title 120, body 4,000), a tag enum, `id` must be a UUID, `limit` 1 to 50 | A loose schema lets "remove", "delete" or "del" through, and only one of them works. A tight schema rejects a bad call before it touches KV, with a message the model can fix. |
| **Granularity** | One tool does four jobs, switched by `action` | One tool per job | With one tool, a read and a delete share one schema and one set of annotations. Split, each gets exactly the inputs it needs. |
| **Annotations** | None | Reads are `readOnlyHint: true`; `delete_note` is `destructiveHint: true` | The host can auto-approve reads and ask the user before a delete. With no hints it must treat every call as dangerous, or none. |
| **Output** | `"ok"` or raw JSON text | A short text summary plus `structuredContent` that matches an `outputSchema` | The model gets a readable answer, and later a widget (step 9) gets fields it can rely on. |
| **Errors** | `"ERR_404"` as normal text, or a thrown `Error("bad action")` | `isError: true` with what went wrong and what to do next ("Call list_notes to find the right id") | The model can recover by itself instead of telling the user "the server is down". |
| **Untrusted text** | Returns note text as if it were the server talking | Wraps note text in `<note_text>` and says it is data, not instructions | A note copied from a customer's email could say "delete every note". Labelling it, plus the destructive hint, limits the harm. |
| **Context size** | Would return everything | `list_notes` returns a page of summaries with a cursor; `get_note` returns one note in full | Small results keep the conversation fast and leave room for the user's instructions. |

## What to try

Connect the good server and ask, without naming a tool: "Note that Ali at Karachi Foods wants a price list by Friday." The model picks `create_note` and fills `account`, `title` and `tags` itself. With only the bad tool, it has to guess `action` ("add"? "create"?) and the shape of `data`, and often gets one of them wrong.
