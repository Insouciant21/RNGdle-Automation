import { createLocalJWKSet, createRemoteJWKSet, customFetch, jwtVerify } from "jose";

export const ACCESS_ISSUER = "https://insouciant21.cloudflareaccess.com";
export const ACCESS_JWKS_URL = `${ACCESS_ISSUER}/cdn-cgi/access/certs`;
export const ACCESS_LOGIN_PATH = "/cdn-cgi/access/login";
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

export const INTERNAL_HEADERS = Object.freeze({
  kind: "x-rngdle-access-kind",
  subject: "x-rngdle-access-subject",
  csrf: "x-rngdle-csrf-token",
  expires: "x-rngdle-auth-expires",
});

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Module-level singleton so JWKS cache (10 min default) and 30s reload cooldown
// are shared across requests in the isolate.
// customFetch wraps JWKS retrieval so cross-realm network errors (workerd fetch
// TypeErrors from another realm or wrapped causes) are normalized into a single
// 503 AccessAuthError BEFORE jose can classify them as invalid-token errors.
const remoteJwks = createRemoteJWKSet(new URL(ACCESS_JWKS_URL), {
  timeoutDuration: 5_000,
  [customFetch]: async (url, init) => {
    try {
      const response = await fetch(url, init);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AccessAuthError("Access signing keys are temporarily unavailable", 503, "jwks_unavailable");
      }
      return response;
    } catch {
      throw new AccessAuthError("Access signing keys are temporarily unavailable", 503, "jwks_unavailable");
    }
  },
});
const localKeySetCache = new WeakMap();

export class AccessAuthError extends Error {
  constructor(message, status = 401, code = "invalid_token") {
    super(message);
    this.name = "AccessAuthError";
    this.status = status;
    this.code = code;
  }
}

export function parseCookieHeader(header) {
  const cookies = {};
  for (const part of String(header ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    if (name && !(name in cookies)) cookies[name] = value;
  }
  return cookies;
}

export function looksLikeJwt(value) {
  return typeof value === "string" && value.length >= 32 && value.length <= 16_384 &&
    value.split(".").length === 3 && !/[\s;]/.test(value);
}

export function isLoopbackRequest(request) {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(request.url).hostname);
  } catch {
    return false;
  }
}

// Local-only test JWKS override. Never active unless:
//  1. env.ACCESS_LOCAL_DEV_MODE === "1" (never emitted in production config; rejected by verifyBuildOutput), AND
//  2. request URL hostname is loopback, AND
//  3. env.CONTROL_PUBLIC_URL origin === request origin.
export function isLocalAccessTestMode(request, env) {
  if (env?.ACCESS_LOCAL_DEV_MODE !== "1") return false;
  if (!isLoopbackRequest(request)) return false;
  if (typeof env?.CONTROL_PUBLIC_URL !== "string" || !env.CONTROL_PUBLIC_URL) return false;
  try {
    return new URL(env.CONTROL_PUBLIC_URL).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function resolveJwks(env, request) {
  if (!isLocalAccessTestMode(request, env)) return remoteJwks;
  const raw = env.ACCESS_LOCAL_JWKS_JSON;
  if (typeof raw !== "string" || !raw.trim()) return remoteJwks;
  if (!localKeySetCache.has(env)) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new AccessAuthError("Local JWKS configuration is invalid", 503, "jwks_unavailable"); }
    if (!parsed || !Array.isArray(parsed.keys)) {
      throw new AccessAuthError("Local JWKS configuration is invalid", 503, "jwks_unavailable");
    }
    localKeySetCache.set(env, createLocalJWKSet(parsed));
  }
  return localKeySetCache.get(env);
}

// Extract the Access application JWT from Cf-Access-Jwt-Assertion (set by Access
// edge on authenticated requests) or the CF_Authorization cookie (browser sessions).
export function extractAccessAssertion(request, { allowCookie = true } = {}) {
  const headerToken = request.headers.get("cf-access-jwt-assertion");
  if (looksLikeJwt(headerToken)) return headerToken.trim();
  if (!allowCookie) return null;
  const cookieToken = parseCookieHeader(request.headers.get("cookie")).CF_Authorization;
  if (looksLikeJwt(cookieToken)) return cookieToken;
  return null;
}

function isJwksTransportError(error, seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  if (error.name === "AccessAuthError" && error.code === "jwks_unavailable") return true;
  const code = String(error.code ?? "");
  if (
    code === "ERR_JWKS_TIMEOUT" ||
    code === "ERR_JWKS_INVALID" ||
    code === "ERR_JOSE_GENERIC" ||
    /^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_\w+)$/.test(code)
  ) {
    return true;
  }
  // Cross-realm TypeError from fetch (workerd) or undici "fetch failed" TypeError.
  const name = String(error.name ?? "");
  const message = typeof error.message === "string" ? error.message : "";
  if (name === "TypeError" && /fetch failed|network|socket|connection|ECONN|aborted/i.test(message)) return true;
  return isJwksTransportError(error.cause, seen);
}

function classifyJoseFailure(error) {
  if (error instanceof AccessAuthError) return error;
  if (error?.name === "AccessAuthError") {
    return new AccessAuthError(error.message || "Authentication failed", Number(error.status) || 401, error.code || "invalid_token");
  }
  const code = error?.code;
  if (code === "ERR_JWT_EXPIRED") return new AccessAuthError("Access token has expired", 401, "token_expired");
  // JWKS retrieval failures (network error, timeout, non-200 from certs endpoint,
  // malformed JWKS document) must fail closed with 503, never treat as a bad login.
  if (isJwksTransportError(error)) {
    return new AccessAuthError("Access signing keys are temporarily unavailable", 503, "jwks_unavailable");
  }
  return new AccessAuthError("Access token is invalid", 401, "invalid_token");
}

function hasAudience(payloadAudience, expectedAudience) {
  if (!expectedAudience || typeof expectedAudience !== "string") {
    throw new AccessAuthError("Access audience is not configured", 503, "config_error");
  }
  if (typeof payloadAudience === "string") return payloadAudience === expectedAudience;
  if (Array.isArray(payloadAudience)) return payloadAudience.includes(expectedAudience);
  return false;
}

export async function deriveCsrfToken(assertion, audience, subject) {
  const encoder = new TextEncoder();
  const keyDigest = await crypto.subtle.digest("SHA-256", encoder.encode(assertion));
  const key = await crypto.subtle.importKey("raw", keyDigest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`rngdle-csrf-v1:${audience}:${subject}`));
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

// Verify an Access RS256 JWT for either the browser app ("browser") or the
// dedicated admin Service Token app ("admin"). Returns { assertion, csrfToken, ... }.
export async function verifyAccessRequest(request, env, kind = "browser") {
  if (kind !== "browser" && kind !== "admin") throw new Error(`Unknown Access verification kind: ${kind}`);
  const assertion = extractAccessAssertion(request, { allowCookie: kind === "browser" });
  if (!assertion) {
    // Local `astro dev` convenience: ONLY on loopback with matching origin and
    // ONLY when no explicit local test JWKS is configured (E2E sets ACCESS_LOCAL_JWKS_JSON
    // and therefore always requires real signed JWTs). Never active in production builds.
    if (
      isLocalAccessTestMode(request, env) &&
      (typeof env.ACCESS_LOCAL_JWKS_JSON !== "string" || !env.ACCESS_LOCAL_JWKS_JSON.trim())
    ) {
      const localSubject = kind === "admin" ? "local-dev-service-token.access" : "local-dev-user";
      const csrfToken = kind === "browser"
        ? await deriveCsrfToken("local-dev-only-session", env.ACCESS_AUD, localSubject)
        : null;
      return { kind, assertion: "local-dev-only-session", subject: localSubject, csrfToken, expiresAt: new Date(Date.now() + 3600_000).toISOString(), localDev: true };
    }
    throw new AccessAuthError("Cloudflare Access authentication is required", 401, "missing_token");
  }

  const expectedAudience = kind === "admin" ? env?.ACCESS_ADMIN_AUD : env?.ACCESS_AUD;
  if (typeof expectedAudience !== "string" || !expectedAudience) {
    throw new AccessAuthError(kind === "admin" ? "ACCESS_ADMIN_AUD is not configured" : "ACCESS_AUD is not configured", 503, "config_error");
  }

  const jwks = resolveJwks(env, request);
  let payload;
  try {
    ({ payload } = await jwtVerify(assertion, jwks, {
      issuer: ACCESS_ISSUER,
      algorithms: ["RS256"],
      requiredClaims: ["iss", "aud", "exp", "iat", "sub"],
    }));
  } catch (error) {
    throw classifyJoseFailure(error);
  }

  if (payload.type !== "app") {
    throw new AccessAuthError("Access token is not an application token", 403, "invalid_token_type");
  }
  if (!hasAudience(payload.aud, expectedAudience)) {
    throw new AccessAuthError("Access token audience does not match this application", 403, "invalid_audience");
  }

  const expiresAt = new Date(Number(payload.exp) * 1000).toISOString();
  if (kind === "admin") {
    // Service Token tokens have common_name = client ID and an empty subject.
    // A user identity token must never authenticate to /__admin.
    if (payload.sub !== "" || typeof payload.common_name !== "string" || !payload.common_name) {
      throw new AccessAuthError("Admin endpoint requires an Access Service Token identity", 403, "not_service_token");
    }
    return { kind, assertion, subject: payload.common_name, csrfToken: null, expiresAt };
  }

  if (typeof payload.sub !== "string" || !payload.sub || (typeof payload.common_name === "string" && payload.common_name)) {
    throw new AccessAuthError("Browser console requires a user identity", 403, "not_user_identity");
  }
  const csrfToken = await deriveCsrfToken(assertion, expectedAudience, payload.sub);
  return { kind, assertion, subject: payload.sub, csrfToken, expiresAt };
}

// Validate Origin / Sec-Fetch-Site / CSRF header for browser-originated non-GET requests.
export function assertBrowserCsrf(request, session) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return;
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (!origin || origin === "null" || origin !== url.origin) {
    throw new AccessAuthError("Cross-origin or missing Origin header is not allowed", 403, "invalid_origin");
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new AccessAuthError("Cross-site request is not allowed", 403, "cross_site");
  }
  const supplied = request.headers.get("x-csrf-token");
  if (!session.csrfToken || !supplied || !timingSafeEqualString(supplied, session.csrfToken)) {
    throw new AccessAuthError("Session token is stale; reload the page and retry without losing your changes", 403, "invalid_csrf");
  }
}

// Strip untrusted client-supplied headers and remove the raw Access token before
// forwarding to the Durable Object over its internal binding.
export function buildInternalRequest(request, body, session) {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-rngdle-")) headers.delete(name);
  }
  headers.delete("cf-access-jwt-assertion");
  headers.set(INTERNAL_HEADERS.kind, session.kind);
  headers.set(INTERNAL_HEADERS.subject, session.subject);
  headers.set(INTERNAL_HEADERS.expires, session.expiresAt);
  if (session.csrfToken) headers.set(INTERNAL_HEADERS.csrf, session.csrfToken);
  else headers.delete(INTERNAL_HEADERS.csrf);

  const init = { method: request.method, headers, redirect: "manual" };
  if (body !== undefined) init.body = body;
  return new Request(request.url, init);
}
