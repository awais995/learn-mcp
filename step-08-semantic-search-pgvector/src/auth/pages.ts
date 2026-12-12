import { PAGES } from "./config";

// The three pages of the sign-in flow, as plain HTML. Better Auth redirects
// the browser here with a signed query string (oauth_query); each page sends
// that query back with its request so Better Auth can carry on the OAuth flow.
// No user data is put into the HTML on the server: the scripts read the URL
// and the API responses and write them with textContent, never innerHTML.

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  label { display: block; margin: .75rem 0 .25rem; }
  input, select { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1rem; cursor: pointer; }
  .error { color: #b42318; min-height: 1.2rem; }
  .muted { color: #59636e; font-size: .9rem; word-break: break-all; }
`;

// Shared helper: POST JSON to a Better Auth endpoint with the signed query,
// then follow the redirect it returns.
const SCRIPT_HELPERS = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  async function post(path, body) {
    errorBox.textContent = "";
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { errorBox.textContent = data.message || data.error_description || "Something went wrong."; return; }
    if (data.url) location.href = data.url;
  }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title><style>${STYLE}</style></head>
<body>${body}<p id="error" class="error" role="alert"></p>
<script>${SCRIPT_HELPERS}${script}</script></body></html>`;

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Scripts and styles only from this page, requests only to this Worker,
      // and no framing: another site can't hide the consent page in an iframe
      // and trick a user into clicking Allow (clickjacking).
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function signIn(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<form id="sign-in">
  <label for="si-email">Email</label><input id="si-email" type="email" autocomplete="email" required>
  <label for="si-password">Password</label><input id="si-password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form>
<h2>Sign in with your company (SSO)</h2>
<form id="sso">
  <label for="sso-email">Work email</label><input id="sso-email" type="email" autocomplete="email" required>
  <button type="submit">Continue with my company</button>
</form>
<h2>New here? Create an account</h2>
<form id="sign-up">
  <label for="su-name">Name</label><input id="su-name" autocomplete="name" required maxlength="100">
  <label for="su-email">Email</label><input id="su-email" type="email" autocomplete="email" required>
  <label for="su-password">Password (at least 8 characters)</label><input id="su-password" type="password" autocomplete="new-password" minlength="8" required>
  <button type="submit">Create account</button>
</form>`,
    `
  // "Sign in with your company" comes back here with ?error=... when it fails.
  const ssoErrors = {
    "account not linked": "An account with this email already exists and its email isn't verified yet, so your company sign-in can't be attached to it. Sign in with your password, or ask Stockroom to verify the email.",
  };
  const ssoError = new URLSearchParams(location.search).get("error");
  if (ssoError) errorBox.textContent = ssoErrors[ssoError] || "Company sign-in failed: " + ssoError;
  document.getElementById("sign-in").addEventListener("submit", (e) => {
    e.preventDefault();
    post("/sign-in/email", {
      email: document.getElementById("si-email").value,
      password: document.getElementById("si-password").value,
    });
  });
  // SSO: Better Auth finds the company's identity provider from the email's
  // domain and sends the browser there. When the person comes back signed in,
  // the signed query carries the connector's OAuth flow on to consent.
  document.getElementById("sso").addEventListener("submit", (e) => {
    e.preventDefault();
    post("/sign-in/sso", {
      email: document.getElementById("sso-email").value,
      callbackURL: "/sign-in",
      errorCallbackURL: "/sign-in",
    });
  });
  document.getElementById("sign-up").addEventListener("submit", (e) => {
    e.preventDefault();
    post("/sign-up/email", {
      name: document.getElementById("su-name").value,
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value,
    });
  });`,
  );
}

function chooseCompany(): Response {
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The app you are connecting will only see this company's data.</p>
<form id="choose">
  <label for="org">Company</label><select id="org" required></select>
  <button type="submit">Continue</button>
</form>`,
    `
  const select = document.getElementById("org");
  // Start on the session's company: after "Sign in with your company" that
  // is the company whose identity provider signed you in.
  Promise.all([
    fetch("/api/auth/organization/list", { credentials: "include" }).then((r) => r.json()),
    fetch("/api/auth/get-session", { credentials: "include" }).then((r) => r.json()).catch(() => null),
  ]).then(([orgs, session]) => {
    for (const org of orgs) {
      const option = document.createElement("option");
      option.value = org.id;
      option.textContent = org.name;
      select.append(option);
    }
    const active = session && session.session && session.session.activeOrganizationId;
    if (active) select.value = active;
  });
  document.getElementById("choose").addEventListener("submit", async (e) => {
    e.preventDefault();
    // Make the choice the session's active company, then let Better Auth
    // continue; the server checks the membership again (shouldRedirect).
    const res = await fetch("/api/auth/organization/set-active", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ organizationId: select.value }),
    });
    if (!res.ok) { errorBox.textContent = "Could not choose that company."; return; }
    post("/oauth2/continue", { postLogin: true });
  });`,
  );
}

function consent(): Response {
  return page(
    "Allow access",
    `<h1>Allow this app to use Stockroom?</h1>
<p><strong id="client-name">An app</strong> wants to use your Stockroom data on your behalf.</p>
<p class="muted">After you allow, you will be sent to: <strong id="redirect-host"></strong></p>
<p class="muted">App ID: <span id="client"></span></p>
<p class="muted">Access requested: <span id="scopes"></span></p>
<p class="muted">Only allow it if you started connecting this app yourself, just now.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>`,
    `
  const params = new URLSearchParams(location.search);
  // For Claude and ChatGPT the client_id is the URL of their metadata document.
  const clientId = params.get("client_id") || "";
  document.getElementById("client").textContent = clientId || "unknown";
  // The redirect address was checked against the app's registered addresses
  // before Better Auth sent you here. Show its host, so a look-alike app that
  // would send your sign-in somewhere unexpected stands out.
  try { document.getElementById("redirect-host").textContent = new URL(params.get("redirect_uri")).host; }
  catch { document.getElementById("redirect-host").textContent = "unknown"; }
  // The app's own name, as its metadata document or registration gave it.
  fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "include" })
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => { if (c && c.client_name) document.getElementById("client-name").textContent = c.client_name; })
    .catch(() => {});
  document.getElementById("scopes").textContent = params.get("scope") || "none";
  document.getElementById("allow").addEventListener("click", () => post("/oauth2/consent", { accept: true }));
  document.getElementById("deny").addEventListener("click", () => post("/oauth2/consent", { accept: false }));`,
  );
}

// Step 7: where an invitee accepts an invitation (invite_member gives the
// admin this link to pass on). Not part of the OAuth flow, so it doesn't use
// post() and its oauth_query: it signs in with a normal browser session, then
// calls the organization plugin's own endpoints, which check that the
// signed-in user's email is verified and equals the invited one.
function acceptInvitation(): Response {
  return page(
    "Accept invitation",
    `<h1>Join a company on Stockroom</h1>
<div id="signed-out" hidden>
  <p>Sign in with the email address the invitation was sent to.</p>
  <form id="sign-in">
    <label for="ai-email">Email</label><input id="ai-email" type="email" autocomplete="email" required>
    <label for="ai-password">Password</label><input id="ai-password" type="password" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
  </form>
  <p class="muted">No account yet? <a href="/sign-in">Create one</a> with the invited email first, then open this link again.</p>
</div>
<div id="signed-in" hidden>
  <p>Signed in as <strong id="who"></strong>.</p>
  <p id="details"></p>
  <button id="accept" type="button" hidden>Accept and join</button>
</div>
<p id="done" hidden>You have joined. To use this company in Claude or ChatGPT, disconnect the Stockroom app and connect it again, then pick this company.</p>`,
    `
  const id = new URLSearchParams(location.search).get("id") || "";
  async function api(path, init) {
    const res = await fetch("/api/auth" + path, { credentials: "include", headers: { "content-type": "application/json" }, ...init });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  }
  async function load() {
    errorBox.textContent = "";
    const session = await api("/get-session", { method: "GET" });
    if (!session.ok || !session.data || !session.data.user) {
      document.getElementById("signed-out").hidden = false;
      document.getElementById("signed-in").hidden = true;
      return;
    }
    document.getElementById("signed-out").hidden = true;
    document.getElementById("signed-in").hidden = false;
    document.getElementById("who").textContent = session.data.user.email;
    const inv = await api("/organization/get-invitation?id=" + encodeURIComponent(id), { method: "GET" });
    if (!inv.ok) { errorBox.textContent = inv.data.message || "This invitation can't be used."; return; }
    document.getElementById("details").textContent =
      "You are invited to " + (inv.data.organizationName || "a company") + " as " + (inv.data.role || "member") + ".";
    document.getElementById("accept").hidden = false;
  }
  document.getElementById("sign-in").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await api("/sign-in/email", { method: "POST", body: JSON.stringify({
      email: document.getElementById("ai-email").value,
      password: document.getElementById("ai-password").value,
    }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "Sign-in failed."; return; }
    load();
  });
  document.getElementById("accept").addEventListener("click", async () => {
    const r = await api("/organization/accept-invitation", { method: "POST", body: JSON.stringify({ invitationId: id }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "Couldn't accept the invitation."; return; }
    document.getElementById("signed-in").hidden = true;
    document.getElementById("done").hidden = false;
  });
  load();`,
  );
}

// Where a company admin links the company's own OIDC identity provider (Okta,
// Microsoft Entra ID, Auth0...) to the company, then proves the company owns
// the email domain. Better Auth's SSO endpoints need a signed-in browser
// session and check that the caller is an admin of the company themselves,
// so this page only calls them; it adds no rule of its own.
function companySso(): Response {
  return page(
    "Company sign-in (SSO)",
    `<h1>Link your company's identity provider</h1>
<div id="signed-out" hidden>
  <p>Sign in as an admin of the company.</p>
  <form id="sign-in">
    <label for="cs-email">Email</label><input id="cs-email" type="email" autocomplete="email" required>
    <label for="cs-password">Password</label><input id="cs-password" type="password" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
  </form>
</div>
<div id="signed-in" hidden>
  <p>Signed in as <strong id="who"></strong>.</p>
  <h2>1. Register the provider</h2>
  <form id="register">
    <label for="org">Company (you must be its admin)</label><select id="org" required></select>
    <label for="provider-id">Provider ID (lowercase letters, digits and dashes)</label><input id="provider-id" required pattern="[a-z0-9-]{3,40}" placeholder="acme-okta">
    <label for="issuer">Issuer URL (its origin must be in SSO_IDP_ORIGINS)</label><input id="issuer" type="url" required placeholder="https://dev-123456.okta.com">
    <label for="domain">Staff email domain</label><input id="domain" required placeholder="acme.com">
    <label for="client-id">Client ID</label><input id="client-id" required autocomplete="off">
    <label for="client-secret">Client secret</label><input id="client-secret" type="password" required autocomplete="off">
    <button type="submit">Register</button>
  </form>
  <h2>2. Prove the company owns the domain</h2>
  <form id="verify">
    <label for="verify-id">Provider ID</label><input id="verify-id" required pattern="[a-z0-9-]{3,40}">
    <button type="submit" id="show-record">Show the DNS record</button>
    <button type="button" id="check">Check the DNS record</button>
  </form>
  <div id="record" hidden>
    <p>In the IdP, set the sign-in redirect URI to:</p><p class="muted" id="redirect-uri"></p>
    <p>At the domain's DNS host, add a TXT record named</p><p class="muted" id="txt-name"></p>
    <p>with the value</p><p class="muted" id="txt-value"></p>
  </div>
  <p id="status" role="status"></p>
</div>`,
    `
  async function api(path, init) {
    const res = await fetch("/api/auth" + path, { credentials: "include", headers: { "content-type": "application/json" }, ...init });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }
  const status = document.getElementById("status");
  function showRecord(providerId, domain, token) {
    const name = "_better-auth-token-" + providerId;
    document.getElementById("redirect-uri").textContent = location.origin + "/api/auth/sso/callback/" + providerId;
    document.getElementById("txt-name").textContent = name + "." + (domain || "<your domain>");
    document.getElementById("txt-value").textContent = name + "=" + token;
    document.getElementById("record").hidden = false;
  }
  async function load() {
    const session = await api("/get-session", { method: "GET" });
    const signedIn = session.ok && session.data && session.data.user;
    document.getElementById("signed-out").hidden = !!signedIn;
    document.getElementById("signed-in").hidden = !signedIn;
    if (!signedIn) return;
    document.getElementById("who").textContent = session.data.user.email;
    const orgs = await api("/organization/list", { method: "GET" });
    const select = document.getElementById("org");
    select.replaceChildren();
    for (const org of orgs.ok ? orgs.data : []) {
      const option = document.createElement("option");
      option.value = org.id;
      option.textContent = org.name;
      select.append(option);
    }
  }
  document.getElementById("sign-in").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await api("/sign-in/email", { method: "POST", body: JSON.stringify({
      email: document.getElementById("cs-email").value,
      password: document.getElementById("cs-password").value,
    }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "Sign-in failed."; return; }
    load();
  });
  document.getElementById("register").addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.textContent = ""; status.textContent = "";
    const providerId = document.getElementById("provider-id").value;
    const domain = document.getElementById("domain").value.trim().toLowerCase();
    const r = await api("/sso/register", { method: "POST", body: JSON.stringify({
      providerId,
      issuer: document.getElementById("issuer").value,
      domain,
      organizationId: document.getElementById("org").value,
      oidcConfig: {
        clientId: document.getElementById("client-id").value,
        clientSecret: document.getElementById("client-secret").value,
        pkce: true,
      },
    }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "Couldn't register the provider."; return; }
    document.getElementById("client-secret").value = "";
    document.getElementById("verify-id").value = providerId;
    showRecord(providerId, domain, r.data.domainVerificationToken);
    status.textContent = "Registered. Nobody can sign in with it until the domain is verified (step 2).";
  });
  document.getElementById("verify").addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.textContent = ""; status.textContent = "";
    const providerId = document.getElementById("verify-id").value;
    const r = await api("/sso/request-domain-verification", { method: "POST", body: JSON.stringify({ providerId }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "Couldn't get the record."; return; }
    showRecord(providerId, "", r.data.domainVerificationToken);
  });
  document.getElementById("check").addEventListener("click", async () => {
    errorBox.textContent = ""; status.textContent = "";
    const providerId = document.getElementById("verify-id").value;
    const r = await api("/sso/verify-domain", { method: "POST", body: JSON.stringify({ providerId }) });
    if (!r.ok) { errorBox.textContent = r.data.message || "The DNS record wasn't found yet. DNS can take a while; try again later."; return; }
    status.textContent = "Domain verified. Staff with an email at this domain can now use \\"Sign in with your company\\".";
  });
  load();`,
  );
}

// Returns the page for this path, or null if the path is not a sign-in page.
export function renderAuthPage(pathname: string): Response | null {
  switch (pathname) {
    case PAGES.signIn:
      return signIn();
    case PAGES.chooseCompany:
      return chooseCompany();
    case PAGES.consent:
      return consent();
    case PAGES.acceptInvitation:
      return acceptInvitation();
    case PAGES.companySso:
      return companySso();
    default:
      return null;
  }
}
