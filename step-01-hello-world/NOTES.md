Live MCP URL: https://learn-mcp-step-01.awais-mcp.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal, stateless remote MCP server on Cloudflare Workers with two tools, `greet` and `get_time`.

## Files

- `src/index.ts`: the Worker. It creates `createMcpHandler` once at module level and sends `/mcp` to it. Any other path returns 404.
- `src/server.ts`: `createServer()`, the factory that builds a new `McpServer` for every request.
- `src/tools/greet.ts` and `src/tools/get-time.ts`: one tool each, with Zod input and output schemas and `readOnlyHint`.
- `test/concurrency.test.ts`: runs in the Workers runtime and sends 20 concurrent `greet` calls, checking each reply has its own name.

## Run, test and deploy

Run every command from inside `step-01-hello-world/`. The first time, run `npm install`.

**Check and test**

- `npm run typecheck`: runs `wrangler types` (regenerates `worker-configuration.d.ts` from `wrangler.jsonc`) and then `tsc`, which checks types and writes no files.
- `npm test`: runs the Vitest tests inside the Workers runtime. They list the tools, send 20 concurrent `greet` calls, check that an unknown time zone gives a recoverable error, and check that any path other than `/mcp` returns 404. All 4 should pass.

**Run locally**

1. `npm run dev` starts the Worker at `http://localhost:8787/mcp`.
2. In a second terminal, `npx @modelcontextprotocol/inspector` opens the MCP Inspector. Choose Streamable HTTP, connect to `http://localhost:8787/mcp`, list the tools and call `greet` and `get_time` (try an invalid zone too).

**Deploy**

1. `npx wrangler login` once, to sign in to the Cloudflare account.
2. `npm run deploy` publishes the Worker `learn-mcp-step-01` and prints its `workers.dev` URL. Add `/mcp` to get the MCP URL above.
3. Add that URL as a custom connector in Claude (and in ChatGPT Plugins), then ask each one to greet me and to tell the time somewhere, and save the screenshots as `claude.png` and `chatgpt.png`.

## Why the McpServer is built inside the factory

One Worker isolate serves many requests at once. If the `McpServer` were created once at module level, every concurrent request would share it, and a server can only be connected to one transport at a time. Requests would then fail ("already connected") or get answers meant for another caller, and anything stored on the server would leak between users. Building it per request keeps every call separate, so any copy of the Worker can answer any request.

## Deploy note

If `wrangler deploy` ends with an ECONNRESET on this network, check the Cloudflare dashboard under Workers & Pages before re-trying. The upload may have reached Cloudflare and the error was on the response. Only re-deploy if no new deployment is listed.

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C.

## Reflection

## My Learning Reflection – Step 01: Remote MCP Server

### 1. What I learned

Before starting this step, I didn't fully understand what a remote MCP server was or how AI applications communicate with it.

Now I understand that a remote MCP server can run as a Cloudflare Worker and handle JSON-RPC requests through the `/mcp` endpoint using Streamable HTTP.

I also learned that I can test the server by sending POST requests and using `tools/list` to see which tools are available to AI clients.

Another important lesson was that tool names, descriptions, and Zod schemas help AI models understand what each tool does and when to use it. For example, explaining when a tool should not be used can help the model make better decisions.

I also learned about annotations such as `readOnlyHint`, which provide information about a tool's behavior to the client.

### 2. What was difficult and how I overcame it

One confusing part was testing my deployed MCP server directly in the browser.

When I opened the `/mcp` URL in Chrome, I received this error:

`Method not allowed (-32000)`

Initially, I thought something was wrong with my deployment. However, I learned that opening a URL in a browser sends a GET request, while MCP communicates through POST requests containing JSON-RPC messages.

This helped me understand that the error was expected and did not mean my server was broken. In fact, it showed that my deployed Worker was responding.

I also learned that the correct way to test an MCP server is through an MCP client or MCP Inspector using Streamable HTTP, rather than simply opening its URL in a browser.

Another challenge was understanding the deployment process and the authentication token in MCP Inspector. I learned that the Inspector's local authentication token is separate from Cloudflare credentials and that Step 01 does not require additional secrets.

### 3. What I want to learn next independently

There are three things I want to explore further:

1. **Cloudflare deployment:** How Wrangler uploads a Worker, why the generated bundle is approximately 1.2 MB, and whether minification can reduce its size.

2. **Network troubleshooting:** I want to understand DNS, IPv4 versus IPv6, MTU, and connection resets so I can diagnose deployment problems more independently.

3. **AI tool selection:** I want to understand how Claude decides which MCP tool to call when multiple tools are available and how tool descriptions and schemas influence its decisions.

### 4. My biggest takeaway

My biggest takeaway from this step is that building an MCP server is not just about writing code. I need to understand how the server communicates with AI clients, how tools are described to models, and how to test and troubleshoot the deployed application.

I also learned an important debugging lesson: an error message does not always mean something is broken. Understanding the request method and communication protocol helped me recognize that my server was working correctly.