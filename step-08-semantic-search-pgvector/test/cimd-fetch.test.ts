import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";

// Our fetcher for Client ID Metadata Documents is the only place this server
// fetches a URL that someone else chose, so it gets its own tests.
const DOC_URL = "https://client.example/oauth/client.json";

afterEach(() => vi.restoreAllMocks());

// Replace the Worker's fetch() with one that answers with the given status,
// and remember the request and options it was called with.
function answerWith(status: number, headers: Record<string, string> = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(status === 304 ? null : "{}", { status, headers }));
}

describe("client metadata fetcher", () => {
  it.each([301, 302, 303, 307, 308])("hands a %i redirect back unfollowed", async (status) => {
    const spy = answerWith(status, { location: "https://169.254.169.254/latest/meta-data" });

    const res = await fetchClientMetadataResource(DOC_URL);

    // The redirect comes back as it is, so the CIMD plugin sees it and
    // rejects the document; the Location target is never requested.
    expect(res.status).toBe(status);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("lets 304 Not Modified through, with the plugin's If-None-Match", async () => {
    const spy = answerWith(304, { etag: '"v1"' });

    const res = await fetchClientMetadataResource(DOC_URL, { headers: { "if-none-match": '"v1"' } });

    // The plugin keeps its cached document on a 304, so it must arrive
    // unchanged, not be treated as a failure or a redirect.
    expect(res.status).toBe(304);
    const sent = spy.mock.calls[0]?.[0] as Request;
    expect(sent.headers.get("if-none-match")).toBe('"v1"');
  });

  it("passes a normal 200 document through", async () => {
    answerWith(200, { "content-type": "application/json" });
    expect((await fetchClientMetadataResource(DOC_URL)).status).toBe(200);
  });

  it("refuses plain HTTP, IP addresses and localhost without fetching", async () => {
    const spy = answerWith(200);
    await expect(fetchClientMetadataResource("http://client.example/client.json")).rejects.toThrow(/http:/);
    await expect(fetchClientMetadataResource("https://169.254.169.254/latest")).rejects.toThrow(/IP address/);
    await expect(fetchClientMetadataResource("https://[::1]/client.json")).rejects.toThrow(/IP address/);
    await expect(fetchClientMetadataResource("https://localhost/client.json")).rejects.toThrow(/IP address/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("always sets a timeout, even when the caller passes its own signal", async () => {
    const spy = answerWith(200);
    const callerSignal = new AbortController().signal;
    await fetchClientMetadataResource(DOC_URL, { signal: callerSignal });
    const used = spy.mock.calls[0]?.[1]?.signal;
    expect(used).toBeDefined();
    expect(used).not.toBe(callerSignal);
  });
});

describe("the CIMD plugin with our fetcher", () => {
  function authorize(clientId: string): Promise<Response> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: "http://localhost/mcp",
    });
    return exports.default.fetch(new Request(`http://localhost/api/auth/oauth2/authorize?${query}`, { redirect: "manual" }));
  }

  it("refuses a client whose metadata document redirects", async () => {
    const spy = answerWith(302, { location: "https://elsewhere.example/client.json" });
    const res = await authorize("https://redirecting.example/client.json");
    // The document was fetched once, and its redirect was not followed.
    expect(spy).toHaveBeenCalledTimes(1);
    // Not sent on to our sign-in page: the client is rejected.
    expect(res.headers.get("location") ?? "").not.toContain("/sign-in");
  });

  it("accepts a client with a valid metadata document", async () => {
    const clientId = "https://good.example/client.json";
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        client_id: clientId,
        client_name: "Good client",
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    );
    const res = await authorize(clientId);
    expect(res.headers.get("location") ?? "").toContain("/sign-in");
  });
});
