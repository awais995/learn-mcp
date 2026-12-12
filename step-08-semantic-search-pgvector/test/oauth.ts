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

function newClientIp(): void {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  clientIp = `198.51.${bytes[0]}.${bytes[1]}`;
}

export async function connect(name: string, email: string): Promise<Connection> {
  newClientIp();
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

// A browser session (cookie) for an existing user, as the accept-invitation
// page gets by signing in. Not an OAuth flow: no oauth_query.
export async function browserSignIn(email: string, password = "correct-horse-battery"): Promise<string> {
  newClientIp();
  const res = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password }),
  });
  await ok(res, "Signing in");
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

// Calls a Better Auth endpoint as a signed-in browser.
export async function asBrowser(cookie: string, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await call(`/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

// Connects an EXISTING user who belongs to more than one company, picking
// orgId on the company screen, exactly as Claude or ChatGPT would after the
// user disconnects and connects again.
export async function connectToCompany(email: string, orgId: string, password = "correct-horse-battery"): Promise<Connection> {
  newClientIp();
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

  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password, oauth_query: loginUrl.search.slice(1) }),
  });
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const pickerUrl = new URL((await ok(signIn, "Signing in")).url as string, BASE);
  if (pickerUrl.pathname !== "/choose-company") throw new Error(`Expected the company screen, got ${pickerUrl}`);

  await ok(
    await call("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ organizationId: orgId }),
    }),
    "Choosing the company",
  );
  const cont = await ok(
    await call("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: pickerUrl.search.slice(1) }),
    }),
    "Continuing after the company screen",
  );
  const consentUrl = new URL(cont.url as string, BASE);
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

// The first and last legs of every connection, shared by connectViaSso.
async function startAuthorize(): Promise<{ clientId: string; verifier: string; loginUrl: URL }> {
  newClientIp();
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
  return { clientId, verifier, loginUrl: new URL(toLogin.headers.get("location") ?? "", BASE) };
}

async function consentAndExchange(cookie: string, consentUrl: URL, clientId: string, verifier: string): Promise<Connection> {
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

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

export type SsoConnection = Connection & {
  // Where the browser went after the identity provider sent it back.
  landedOn: string;
  // The company the company screen showed first, when it was shown.
  preselected?: string | null;
};

// Connects through "Sign in with your company": our sign-in page sends the
// browser to the company's identity provider, which signs the person in
// (test/fake-idp.ts answers for it) and sends them back to
// /api/auth/sso/callback/<providerId>. If the company screen appears,
// `pick` chooses there (default: keep what it shows first).
export async function connectViaSso(email: string, pick?: string): Promise<SsoConnection> {
  const { clientId, verifier, loginUrl } = await startAuthorize();
  if (loginUrl.pathname !== "/sign-in") throw new Error(`Expected the sign-in page, got ${loginUrl}`);

  const start = await call("/api/auth/sign-in/sso", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, callbackURL: "/sign-in", errorCallbackURL: "/sign-in", oauth_query: loginUrl.search.slice(1) }),
  });
  const startCookie = cookiesOf(start);
  const idpUrl = new URL((await ok(start, "Starting SSO")).url as string);

  // The IdP signs the person in and redirects back with a code; the fake IdP
  // accepts the email itself as the code.
  const providerId = new URL(idpUrl.searchParams.get("redirect_uri") ?? "").pathname.split("/").pop() ?? "";
  const back = await call(
    `/api/auth/sso/callback/${providerId}?${new URLSearchParams({ code: email, state: idpUrl.searchParams.get("state") ?? "" })}`,
    // A real browser follows this redirect as a page load, which is what
    // tells Better Auth to carry the OAuth flow on with a redirect.
    { headers: { cookie: startCookie, accept: "text/html", "sec-fetch-mode": "navigate" } },
  );
  const location = new URL(back.headers.get("location") ?? "", BASE);
  if (back.status !== 302) throw new Error(`SSO callback answered ${back.status}: ${await back.text()}`);
  const failed = location.searchParams.get("error");
  if (failed) throw new Error(`SSO callback failed: ${failed}`);
  const cookie = [startCookie, cookiesOf(back)].filter(Boolean).join("; ");

  if (location.pathname !== "/choose-company") {
    return { ...(await consentAndExchange(cookie, location, clientId, verifier)), landedOn: location.pathname };
  }
  // The company screen starts on the session's active company.
  const session = (await (await call("/api/auth/get-session", { headers: { cookie } })).json()) as {
    session?: { activeOrganizationId?: string | null };
  };
  const preselected = session.session?.activeOrganizationId ?? null;
  await ok(
    await call("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ organizationId: pick ?? preselected }),
    }),
    "Choosing the company",
  );
  const cont = await ok(
    await call("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: location.search.slice(1) }),
    }),
    "Continuing after the company screen",
  );
  return { ...(await consentAndExchange(cookie, new URL(cont.url as string, BASE), clientId, verifier)), landedOn: location.pathname, preselected };
}

// Reconnects in a browser that is STILL SIGNED IN (it has the session
// cookie), the way a real person reconnects the app on the deployed server:
// /authorize skips the sign-in page and goes straight to the company screen.
// Tests elsewhere always sign in afresh, which would miss a picker that
// loops only when the session already exists.
export async function reconnectSignedIn(cookie: string, orgId: string): Promise<Connection & { screens: string[] }> {
  newClientIp();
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
  const screens: string[] = [];
  const first = await call(`/api/auth/oauth2/authorize?${authorize}`, { headers: { cookie } });
  const pickerUrl = new URL(first.headers.get("location") ?? "", BASE);
  screens.push(pickerUrl.pathname);
  if (pickerUrl.pathname !== "/choose-company") throw new Error(`Expected the company screen, got ${pickerUrl}`);
  await ok(
    await call("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ organizationId: orgId }),
    }),
    "Choosing the company",
  );
  const cont = await ok(
    await call("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: pickerUrl.search.slice(1) }),
    }),
    "Continuing after the company screen",
  );
  const next = new URL(cont.url as string, BASE);
  screens.push(next.pathname); // must be /consent: back to /choose-company is the loop
  return { ...(await consentAndExchange(cookie, next, clientId, verifier)), screens };
}
