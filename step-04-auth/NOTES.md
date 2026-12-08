# Step 04 notes

Live MCP server: https://learn-mcp-step-04.awais-mcp.workers.dev/mcp

## Enterprise-Managed Authorization vs SSO

*Drafted with Claude from the README's prompt 9. Read it, check it against the linked docs, and change anything you would say differently.*

**SSO (what this step builds, with `@better-auth/sso`).** A person signs in to *our* auth server with their company account. When they click Connect in Claude or ChatGPT, our sign-in page sends them to the company's identity provider (IdP), such as Okta or Entra ID, which proves who they are and sends them back. From then on it is the normal connector OAuth flow: our consent page, our `mcp()` server issuing our own token for `/mcp`. Each person still connects each app themselves, clicking Allow. The company decides who can *log in*; it doesn't decide which AI apps may use our server.

**Enterprise-Managed Authorization (EMA).** The company's IdP decides which employees may use our server from which AI app, ahead of time, with no consent screen. The employee is already signed in to the AI app with their work account. The app asks the IdP for an **ID-JAG** (Identity Assertion JWT Authorization Grant) for our server, using token exchange (RFC 8693, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`). The IdP checks its policy and, if allowed, signs one. The app then sends the ID-JAG straight to our token endpoint with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, without ever sending the user to our sign-in page, and gets our access token back. Revoking access happens once, in the IdP, for every app.

| | SSO | Enterprise-Managed Authorization |
| --- | --- | --- |
| Who decides access to our server | Each user, on our consent page | The company's IdP policy, set by IT |
| Does the user see our sign-in and consent pages? | Yes, then the IdP's login | No |
| What reaches our auth server | The user's browser, after the IdP login | An ID-JAG, sent by the AI app to our token endpoint |
| Revoking | Per user, per app (and removing them from the company) | Once, in the IdP |

**What our auth server would need to accept an ID-JAG**

1. Accept `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` at `/api/auth/oauth2/token`, with the ID-JAG as `assertion`, and advertise the extension in our authorization server metadata.
2. Know which IdPs we trust, per company: each company's issuer URL and JWKS URL (the SSO provider we already store for it is a natural place).
3. Verify the ID-JAG: its signature against that IdP's published keys (JWKS), `iss` equal to the company's IdP issuer, `aud` equal to *our* issuer (`.../api/auth`), not expired (`exp`, with a small clock skew), `typ` of `oauth-id-jag+jwt`, its `client_id` matching the AI app that presents it, its `resource` (if present) equal to our `/mcp` URL, and a `jti` we haven't seen before (stored in D1 to stop replays).
4. Map the identity: look up the user by the stable `sub` from that issuer first; only if there is none, fall back to the `email` claim to link an account created before EMA was turned on, and only for an email domain that company has verified.
5. Map the company: the IdP that signed it tells us which company (`orgId`); the user must be a member of it.
6. Issue *our own* access token for `/mcp`, with `sub` = our user ID and `org_id` = that company, never passing the IdP's token through. Our usual rules then apply unchanged: the role is still read from the member table on every request.

**Does Better Auth support it?** Not in Better Auth itself as of 1.7.30 (checked 2026-12-08): neither `better-auth`, `@better-auth/mcp` nor `@better-auth/oauth-provider` handles the jwt-bearer grant or ID-JAGs. A community plugin, `better-auth-id-jag` (v0.9.0, published 2026-11-30 by one maintainer), says it does. It isn't part of Better Auth, isn't 1.0 yet, and would sit in the most sensitive part of the server, so I didn't build EMA in this step.

## Reflection

- **What I learned:** Before today, I thought signing in to an MCP server simply meant entering a username and password. Now I understand that OAuth allows me to sign in through my server's own page, so Claude never sees my password. Instead, Claude receives an access token. The `wrangler tail` logs helped me understand the flow: the `401` response, discovery documents, `/sign-in`, `/consent`, and `/token`. I also learned that the server checks the user's role from the database on every call because permissions can change, and an old token should not be trusted for the latest role.

- **What was hard, and how I got past it:** One challenge was understanding the errors during testing. First, I got a "Cannot find package" error because I had not run `npm install`. Then I faced a "./conventions" error caused by a Windows test-loading issue. I learned that different errors can have different causes, so I should read error messages carefully, investigate the actual problem, and solve one issue at a time instead of assuming everything is broken.

- **What I will learn next on my own:** I still need to understand JWTs more deeply, especially how tokens are created, verified, and used during authentication. This week, I will read more about JWTs and CIMD, review the OAuth flow, and try setting up a free Okta account to test SSO in a real environment. My goal is to understand not only how authentication works but also why each step is necessary.
