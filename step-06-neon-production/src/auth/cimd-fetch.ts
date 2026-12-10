import type { CimdOptions } from "@better-auth/cimd";

type ClientMetadataResourceFetch = CimdOptions["fetchClientMetadataResource"];

// How our auth server fetches a Client ID Metadata Document (CIMD).
//
// When Claude or ChatGPT connects, its client_id is an HTTPS URL, such as
// https://chatgpt.com/oauth/client.json. The cimd() plugin fetches that URL to
// learn the client's name and redirect URIs. Fetching a URL that someone else
// chose is a classic server-side request forgery (SSRF) risk, so this function
// is the network boundary, and it is deliberately strict.
//
// Better Auth ships a transport for Node.js (@better-auth/cimd/node) that
// resolves DNS once and pins the address. Workers have no DNS API, so we can't
// do that here. What we rely on instead:
// - The cimd() plugin has already checked the URL (validateClientIdUrl):
//   HTTPS only, no credentials, no loopback, private or link-local hosts.
// - We refuse IP-address hosts and non-HTTPS URLs again here, in case a later
//   fetch (such as a client's jwks_uri) comes through this function.
// - A Worker's fetch() goes out through Cloudflare's network, which can't reach
//   your private network or the cloud metadata address unless you bind one
//   (a VPC or Tunnel binding), and this Worker binds none.
// - Redirects are never followed: a 3xx comes back to the plugin, which
//   rejects it. A 304 Not Modified is not a redirect: the plugin revalidates a
//   cached document with If-None-Match and needs that 304 back.
// - A short timeout, so a slow host can't hold a sign-in open.

const TIMEOUT_MS = 5_000;

function isIpLiteral(hostname: string): boolean {
  // IPv6 literals arrive in brackets; IPv4 is four dotted numbers.
  return hostname.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new Error(`Refusing to fetch client metadata over ${url.protocol}`);
  }
  if (isIpLiteral(url.hostname) || url.hostname === "localhost") {
    throw new Error("Refusing to fetch client metadata from an IP address or localhost");
  }

  // Always our timeout, and the plugin's own abort signal too when it sends one.
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  // redirect: "manual" hands a 301, 302, 303, 307 or 308 back as it is,
  // unfollowed, and the plugin rejects it. A 304 Not Modified is not a
  // redirect, so it comes back as it is too, and the plugin keeps its cached
  // copy. The If-None-Match header the plugin set travels in the request.
  return fetch(request, { redirect: "manual", signal });
};
