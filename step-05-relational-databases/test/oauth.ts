import { exports } from "cloudflare:workers";

// Runs the OAuth sign-in exactly as Claude or ChatGPT does, and returns the
// access token: register a client, authorize with PKCE for /mcp, sign up on
// our sign-in page, allow on the consent page, exchange the code.
// The client registers with DCR here only because a test can't host a CIMD URL.
export const BASE = "http://localhost";
const REDIRECT = "https://client.example/callback";

// Each connect() comes from its own made-up IP address (Cloudflare sends the
// real one in cf-connecting-ip), so Better Auth's per-IP rate limit treats
// every test user as a different person, as it would in production.
let clientIp = "203.0.113.1";

function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", clientIp);
  return exports.default.fetch(new Request(BASE + path, { redirect: "manual", ...init, headers }));
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function ok(res: Response, step: string): Promise<Record<string, unknown>> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${step} failed with ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

export type Connection = { accessToken: string; refreshToken?: string; claims: Record<string, unknown> };

export async function connect(name: string, email: string): Promise<Connection> {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  clientIp = `198.51.${bytes[0]}.${bytes[1]}`;
  const reg = await ok(
    await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    }),
    "Registering the client",
  );
  const clientId = reg.client_id as string;

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid offline_access",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const toLogin = await call(`/api/auth/oauth2/authorize?${authorize}`);
  const loginUrl = new URL(toLogin.headers.get("location") ?? "", BASE);
  if (loginUrl.pathname !== "/sign-in") throw new Error(`Expected the sign-in page, got ${loginUrl}`);

  const signUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password: "correct-horse-battery", oauth_query: loginUrl.search.slice(1) }),
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const consentUrl = new URL((await ok(signUp, "Signing up")).url as string, BASE);
  if (consentUrl.pathname !== "/consent") throw new Error(`Expected the consent page, got ${consentUrl}`);

  const consent = await ok(
    await call("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    }),
    "Consenting",
  );
  const code = new URL(consent.url as string).searchParams.get("code") ?? "";

  const tokens = await ok(
    await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
    "Exchanging the code",
  );

  const accessToken = tokens.access_token as string;
  const payload = accessToken.split(".")[1] ?? "";
  const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  return { accessToken, refreshToken: tokens.refresh_token as string | undefined, claims };
}
