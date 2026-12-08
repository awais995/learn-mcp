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
  fetch("/api/auth/organization/list", { credentials: "include" })
    .then((r) => r.json())
    .then((orgs) => {
      for (const org of orgs) {
        const option = document.createElement("option");
        option.value = org.id;
        option.textContent = org.name;
        select.append(option);
      }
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
<p><strong id="client-name">An app</strong> wants to use your Stockroom notes on your behalf.</p>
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

// Returns the page for this path, or null if the path is not a sign-in page.
export function renderAuthPage(pathname: string): Response | null {
  switch (pathname) {
    case PAGES.signIn:
      return signIn();
    case PAGES.chooseCompany:
      return chooseCompany();
    case PAGES.consent:
      return consent();
    default:
      return null;
  }
}
