# Step 04 notes: sign-in with Better Auth and D1

**Live /mcp URL:** https://learn-mcp-step-04.naimal-mcp.workers.dev/mcp

**Project defence video:** https://drive.google.com/file/d/1JAbo5zQETl0SfGJBxA2Hch8i8Dxp2PVW/view?usp=sharing

## What changed from step 03

- `/mcp` needs an access token. Without one it answers `401` with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which tells Claude and ChatGPT where to sign in.
- Better Auth (`src/auth.ts`) is the OAuth server: `mcp()` from `@better-auth/mcp`, `cimd()` from `@better-auth/cimd`, `jwt()` and `organization()`. Its tables are in D1 (`learn-mcp-step-04-auth`, binding `DB`), created from `migrations/0001_better_auth.sql` (generated with `npm run auth:generate`).
- Sign-in pages in `src/pages.ts`: `/sign-in` (sign in or create an account), `/choose-company` (only for people in several companies), `/consent` (Allow or Deny, showing which site you go back to).
- Every user gets a personal company on first sign-in and is its admin. The token carries the chosen company as `org_id`. The role is looked up in D1 on every request (`src/identity.ts`), so removing or demoting someone works on their next call.
- Notes keys: `org:<orgId>:user:<userId>:note:...`, built only from the verified token, never from tool input.
- New admin-only tool: `list_company_members` (members get a `403 Forbidden` tool error).
- `wrangler.jsonc` aliases `zod/v4` to `zod`, which fixes the `ZodLazy is not a constructor` startup error.
- Our own fetcher for Client ID Metadata Documents (`src/cimd-fetch.ts`) allows only https on a public host name, never follows redirects (301, 302, 303, 307, 308) and lets 304 Not Modified through.

## How each client registers

- **Claude (claude.ai):** the Add custom connector dialog showed "OAuth (Detected)" and "Claude's OAuth client (CIMD)". Claude uses a Client ID Metadata Document because our metadata advertises both `client_id_metadata_document_supported: true` and the `none` auth method.
- **ChatGPT:** Client ID Metadata Document (`https://chatgpt.com/oauth/client.json`).
- Dynamic Client Registration stays on only as the fallback the spec still allows for older clients.

## Running it (WSL, `/mnt/d/Q5/learn-mcp/step-04-auth`)

1. `npm install`
2. `npx wrangler kv namespace create learn-mcp-step-04-notes` and `npx wrangler d1 create learn-mcp-step-04-auth`, then the ids in `wrangler.jsonc` (bindings kept as `NOTES` and `DB`).
3. `npm test`
4. `npm run db:migrate:remote` (answered **y** to "database may not be available during the migration": it was new and empty).
5. `npx wrangler secret put BETTER_AUTH_SECRET` with a value from `openssl rand -base64 32` (answered **y** to create the Worker, because it wasn't deployed yet). `.dev.vars` has a different secret for local runs and is not committed.
6. `npm run deploy`

## Tests

`npm test` runs **33 tests**, all passing, inside the Workers runtime, with Better Auth's tables in a test D1 database.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Discovery and the 401 that starts sign-in (5), each user's notes kept to their company and user (3), `list_company_members` for admins only, the company in the token, removal working at once (5), and the CIMD fetcher: https on a public host only, no redirect followed (one test for each of 301, 302, 303, 307, 308), 304 let through (8). |
| `test/notes.test.ts` | 12 | The notes tools (6), the `note://{id}` resources (3) and the `summarize_notes` prompt (3), now behind sign-in. |

## Testing the roles

- As admin (my own account) in Claude, `list_company_members` listed only me, as `admin`.
- To test a member, I created a second account (`sara@example.com`) in ChatGPT and added it to my company as `member` with `wrangler d1 execute ... --remote` (inviting people comes in a later step). My first try added nothing, because I left the placeholder `'APKI-EMAIL'` in the command. After that, the admin listed two people: me (`admin`) and sara (`member`).
- I have not yet seen the member `403 Forbidden` in ChatGPT: when I connected as sara it still worked like an admin. A likely reason is that the browser was still signed in to the server as me, so the sign-in page never appeared. The automated test `refuses a member with a clear 403 error` covers this case and passes.

## Practice questions

Practice: 1 C, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 A, 10 A  
Score: 8/10

To reread:
- Q1 (right: B), a 401 whose `WWW-Authenticate` points at the metadata starts sign-in; 403 means "not allowed": [18.3 Where does the app send you to sign in?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/finding-the-door/)
- Q9 (right: C), D1 does support foreign keys and transactions; sign-in data and business data are kept apart: [19.1 Why move the data out of the code?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/why-a-database-now/)

## Reflection

- **What I learned:** Before this step I thought that when a user connects a connector, the account already signed in on that client is used and it only asks for permission; if not, the server answers 401 and sends you to the login screen. In this step I saw that happen in practice.
- **What was hard:** The hardest part was the sara test (a member getting 403 from the admin-only tool), which I still haven't been able to reproduce.
- **What I'll learn next on my own:** I want to understand role-based access a bit more.
