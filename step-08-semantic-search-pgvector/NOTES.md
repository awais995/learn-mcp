# Step 08: Search by meaning with pgvector

Live MCP URL: https://learn-mcp-step-08.awais-mcp.workers.dev/mcp


These notes cover how this step is set up, how well retrieval works, what the index and the embeddings cost, and what I tested on the live server.

## Where things live

| Thing | Name | Used for |
| --- | --- | --- |
| Worker | `learn-mcp-step-08` | the MCP server at `/mcp` |
| D1 | `learn-mcp-step-08-auth` | sign-in data only |
| Workers KV | `learn-mcp-step-08-cache` (`CACHE`) | company settings cache, keys `org:<orgId>:settings` |
| Workers AI | `AI` binding, model `@cf/baai/bge-m3` (1,024 numbers per vector) | embeds questions on the server, and policies and product descriptions from my machine (`npm run embed`) |
| Shared database | Neon branch `step-08` (from `step-07`), dev `step-08-dev` | shared-tier companies, their passages and embeddings |
| Dedicated database | Neon project `stockroom-enterprise`, branches `step-08` and `step-08-dev` | enterprise-tier companies |
| Hyperdrive | `learn-mcp-step-08-db` (`HYPERDRIVE`), `learn-mcp-step-08-enterprise-db` (`HYPERDRIVE_ENTERPRISE`) | the Worker's only way to Neon, caching off |

Passages live in `policy_passages` next to the sales data, with `org_id` on every row and forced row-level security, the same as every other business table. Each row stores the model that embedded it, so a search only compares vectors from the same model.

## Commands I use

| Command | What it does |
| --- | --- |
| `npm test` | all tests against a Neon test branch |
| `npm run neon:migrate:all:dev` / `npm run neon:migrate:all:step08` | migrations 0011 to 0013 on every tenant database |
| `npm run embed:step08 -- <folder> <orgId>` | splits a company's policy files into one passage per rule, embeds them and the product descriptions with bge-m3 |
| `npm run eval:retrieval` | runs `evals/retrieval.json` with the real model and prints a threshold sweep |
| `npm run eval:retrieval:ci` | the same with the test embedder; fails if a score drops below `evals/baseline.json` (CI runs this) |
| `npm run neon:explain:dev -- <orgId>` | shows the query plan of a policy search, as the connector role |

## Tools added in this step

- `search_sales_policy` (read-only): the three nearest passages of the signed-in company, each with document, file, line and similarity. Below the threshold it returns `abstained: true` and tells the model to say the policies don't cover it.
- `find_products` (read-only): searches the company's product descriptions by meaning.
- `add_policy_document` (admins only, destructive, idempotent): replaces one policy document with one passage per rule, in one transaction. It has size limits.

## Retrieval results

The question set `evals/retrieval.json` has 12 questions, 6 per company (5 the policies answer, 1 they don't), plus 3 product-code questions.

| Embedder | Found in the top three | Correct abstentions | Threshold |
| --- | --- | --- | --- |
| bge-m3 (real) | 100% | 100% | 0.6 |
| test embedder (CI) | 80% | 100% | 0.35 |

I chose **0.6** for bge-m3. The best off-topic question scored 0.464, and the lowest right answer scored 0.710, so 0.6 sits in the gap. Product search uses its own threshold (0.5), because short product descriptions score lower than policy rules.

**Search by words vs. meaning.** All three product-code questions (CL-2208, TN-1050, PP-500) were found at rank 1 by meaning alone, so I did not add hybrid search. `src/search/words.ts` stays for the eval only.

## Index, storage and cost

- **EXPLAIN:** with about 18 passages per company, Postgres does a sequential scan and a sort, in about a millisecond. The index isn't used at this size.
- **HNSW:** migration 0013 adds HNSW indexes on the passage and product vectors. It starts to matter from roughly ten thousand passages per company, because every search filters by company first.
- **The filter trap:** HNSW finds the nearest vectors of all companies and only then removes other companies' rows, so a company could get 1 result instead of 3. The search sets `hnsw.iterative_scan = strict_order` (pgvector 0.8) to fix this, and `test/hnsw.test.ts` proves it.
- **Storage:** about 14 KB per passage including HNSW, so about 14 MB per 1,000 passages.
- **Workers AI cost:** bge-m3 is $0.012 per million tokens. 1,000 passages are about 30,000 tokens, about $0.0004, and the free 10,000 neurons a day cover far more than this step needs.

## Live test (deployed server, 2026-12-12)

- **Company A** (Claude): shared tier. **Company B** (ChatGPT): dedicated tier.
- Discount for a first order: A got 15%, B got 10%, each citing its own `discounts.md`.
- Days to pay an invoice: A got 30 days, B got 15 days, each citing its own `credit-terms.md`, line 5.
- Off-topic questions abstained: working from home (A), free gift wrapping and shipping on big orders in Lahore (B).
- Product search by meaning: A's faint laser printer found the Black Toner Cartridge, and B's office kitchen question found Hand Soap.

Screenshots: `claude.png` and `chatgpt.png`, plus `claude2.png` to `claude6.png`, `chatgpt2.png` to `chatgpt5.png` and `cloudflare.png`.

## Isolation tests

- `test/policy-search.test.ts` gives company B different policies plus a rule only B has, and proves A's search never returns any of B's passages.
- `test/tenancy/cross-tenant.test.ts` now also calls both search tools as A and checks that nothing of B's comes back, in both directions (shared against dedicated, and the reverse).

## Practice questions

Practice: 1A, 2D, 3B, 4C, 5B, 6A, 7D, 8B, 9C, 10D, 11D, 12C, 13C, 14A, 15A. 

## Reflection

1. What I learned?

Before this step, I thought search worked mainly by matching exact words. Now I understand that semantic search finds information by meaning, even when the user's words are different. For example, searching "my printer is printing faint" can find a toner cartridge because the system understands the meaning of the problem.

I also learned how to choose a similarity threshold using evaluation results instead of guessing. The off-topic questions scored at most 0.464, while the correct answers scored at least 0.710. I chose 0.6 because it was between these two ranges, helping the system avoid returning irrelevant results.

2. What was hard, and how I got past it?

The hardest part was deployment because I tried to set the secret before the Cloudflare Worker existed. Initially, I thought something was wrong with the deployment configuration. I realised that the Worker needed to exist before I could set its secret. This taught me that deployment steps have dependencies and must be completed in the correct order.

3. What I will learn next on my own?

I want to understand how HNSW works internally and how it finds similar information quickly. I will study the documentation and run some small experiments to understand how indexing and filtering affect search results.