# Step 08 notes: search by meaning with pgvector

**Live server:** `https://learn-mcp-step-08.naimal-mcp.workers.dev/mcp` 


## Project defence

Video: https://drive.google.com/file/d/1FEDuehlbjnr4O7PeYCxqILGoR492emn6/view?usp=sharing


## What this step adds

- **Migration** `008_search_by_meaning.sql`**:** turns on pgvector and adds `policy_documents` and `policy_passages` (`org_id`, document, line, rule, `embedding vector(1024)`, and the model that made it), with row-level security enabled and forced like every other business table. Products get a stock code (`sku`), a one-sentence `description`, a `description_embedding vector(1024)` and a `search_words` column for search by words. A trigger clears a product's embedding whenever its description changes, so an old vector never describes new text.
- **Migration** `009_vector_indexes.sql`**:** HNSW indexes for cosine distance on passages and product descriptions (see "Indexes, EXPLAIN and cost").
- **Migration** `010_vector_function_grants.sql`**:** gives `stockroom_app` EXECUTE on pgvector's own functions. Found by CI: migration 005 removes EXECUTE from new functions by default, so where the owner itself creates the extension (a superuser in GitHub Actions) every search failed with "permission denied for function vector". On Neon the extension is installed with higher rights, so it already worked there. Fixed in a new migration, because 008 had already run.
- **Embeddings** (`src/embedding.ts`, `src/ai.ts`): bge-m3 (`@cf/baai/bge-m3`, 1,024 numbers) through the Worker's `AI` binding; the scripts call the same model over the REST API. `checkVectors()` fails loudly unless every vector has 1,024 numbers. A deterministic **test embedder** (word hashing, no network) is used when `EMBEDDER=test`, which only the tests and CI set.
- **Same model on both sides:** every stored vector records its model, and a search only compares vectors from the model that embedded the question. Vectors from two models are not comparable, even at the same length.
- **Policies for two companies** in `db/policies/`: `shared-company/` (discount limit 10%) and `lahore-mega-retail/` (limit 15%), each with discounts, returns and credit terms as numbered rules. A citation is the file name and the rule's line in the file.
- **New tools:**
  - `search_sales_policy` (read-only): up to three rules with document, line and similarity, or `abstained: true` with a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): products by meaning from their descriptions, plus stock codes by words (hybrid).
  - `add_policy_document` (admins only, destructive because it replaces the old version): one passage per numbered rule, embedded, then stored in one transaction.
- **Retrieval eval:** `evals/retrieval.json` (12 policy questions, 6 per company, 5 answerable plus 1 off-topic each, and 8 product questions), `scripts/eval-retrieval.ts`, `evals/baseline.json`, and a GitHub Actions workflow (`.github/workflows/step-08-retrieval.yml` at the repo root) that fails if any number drops.

## Setup (by hand, in WSL, in `step-08-semantic-search-pgvector/`)

1. **Neon:** create branch `step-08` from `step-07`, and `step-08-dev` from `step-07-dev`. The `stockroom_enterprise` database comes along with each branch.
2. **D1:** `npx wrangler d1 create learn-mcp-step-08-auth`, put the id in `wrangler.jsonc` (`REPLACE_WITH_STEP_08_D1_ID`), then `npm run db:migrate:remote`. Re-create the `tenant` row for the enterprise company after it signs up (as in step 07).
3. **KV:** `npx wrangler kv namespace create learn-mcp-step-08-config`, id into `REPLACE_WITH_STEP_08_KV_ID` (keep the binding name `CONFIG`).
4. `.dev.vars`**:** copy `.dev.vars.example`, use the `step-08-dev` strings, a new `BETTER_AUTH_SECRET` (`openssl rand -base64 32`), and add `WORKERS_AI_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` (a token made from the "Workers AI" template). Add the same two lines to `.dev.vars.production`, with its `step-08` strings.
5. **Migrate:** `npm run db:migrate:all` (dev) and `npm run db:migrate:all:production` (both databases on each branch get pgvector, the new tables and the product descriptions).
6. **Connector password and Hyperdrive:** `npm run db:app-password:production -- stockroom_enterprise`, then `npx wrangler hyperdrive create learn-mcp-step-08-db --caching-disabled --connection-string="..."` and `learn-mcp-step-08-enterprise` the same way. Ids into `REPLACE_WITH_STEP_08_HYPERDRIVE_ID` and `REPLACE_WITH_STEP_08_ENTERPRISE_HYPERDRIVE_ID`.
7. **Secret and deploy:** `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
8. **Connect, seed and embed** each company (company ids from `npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "SELECT id, name FROM organization"`):
   - shared: `npm run db:seed:production -- <id>` then `npm run embed:production -- <id> shared-company`
   - enterprise: `npm run db:seed:production -- <id> ENTERPRISE` then `npm run embed:production -- <id> lahore-mega-retail ENTERPRISE`
9. **Measure:** `npm run eval:retrieval` (bge-m3, on your dev branch, keeps nothing), then fill in "Retrieval results" below.

## Tests

`npm test` runs **126 tests** inside the Workers runtime, with the offline test embedder (`EMBEDDER=test`, remote bindings off), so they need no network and no Cloudflare login. As in step 07, each run creates a shared and a dedicated Postgres database on `TEST_DATABASE_URL`, migrates both (now with pgvector), and drops them at the end.

Last passed: on my Neon `step-08-dev` branch (2026-12-06), all 126. (Also in Claude's cloud copy with local Postgres 16 and pgvector, and with a superuser owner as CI uses.)

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles, the CIMD fetcher, each company seeing only its own sales, and the sign-in pages (from steps 04 to 07). |
| `test/sales.test.ts` | 16 | All ten migrations, the 1NF to 3NF data, the read-only tools from step 05, and which tools are read-only or destructive (now 16 tools, `add_policy_document` destructive). |
| `test/orders.test.ts` | 15 | `list_orders` paging and filters, `get_order`, `get_sales_summary`, `create_order` (from step 06). |
| `test/isolation.test.ts` | 14 | Roles, the catalog (now 13 tables with forced RLS, including `policy_documents` and `policy_passages`), the data matrix with every tool (now 16, with a marked policy rule and product per company) and the query check, which now includes both searches. |
| `test/tenancy/context.test.ts` | 11 | The tenant context, tenant keys, the envelope and the router (from step 07). |
| `test/tenancy/cross-tenant.test.ts` | 17 | A shared and a dedicated company, every tool both ways (now with both searches), and `add_policy_document` storing a document in the company's own tier's database, where only it can search it. |
| `test/tenancy/company-life.test.ts` | 10 | Invitations, two companies, members refused admin tools, demotion and removal (from step 07). |
| `test/search/policies.test.ts` | 22 | 1,024-number vectors and loud failures on other lengths (also from the column itself), one passage per numbered rule with its line, cited results, abstaining (off-topic and no documents), each company getting its own discount rule, a company never getting another's passage even when asking in its exact words, other-model vectors never compared, `add_policy_document` replacing versions and refusing members, bad and oversized documents, `find_products` by code and by meaning, abstaining and never crossing companies, stale product embeddings cleared, and the HNSW indexes. |

**Planted bugs** (each undone after):

| Bug | What failed |
| --- | --- |
| The policy search loses its `org_id` filter | Only the query check (row-level security still hid the rows, and the check runs with it off) |
| `policy_passages` left out of the row-level security loop in migration 008 | 5 isolation tests: the catalog, reads, no-company reads, updates and deletes, inserts |
| The test embedder's threshold lowered to 0.1 | `npm run eval:retrieval:ci`: "policies abstained correctly: 2 -> 1" |

## Retrieval results

With the **test embedder** (what CI checks, `evals/baseline.json`), threshold 0.30:

- Policies: found in the top three **8/10**, abstained correctly **2/2**, false abstentions **1**.
- Products: meaning only **4/8**, hybrid **7/8** (the three code questions: 0/3 by meaning, 3/3 hybrid).

The test embedder only matches shared words, so it misses "opened a packet of rice ... send it back" (the rule says "Opened food items cannot be returned") and "something to make roti with". That is exactly the gap bge-m3 should close.

With **bge-m3** (`npm run eval:retrieval` on `step-08-dev`, 2026-12-06): found in the top three **10/10**, abstained correctly **2/2**, false abstentions **0**, at the chosen threshold. Products (threshold 0.45): meaning only **5/8**, hybrid **8/8**. The three code questions (`RIC-SEL-05K`, `PUL-MUN-01K`, `BEV-GRT-100`) all abstained by meaning and were all found by hybrid; the four meaning questions came first in both modes, and "insulated boxes for keeping vaccines cold" abstained in both.

Threshold sweep for policies:

| Threshold | Found in top 3 | Abstained correctly | False abstentions |
| --- | --- | --- | --- |
| 0.35 | 10/10 | 0/2 | 0 |
| 0.40 | 10/10 | 1/2 | 0 |
| 0.45 to 0.60 | 10/10 | 2/2 | 0 |
| 0.65 | 8/10 | 2/2 | 2 |
| 0.70 | 5/10 | 2/2 | 5 |
| 0.80 | 1/10 | 2/2 | 9 |

**Threshold chosen: 0.50** (the starting value, kept). Every threshold from 0.45 to 0.60 gets all ten answers and both abstentions. Below 0.45 the off-topic questions slip through (a confident wrong answer); above 0.60 real answers start to be refused. More exactly: the closest off-topic passage scored 0.441 ("free wifi at the warehouse"), and the lowest expected passage scored 0.624 ("biggest discount a manager can sign off on", discounts line 4). Any threshold between those two works; 0.50 is 0.06 above the off-topic score and 0.12 below the weakest right answer, leaning towards answering because every expected rule is well clear of it. With only twelve questions the band is a rough guide, so new questions go into `evals/retrieval.json` before the threshold is moved again.

**Hybrid search:** kept, because codes like `RIC-SEL-05K` are found by words and not by meaning (0/3 by meaning, 3/3 hybrid, with both the test embedder and bge-m3). Only codes are searched by words, because a word match has no threshold: "keeping vaccines cold" would otherwise match any description containing "keep" and could never abstain.

## Indexes, EXPLAIN and cost

- **EXPLAIN** at this size (15 products, 15 passages per company): `Seq Scan on products ... Sort Method: top-N heapsort`, execution 0.1 ms. The HNSW index isn't used, which is right: scanning a few hundred rows is fast and exact, and an HNSW index is approximate. It starts to matter at tens of thousands of passages. With many companies in one table, the row-level security filter runs after the index, so pgvector 0.8's `hnsw.iterative_scan` (on Neon) would be needed to keep three results per company.
- **Storage:** one `vector(1024)` is 4,104 bytes (`pg_column_size`), so 1,000 passages are about 4 MB of vectors, plus the text and an HNSW index of a similar size: roughly 10 MB per thousand passages.
- **Workers AI:** bge-m3 costs 1,075 neurons per million input tokens, and the free plan gives 10,000 neurons a day ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)). A rule is about 30 tokens, so embedding 1,000 passages is about 30,000 tokens, about 32 neurons: free, and about $0.0004 beyond the free allowance. Each search embeds one short question.

## Testing in clients (to do)

Prompts to try (Claude as the shared company's admin, ChatGPT as Lahore Mega Retail's):

1. "Can I give a 15% discount to a big customer?" (shared: no, 10% at most, citing discounts line 5; Lahore: up to 15% with the regional manager's approval)
2. "The customer opened a packet of rice and wants to return it. Is that OK?"
3. "What is the office wifi password?" (must abstain: the policies don't cover it)
4. "Do we sell something to make roti with?" and "Do you have RIC-SEL-05K?"
5. As an admin: "Add a delivery terms policy: 1. We deliver in Lahore within two working days. 2. ..." then ask a delivery question.

Claude is connected as Ali Raza (admin of **ali raza 8's company**, shared tier, `shared-company` policies); ChatGPT as Rehman (admin of **Rehman step 8's company**, meant to be the dedicated tier with the `lahore-mega-retail` policies).

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | Claude: "Can I give a 15% discount to a big customer?" No: 5% on their own, up to 10% with the sales manager's approval, never above 10%, citing discounts lines 3, 4 and 5. |
| `similarity-cited.png` | Claude: "The customer opened a packet of rice and wants to return it." The tool's full result: not abstained, threshold 0.5, returns line 4 (similarity 0.657) first, then lines 7 and 3. |
| `abstain.png` | Claude: "What is the office wifi password?" The tool returned `abstained: true` with no passages, and Claude said the policies don't cover it and to ask a manager. |
| `chatgpt.png` | ChatGPT: the same discount question. The search tool failed with the server's "database didn't answer" error, so ChatGPT gave no cited answer. |

**Not working yet in ChatGPT:** the search failed for Rehman's company with the server's database error. I stopped here and did not find the cause (the next check is the error code in `npx wrangler tail`; likely suspects are migration 008 not applied to `stockroom_enterprise`, or the enterprise Hyperdrive still holding the old password). So the "works in ChatGPT" checklist item is not met for this step.

## Reflection

- **What I learned:** the concepts of search by meaning in this step: embeddings, cosine similarity, the threshold that decides when to abstain, citing the document and line, and hybrid search (meaning plus words for codes like SKUs).
- **What was hard, and how I got past it:** the setup. Step 4 (the `.dev.vars` file) wasn't clear to me at first, until I copied the step 07 file and changed it line by line. Creating the enterprise Hyperdrive failed with "A Hyperdrive config with the given name already exists" (code 2017), because I had already used `learn-mcp-step-08-db` for the shared database; the enterprise one needed its own name, `learn-mcp-step-08-enterprise`, and because I pasted the connection string in the chat, the `stockroom_app` password had to be changed. I also seeded and embedded both companies into the shared database with the same policies, so they had to be told apart by putting Rehman's company on the dedicated tier with its own policies. Each time I read the error, asked Claude, and fixed one thing at a time. ChatGPT's "database isn't responding" error I left for now.
- **What I will learn next on my own:** how to build generative UI, where the whole job is done through MCP, by turning the server into an MCP App (step 09).
