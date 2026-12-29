import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ACCESS_ISSUER, INTERNAL_HEADERS } from "../../src/access-auth.js";

export const TEST_CONTROL_ORIGIN = "http://[::1]:4322";
export const TEST_BROWSER_AUD = "test-browser-aud";
export const TEST_ADMIN_AUD = "test-admin-aud";
export const TEST_CSRF = "test-csrf-token-value";

// Headers that src/worker.js sets on requests forwarded to the Durable Object
// after verifying the Access RS256 JWT and stripping client-supplied values.
export function serviceBrowserHeaders({ csrf = TEST_CSRF, method = "GET", origin = "https://control.example.com", extra = {} } = {}) {
  const headers = {
    [INTERNAL_HEADERS.kind]: "browser",
    [INTERNAL_HEADERS.subject]: "test-user-sub",
    [INTERNAL_HEADERS.expires]: new Date(Date.now() + 3600_000).toISOString(),
    ...extra,
  };
  if (csrf && !["GET", "HEAD"].includes(method.toUpperCase())) {
    headers[INTERNAL_HEADERS.csrf] = csrf;
    headers["x-csrf-token"] = csrf;
    headers.Origin = origin ?? TEST_CONTROL_ORIGIN;
  } else if (csrf) {
    headers[INTERNAL_HEADERS.csrf] = csrf;
  }
  return headers;
}

export function serviceAdminHeaders(extra = {}) {
  return {
    [INTERNAL_HEADERS.kind]: "admin",
    [INTERNAL_HEADERS.subject]: "test-service-token-id.access",
    [INTERNAL_HEADERS.expires]: new Date(Date.now() + 3600_000).toISOString(),
    ...extra,
  };
}

// For testing JWT verification (access-auth.js and worker.js) offline with a
// freshly generated RS256 keypair and loopback-only local JWKS binding.
export async function createJwtFixture() {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid: "unit-test-key", alg: "RS256", use: "sig" };
  const env = {
    ACCESS_AUD: TEST_BROWSER_AUD,
    ACCESS_ADMIN_AUD: TEST_ADMIN_AUD,
    ACCESS_LOCAL_DEV_MODE: "1",
    ACCESS_LOCAL_JWKS_JSON: JSON.stringify({ keys: [publicJwk] }),
    CONTROL_PUBLIC_URL: TEST_CONTROL_ORIGIN,
  };

  async function mint({
    aud = TEST_BROWSER_AUD,
    sub = "user-sub-123",
    commonName,
    issuer = ACCESS_ISSUER,
    type = "app",
    expiresInSeconds = 3600,
    extraClaims = {},
    kid = "unit-test-key",
  } = {}) {
    const claims = { type, ...extraClaims };
    if (commonName !== undefined) claims.common_name = commonName;
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + expiresInSeconds)
      .sign(privateKey);
  }

  const browserJwt = () => mint();
  const adminJwt = () => mint({ aud: TEST_ADMIN_AUD, sub: "", commonName: "test-service-token-id.access" });

  return { env, mint, browserJwt, adminJwt };
}
