import { vi } from "vitest";

// A pretend company identity provider (think Okta or Entra ID) at
// https://idp.acme.example, so the tests can run "Sign in with your company"
// end to end without a real IdP. The Worker reaches the IdP only with
// fetch(), so the fake answers those calls: the token endpoint returns an ID
// token signed with a key published at the JWKS endpoint. To keep it short,
// the authorization code IS the email of the person signing in.
export const IDP = "https://idp.acme.example";
export const IDP_CLIENT_ID = "stockroom";

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

export async function startFakeIdp(): Promise<void> {
  const keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;

  async function idToken(email: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const header = b64urlJson({ alg: "RS256", typ: "JWT", kid: "test" });
    const body = b64urlJson({ iss: IDP, aud: IDP_CLIENT_ID, sub: `idp|${email}`, email, email_verified: true, name: email.split("@")[0], iat: now, exp: now + 300 });
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${header}.${body}`));
    return `${header}.${body}.${b64url(signature)}`;
  }

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== IDP) return realFetch(input, init);
    if (url.pathname === "/jwks") return Response.json({ keys: [{ ...publicJwk, kid: "test", alg: "RS256", use: "sig" }] });
    if (url.pathname === "/token") {
      const code = new URLSearchParams(await request.text()).get("code") ?? "";
      return Response.json({ access_token: "idp-access-token", token_type: "Bearer", expires_in: 300, id_token: await idToken(code) });
    }
    return new Response("not found", { status: 404 });
  });
}

// The provider a company admin registers on /company-sso, pointed at the fake IdP.
export function oidcProvider(orgId: string, domain: string) {
  return {
    providerId: `acme-${crypto.randomUUID().slice(0, 8)}`,
    issuer: IDP,
    domain,
    organizationId: orgId,
    oidcConfig: {
      clientId: IDP_CLIENT_ID,
      clientSecret: "test-client-secret",
      skipDiscovery: true,
      pkce: true,
      authorizationEndpoint: `${IDP}/authorize`,
      tokenEndpoint: `${IDP}/token`,
      jwksEndpoint: `${IDP}/jwks`,
    },
  };
}
