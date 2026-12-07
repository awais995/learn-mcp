Live MCP URL: https://learn-mcp-step-03.awais-mcp.workers.dev/mcp

# Step 03 notes: Resources and prompts

Step 3 starts from a copy of step 2's notes server (Worker `learn-mcp-step-03`, its own KV namespace `learn-mcp-step-03-notes`, still bound as `NOTES`). It keeps the four tools, publishes each note as a resource and adds one prompt.

## Files

- `src/resources/notes.ts`: the `note://{id}` resource template. `resources/list` returns up to 100 notes, newest first, as `text/markdown`. `resources/read` returns one note as markdown. An unknown or malformed ID is answered with `-32602` and the URI, never with empty contents.
- `src/prompts/summarize-notes.ts`: the `summarize_notes` prompt, with an optional `tag` (1 to 100 characters) that matches a note's account or kind. It returns one user message telling the model to use `list_notes`, `get_note` and `note://<id>`. It reads and changes nothing itself.
- `src/index.ts`, `src/server.ts`: `createServer` receives the handler's notifier (`mcpHandler.notify`). `create_note` and a successful `delete_note` call `notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to clients holding a `subscriptions/listen` stream open on the same handler.
- `test/resources.test.ts`, `test/prompts.test.ts`: tests for the template, list, read, delete, the `-32602` error, when the notifier fires, and the prompt with and without `tag`. 18 tests pass in total.

## Why MCP prompts are rarely used today, and how a skill over MCP (step 10) differs

MCP prompts are usually selected manually by users, while skills can be discovered and selected by AI when relevant.

Skills use progressive disclosure: AI first sees the name and description, then reads the full SKILL.md instructions when needed.

MCP tools perform the actual actions, while skills guide the AI on how and when to use those tools.

**Why prompts are rarely used**

- **Only the person can start one.** A prompt is user-controlled: it runs only when someone opens the slash or attach menu and picks it. The model can't reach for it when a user simply asks "what's going on with Karachi Foods?", so in an ordinary conversation it never runs.
- **Clients show them unevenly.** Some clients list MCP prompts as slash commands, others don't show them at all, so a server can't count on users seeing them. (Record in this file what claude.ai, Claude Desktop and ChatGPT show today.)
- **It is a one-shot template.** `prompts/get` returns messages that land in the chat once. Nothing guides the model after that, and nothing helps the next conversation unless the user picks the prompt again.
- **Everyone has to discover it.** Each user must learn that `summarize_notes` exists, while the same know-how written once for the model helps every user.

**How a skill served over MCP differs**

- **Who picks it:** the model (or the host on its behalf). The server lists each skill's name and short description, and the model decides when one fits the task, the way it decides which tool to call. The user doesn't need to know it exists.
- **When it loads:** only when it's needed (progressive disclosure). At the start, only the name and description sit in context. The full instructions, and any files they point to, are read with `resources/read` on a `skill://` URI when the task calls for them, so a long playbook costs nothing until then.
- **Why it works better across clients:** a skill is built on resources, the primitive clients already support, in the same file format Claude uses for its own skills. It doesn't depend on a slash-command menu, and because the server checks who is calling, each company can get its own skill (its targets, its sign-off steps) from the same server.

For this server, `summarize_notes` would be a better fit as a skill such as "write the weekly account summary": the model would load it whenever a rep asks for a summary, in any words.

## Tool, resource or prompt? A review of every feature

The Stockroom server stores notes about customer accounts. It uses all three
MCP primitives, and each one has a different controller:

- **Tools** are controlled by the model. Claude decides when to call them.
- **Resources** are controlled by the application. The client or the user picks
  which ones to attach as context.
- **Prompts** are controlled by the user. The user picks them as ready-made
  workflows.

The question for each feature is who should decide when it is used: the **model** (tool), the **host app or the person attaching context** (resource), or the **person, as a ready-made request** (prompt). A second question: does it change anything? Anything with a side effect must be a tool.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model has to find notes on its own when a rep asks "what notes do I have on Karachi Foods?". It takes parameters the model chooses (`limit`, `cursor`) and pages through any number of notes. It also overlaps `resources/list`, but it's the only way to list notes in clients that don't show resources (ChatGPT today). |
| `get_note` | Tool | The model reads a note in full when the conversation needs it, without the person attaching anything. It overlaps the `note://{id}` resource on purpose: the tool serves model-driven reads, and the resource serves person- or host-driven attachments. |
| `create_note` | Tool | It writes to KV. Something with a side effect must never be a resource (reading a resource must not change anything) or a prompt (a prompt only builds a message). |
| `delete_note` | Tool | It's destructive and can't be undone, so it must be a tool with `destructiveHint: true`, which makes the host ask before running it. |
| `note://{id}` | Resource (template) | A note is data with a stable address that a person may want to attach as context ("look at this note"). Reading it changes nothing. One template covers every note, and `resources/list` lets the host show them by title. |
| `summarize_notes` | Prompt | A repeatable request the person starts on purpose ("summarize my notes"), with an optional `tag`. It builds a message and the model does the work with the tools. |
| `notifications/resources/list_changed` | Not a primitive | A notification, sent after a create or a real delete, so a listening client knows to call `resources/list` again. |

**Suggested moves**

1. **`summarize_notes` → a skill in step 10.** Only a person can start a prompt, and not every client shows prompts. As a skill ("write the weekly account summary"), the model would load the same instructions whenever a rep asks for a summary in any words. Keep the prompt for step 3, because the step asks for it.
2. **Keep `get_note` and `list_notes` as tools, even though resources now cover the same data.** Resources are chosen by the host, and many clients (ChatGPT today) don't let the model or the person read them, so removing the tools would leave those clients without notes.
3. **Optional: a per-account resource template**, such as `notes://account/{account}`, returning every note for one customer as one markdown document. A rep could then attach "everything about Karachi Foods" in one step. It's not needed for this step.
4. **Nothing should move from tool to resource or prompt.** The write tools have side effects, and the read tools need to stay model-driven.

## Reflection
1. **What I learned:** The server provides tools, resources, and prompts, but the model chooses when to use tools, the app accesses resources, and the user selects prompts.

2. **What was hard, and how I got past it:** I initially struggled to attach the note in Claude, but fixed it by attaching the correct resource. I also refreshed the Inspector to see all 3 URIs.

3. **What I'll learn next on my own:** I will read about `subscriptions/listen` and practise the two curl commands to understand how MCP notifications work.