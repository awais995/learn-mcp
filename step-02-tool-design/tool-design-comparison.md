# Bad tool vs good tool: `save` vs `create_note`

Both tools save a note to the same KV namespace. The model never reads their code: it only sees the name, title, description, schema and annotations, then the reply. That is the whole difference.

- Bad: [`src/tools/bad/save.ts`](src/tools/bad/save.ts) (not registered, never deployed)
- Good: [`src/tools/create-note.ts`](src/tools/create-note.ts)

## What the model sees

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save`: save what? It matches "save this file", "save my settings", "save money" | `create_note`: says the action and the object |
| Description | None. The model has to guess from one word | Says what it does, when to use it ("note, log, record or remember something about a customer"), what it returns, and not to call it twice |
| Input | `data` (any string), `type` (any string) | `account`, `title`, `body` with length limits, and `kind` from a fixed list with a default |
| Annotations | None, so hosts assume the worst and may ask for approval on every call, or can't tell it from a delete | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| Success reply | `"ok"`: no ID, so the model can't read or delete the note later | Text summary plus structured content with the new note's `id` |
| Error | Throws `"bad input"`: the model learns nothing it can fix | Schema errors name the field and the rule; storage errors say what to do next |

## Why the good version gets called correctly more often

1. **The model can find it.** claude.ai loads a connector's tools on demand by searching their names and first words for the user's words. "Note down that Ali wants a price list" matches `create_note` and its description. It hardly matches `save`.
2. **The model picks it for the right reasons.** With no description, `save` is a guess: the model may call it for unrelated requests, or skip it and say it can't save anything.
3. **The arguments come out right.** Separate `account`, `title` and `body` fields tell the model what to extract from the user's sentence. With one `data` string, every call packs the note differently, so later notes can't be listed by account or title.
4. **Bad input is caught early and explained.** Limits and the `kind` enum reject a 50,000-character body or `"type": "phone call"` before anything is stored, and the error tells the model how to fix the call.
5. **The next call works.** Returning the `id` lets the model go on to `get_note` or `delete_note`. After `"ok"` it is stuck.
6. **The host can apply safe defaults.** Annotations let Claude and ChatGPT decide when to ask the user. With none, a harmless save and a delete look the same.

## Try it yourself (optional)

To see the difference in a client, register the bad tool temporarily in `src/server.ts` (`registerBadSave(server)`), run `npm run dev`, and give the same requests to both tools in the MCP Inspector or a connected client. Remove it again before you commit or deploy.
