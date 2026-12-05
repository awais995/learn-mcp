import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request describes itself: protocol version, client info and
// capabilities travel in _meta (and the version and method in headers), with
// no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function mcpRequest(id: number, method: string, params: Record<string, unknown>, toolName?: string): Request {
  const headers: Record<string, string> = {
    // Real HTTP clients always send Host, and the handler rejects requests
    // without an allowed one (DNS-rebinding protection). A Request built in a
    // test has none, so set it explicitly.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (toolName) headers["mcp-name"] = toolName;

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
}

type GreetResponse = {
  id: number;
  result: { structuredContent: { greeting: string } };
};

describe("stateless server", () => {
  it("lists both tools", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps 20 concurrent greet calls separate", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i}`);

    // Fire all 20 at once, so any state shared between requests would show up
    // as a reply carrying another caller's name.
    const responses = await Promise.all(
      names.map((name, i) =>
        exports.default.fetch(mcpRequest(i, "tools/call", { name: "greet", arguments: { name } }, "greet")),
      ),
    );

    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<GreetResponse>));

    bodies.forEach((body, i) => {
      expect(body.id).toBe(i);
      expect(body.result.structuredContent.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const res = await exports.default.fetch(
      mcpRequest(99, "tools/call", { name: "get_time", arguments: { timezone: "Mars/Base" } }, "get_time"),
    );
    const body = (await res.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBe(true);
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/"));
    expect(res.status).toBe(404);
  });
});
