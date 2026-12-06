Live MCP URL: https://learn-mcp-step-02.awais-mcp.workers.dev/mcp

# Step 02 notes: Designing good tools

The step 1 demo tools are replaced by four notes tools for Stockroom's sales reps: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in Workers KV, never in the Worker's memory.

## Files

- `src/notes/store.ts`: the one Zod `Note` schema (id, account, title, body, kind, createdAt) and the KV functions. Each note is stored under `note:<uuid>`, with a short summary in KV metadata so `list_notes` needs one KV call. `NoteStoreError` carries messages written for the model.
- `src/tools/list-notes.ts`, `get-note.ts`, `create-note.ts`, `delete-note.ts`: one tool each, with tight input schemas, an output schema, structured content plus a text summary, and annotations.
- `src/tools/errors.ts`: `toolError()` and `storageFailure()`, so every failure reaches the model as `isError` plus what to do next. Tools never throw.
- `src/tools/bad/save.ts`: a deliberately bad copy of `create_note`, not registered. See `tool-design-comparison.md` for why the good version gets called correctly more often.
- `test/notes.test.ts`, `test/concurrency.test.ts`, `test/helpers.ts`: 9 tests in the Workers runtime (the tools and their hints, create/read/list/delete, default kind, recoverable errors, invalid input, an unreadable stored note, 20 concurrent creates, 404 outside `/mcp`).

## Setup, test and deploy

Run every command from inside `step-02-tool-design/`.

1. `npx wrangler kv namespace create learn-mcp-step-02-notes` once, then put its id in `wrangler.jsonc` under the binding `NOTES`. Local dev and tests use a local copy of KV.
2. `npm run typecheck` and `npm test` (9 should pass).
3. `npm run dev`, then `npx @modelcontextprotocol/inspector` with Streamable HTTP at `http://localhost:8787/mcp`.
4. `npm run deploy`, then add the URL above as a custom connector in Claude and ChatGPT.

## Tool design decisions

- **Names and descriptions** use the words a rep would type ("note down, log, record, remember", "remove"), because claude.ai finds tools by searching their names and first words.
- **Schemas:** account 1 to 100 characters, title 1 to 120, body up to 4,000, `kind` from a fixed list (`call`, `meeting`, `email`, `follow_up`, `general`, default `general`), IDs must be UUIDs, `limit` 1 to 50 with a `nextCursor` for more.
- **Annotations:** the two read tools are `readOnlyHint: true`; `delete_note` is `destructiveHint: true`, so Claude and ChatGPT ask before deleting. Hints are not security: the server-side confirmation comes in step 16.
- **Why not memory:** Cloudflare runs many copies of the Worker and starts and stops them at will, so a note in a variable lives in one copy and vanishes with it. KV is shared by every copy, but eventually consistent (up to about a minute between regions), which is fine for notes.

## Tool selection test

In new chats, with only the user's words (no tool names), Claude and ChatGPT picked the right tool for creating, listing, reading and deleting notes, and both asked before deleting. Screenshots: `claude.png` and `chatgpt.png` (more in the other image files).

## Practice

Practice: 1 B, 2 A, 3 C,  4 D, 5 A, 6 B, 7 D, 8 A, 9 C,10 D

## Reflection

### 1. What I learned

Today, I learned that a good tool should not only work correctly but should also be reliable, clear, and easy to use. I understood the difference between save and create_note. For example, save returned only "ok" without giving a note ID, and its note did not appear in list_notes. I also learned why we need persistent storage like Cloudflare KV instead of keeping data in a variable. A server can run multiple copies of a Worker at the same time, so another copy may not have access to the data stored in a variable. I also learned how readOnlyHint and destructiveHint help Claude and ChatGPT understand whether a tool reads data or performs an action like deleting a note.

### 2. What was difficult and how I overcame it

I faced some difficulties while setting up the KV binding in Wrangler. I entered learn_mcp_step_02_notes, but the code expected the name NOTES. I solved this by checking the code and understanding that binding names must match exactly. I also learned that when testing tools, I should not mention tool names directly in my prompts because the AI should decide which tool to use. Another challenge was that Claude got confused when I pasted developer fix notes as user prompts. This helped me understand that developer instructions and user prompts have different purposes.

### 3. What I want to learn next independently

Next, I want to learn how KV storage works and why it is called eventually consistent. I also want to understand how to prevent duplicate notes when users create the same note more than once. I will explore the official documentation and perform small experiments to understand these concepts practically. I also want to learn how to add a proper confirmation step before deleting a note.