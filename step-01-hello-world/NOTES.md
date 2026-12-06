# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.naimal-mcp.workers.dev/mcp

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. `createMcpHandler` (from `agents/mcp/server`) is created once at module level and serves `/mcp`. For every request it calls `createServer()`, which builds a fresh `McpServer` (MCP SDK v2) with two tools: `greet` and `get_time`. |
| `wrangler.jsonc` | Worker name `learn-mcp-step-01`, entry point, `compatibility_date` 2026-11-28 (no `nodejs_compat` flag, it is on by default from 2026-08-04). |
| `tsconfig.json` | Strict TypeScript 7, type-check only (`noEmit`), `moduleResolution: "bundler"`, `isolatedModules`, types from `worker-configuration.d.ts` and `node`. |
| `test/stateless.test.ts` | Vitest tests that run inside the Workers runtime: lists the tools, sends 20 concurrent `greet` calls and checks each gets its own name, checks the bad-time-zone error and the 404 outside `/mcp`. |
| `vitest.config.ts` | Wires Vitest to the Workers runtime with `@cloudflare/vitest-plugin` (the renamed Workers test pool). |
| `.dev.vars.example` | Placeholder. This step has no secrets. |

## Run, test, deploy

Run these from inside `step-01-hello-world/`.

```bash
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Workers runtime
npm run dev         # local server at http://localhost:8787/mcp
npm run deploy      # publishes to <name>.workers.dev (needs `npx wrangler login` first)
```

Inspect the local server with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, connect, then list and call the tools.

## Tests

`npm test` runs **4 tests**, all passing, inside the Workers runtime (Vitest with `@cloudflare/vitest-plugin`).

| File | Tests | What they check |
| --- | --- | --- |
| `test/stateless.test.ts` | 4 | The tool list, 20 concurrent `greet` calls each getting its own name, an unknown time zone returning `isError`, and 404 outside `/mcp`. |

## Where to run it

I run everything in WSL (bash), from `/mnt/d/Q5/learn-mcp/step-01-hello-world`. Install `node_modules` from WSL, not from Windows, because the local runtime (`workerd`) is a native binary for each platform. Run natively on Windows, `workerd` needs the Microsoft Visual C++ Redistributable (x64), and without it Wrangler fails with `write EOF`.

## What I checked locally

- `npm run typecheck` passes.
- `npm test` passes all 4 tests: tool list, 20 concurrent `greet` calls each with its own name, unknown time zone returns `isError`, 404 outside `/mcp`.
- Against `npm run dev`: `greet` with `Naimal` returns the greeting, `get_time` with `Asia/Karachi` returns the local time, missing `name` returns a validation error, and a 2025-era `initialize` request is still answered (the handler's stateless fallback for older clients).
- A 2026-07-28 request must send `MCP-Protocol-Version`, `Mcp-Method` (and `Mcp-Name` for `tools/call`) headers that match the body, or the server answers 400. Real clients and the Inspector do this for you.

## Why the McpServer is built inside the factory

If one `McpServer` were created at module level, every request that the same Worker copy handles would share it. A server is attached to one request's transport at a time, so concurrent requests would either be refused or get their replies mixed up, and anything a tool stored on the server would leak from one user to the next. Building it per request keeps every call independent, which is what lets any copy of the Worker answer any request.
