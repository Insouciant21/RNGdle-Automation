import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  ACCESS_ISSUER,
  AccessAuthError,
  INTERNAL_HEADERS,
  assertBrowserCsrf,
  buildInternalRequest,
  deriveCsrfToken,
  verifyAccessRequest,
} from "../src/access-auth.js";
import { createJwtFixture, TEST_BROWSER_AUD, TEST_ADMIN_AUD } from "./helpers/access-fixture.js";

function req(token, { path = "/api/overview", method = "GET", origin, csrf, secFetchSite, viaCookie = false, headers = {} } = {}) {
  const h = { ...headers };
  if (token) {
    if (viaCookie) h.cookie = `CF_Authorization=${encodeURIComponent(token)}`;
    else h["cf-access-jwt-assertion"] = token;
  }
  if (origin !== undefined) h.origin = origin;
  if (csrf !== undefined) h["x-csrf-token"] = csrf;
  if (secFetchSite !== undefined) h["sec-fetch-site"] = secFetchSite;
  return new Request(`http://[::1]:4322${path}`, { method, headers: h });
}

test("browser JWT: verifies RS256 signature, issuer, audience, type=app and non-empty sub; derives deterministic CSRF", async () => {
  const f = await createJwtFixture();
  const token = await f.browserJwt();
  const session = await verifyAccessRequest(req(token), f.env, "browser");
  assert.equal(session.kind, "browser");
  assert.equal(session.subject, "user-sub-123");
  assert.equal(session.csrfToken, await deriveCsrfToken(token, TEST_BROWSER_AUD, "user-sub-123"));
  assert.ok(Date.parse(session.expiresAt) > Date.now());
  assert.equal(session.csrfToken.includes(token), false);

  // Cookie transport also works for browser requests.
  const viaCookie = await verifyAccessRequest(req(token, { viaCookie: true }), f.env, "browser");
  assert.equal(viaCookie.subject, session.subject);

  // Header takes precedence over an invalid cookie token.
  const both = await verifyAccessRequest(req(token, { headers: { cookie: "CF_Authorization=garbage.cookie.value.too.short" } }), f.env, "browser");
  assert.equal(both.subject, "user-sub-123");
});

test("browser JWT rejects wrong AUD, wrong issuer, expired, non-app type, missing sub, and service-token identity", async () => {
  const f = await createJwtFixture();
  const otherKeyToken = await (async () => {
    const { SignJWT, generateKeyPair } = await import("jose");
    const { privateKey } = await generateKeyPair("RS256");
    return new SignJWT({ type: "app" }).setProtectedHeader({ alg: "RS256", kid: "unit-test-key" })
      .setIssuer(ACCESS_ISSUER).setAudience(TEST_BROWSER_AUD).setSubject("attacker").setIssuedAt().setExpirationTime("1h").sign(privateKey);
  })();

  const cases = [
    [await f.mint({ aud: "wrong-aud" }), 403, "invalid_audience"],
    [await f.mint({ aud: TEST_ADMIN_AUD }), 403, "invalid_audience"],
    [await f.mint({ issuer: "https://evil.example.com" }), 401, "invalid_token"],
    [await f.mint({ expiresInSeconds: -120 }), 401, "token_expired"],
    [await f.mint({ type: "global" }), 403, "invalid_token_type"],
    [await f.mint({ sub: "" }), 403, "not_user_identity"],
    [await f.mint({ sub: "", commonName: "svc.access", aud: TEST_BROWSER_AUD }), 403, "not_user_identity"],
    [await f.mint({ commonName: "svc.access" }), 403, "not_user_identity"],
    [otherKeyToken, 401, "invalid_token"],
    ["not-a-jwt", 401, "missing_token"],
    [null, 401, "missing_token"],
  ];
  for (const [token, status, code] of cases) {
    await assert.rejects(
      verifyAccessRequest(req(token), f.env, "browser"),
      (err) => err instanceof AccessAuthError && err.status === status && err.code === code,
      `expected ${status}/${code} for token case`,
    );
  }
});

test("admin JWT requires ACCESS_ADMIN_AUD, non-empty common_name, and empty sub; rejects browser user tokens", async () => {
  const f = await createJwtFixture();
  const adminToken = await f.adminJwt();
  const session = await verifyAccessRequest(req(adminToken, { path: "/__admin/status" }), f.env, "admin");
  assert.equal(session.kind, "admin");
  assert.equal(session.subject, "test-service-token-id.access");
  assert.equal(session.csrfToken, null);

  // Admin verification never reads CF_Authorization cookies (no cookie-based admin CSRF surface).
  await assert.rejects(
    verifyAccessRequest(req(adminToken, { viaCookie: true }), f.env, "admin"),
    (err) => err.status === 401 && err.code === "missing_token",
  );

  const invalidAdminCases = [
    await f.browserJwt(),
    await f.mint({ aud: TEST_ADMIN_AUD, sub: "user-sub", commonName: "svc.access" }),
    await f.mint({ aud: TEST_ADMIN_AUD, sub: "", commonName: "" }),
    await f.mint({ aud: TEST_ADMIN_AUD, sub: "" }),
    await f.mint({ aud: TEST_BROWSER_AUD, sub: "" , commonName: "svc.access" }),
  ];
  for (const token of invalidAdminCases) {
    await assert.rejects(verifyAccessRequest(req(token), f.env, "admin"), (err) => err instanceof AccessAuthError && err.status === 403);
  }
});

test("CSRF and Origin/Sec-Fetch-Site enforcement on browser mutations; admin and GET exempt", async () => {
  const f = await createJwtFixture();
  const token = await f.browserJwt();
  const session = await verifyAccessRequest(req(token), f.env, "browser");

  assertBrowserCsrf(req(token), session); // GET ok without CSRF
  assertBrowserCsrf(req(token, { method: "POST", origin: "http://[::1]:4322", csrf: session.csrfToken, secFetchSite: "same-origin" }), session);
  assertBrowserCsrf(req(token, { method: "POST", origin: "http://[::1]:4322", csrf: session.csrfToken }), session); // Sec-Fetch-Site optional when present

  const badCases = [
    [{ method: "POST", csrf: session.csrfToken }], // missing Origin
    [{ method: "POST", origin: "null", csrf: session.csrfToken }],
    [{ method: "POST", origin: "http://evil.example", csrf: session.csrfToken }],
    [{ method: "POST", origin: "http://[::1]:4322", secFetchSite: "cross-site", csrf: session.csrfToken }],
    [{ method: "POST", origin: "http://[::1]:4322", secFetchSite: "same-site", csrf: session.csrfToken }],
    [{ method: "POST", origin: "http://[::1]:4322" }], // missing CSRF header
    [{ method: "POST", origin: "http://[::1]:4322", csrf: "wrong-csrf-value" }],
    [{ method: "PATCH", origin: "http://[::1]:4322", csrf: session.csrfToken.slice(0, -2) + "aa" }],
  ];
  for (const [opts] of badCases) {
    assert.throws(() => assertBrowserCsrf(req(token, opts), session), (err) => err.status === 403);
  }
});

test("JWKS transport failures (non-200, cross-realm TypeError, ECONNRESET cause chain) map to 503 jwks_unavailable, while bad tokens stay 401/403", async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const vm = await import("node:vm");
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const { privateKey: attackerKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: "transport-test-kid", alg: "RS256", use: "sig" };
  const now = Math.floor(Date.now() / 1000);
  const mint = (key = privateKey, aud = TEST_BROWSER_AUD) => new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "transport-test-kid" })
    .setIssuer(ACCESS_ISSUER)
    .setAudience(aud)
    .setSubject("user-123")
    .setIssuedAt(now - 10)
    .setExpirationTime(now + 3600)
    .sign(key);

  const token = await mint();
  const prodEnv = { ACCESS_AUD: TEST_BROWSER_AUD, ACCESS_ADMIN_AUD: TEST_ADMIN_AUD, CONTROL_PUBLIC_URL: "https://control.example.com" };
  const prodReq = new Request("https://control.example.com/api/overview", { headers: { "cf-access-jwt-assertion": token } });

  let counter = 0;
  async function withFetch(impl, fn) {
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    try {
      // Unique query gives each scenario a cold module-level remoteJwks cache.
      const mod = await import(`../src/access-auth.js?jwks-scenario=${++counter}-${Date.now()}`);
      return await fn(mod);
    } finally {
      globalThis.fetch = original;
    }
  }

  const jwksOk = () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "content-type": "application/json" } });

  // Cross-realm TypeError (like workerd fetch realm mismatch) thrown by fetch.
  await withFetch(async () => { throw vm.runInNewContext('new TypeError("network socket closed")'); }, async (mod) => {
    await assert.rejects(mod.verifyAccessRequest(prodReq, prodEnv, "browser"),
      (err) => err.status === 503 && err.code === "jwks_unavailable");
  });

  // Error with nested ECONNRESET cause (cross-realm plain object cause).
  await withFetch(async () => { throw vm.runInNewContext('Object.assign(new Error("request failed"), { cause: { code: "ECONNRESET" } })'); }, async (mod) => {
    await assert.rejects(mod.verifyAccessRequest(prodReq, prodEnv, "browser"),
      (err) => err.status === 503 && err.code === "jwks_unavailable");
  });

  // JWKS endpoint HTTP 503 / 500 / bad JSON / malformed JWKS document all map to 503, never 401.
  for (const makeResponse of [
    () => new Response("Service Unavailable", { status: 503 }),
    () => new Response("Internal Server Error", { status: 500 }),
    () => new Response("not json at all", { status: 200, headers: { "content-type": "application/json" } }),
    () => new Response(JSON.stringify({ foo: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
  ]) {
    await withFetch(async () => makeResponse(), async (mod) => {
      await assert.rejects(mod.verifyAccessRequest(prodReq, prodEnv, "browser"),
        (err) => err.status === 503 && err.code === "jwks_unavailable");
    });
  }

  // Once JWKS is reachable, genuine token problems remain 401/403 (never misclassified as 503).
  await withFetch(async () => jwksOk(), async (mod) => {
    const okSession = await mod.verifyAccessRequest(prodReq, prodEnv, "browser");
    assert.equal(okSession.subject, "user-123");

    const badSig = await mint(attackerKey);
    await assert.rejects(
      mod.verifyAccessRequest(new Request("https://control.example.com/api/overview", { headers: { "cf-access-jwt-assertion": badSig } }), prodEnv, "browser"),
      (err) => err.status === 401 && err.code === "invalid_token",
    );
    await assert.rejects(
      mod.verifyAccessRequest(new Request("https://control.example.com/api/overview", { headers: { "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.invalidpayload.signaturepart" } }), prodEnv, "browser"),
      (err) => err.status === 401 && err.code === "invalid_token",
    );
    // Unknown kid triggers a refresh; when JWKS fetch fails during refresh it is still 503, not 401.
  });

  await withFetch(async () => { throw new TypeError("fetch failed"); }, async (mod) => {
    // Warm cache then evict key by kid miss is covered by cooldown; also directly exercise classify via fetch failure on unknown kid.
    const unknownKid = await new SignJWT({ type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "unknown-kid-9999" })
      .setIssuer(ACCESS_ISSUER).setAudience(TEST_BROWSER_AUD).setSubject("user-123")
      .setIssuedAt(now - 10).setExpirationTime(now + 3600).sign(privateKey);
    await assert.rejects(
      mod.verifyAccessRequest(new Request("https://control.example.com/api/overview", { headers: { "cf-access-jwt-assertion": unknownKid } }), prodEnv, "browser"),
      (err) => err.status === 503 && err.code === "jwks_unavailable",
    );
  });

  // Also verify env without ACCESS_AUD fails closed with 503 config_error.
  await assert.rejects(verifyAccessRequest(req(token), { ...prodEnv, ACCESS_LOCAL_DEV_MODE: "1", ACCESS_LOCAL_JWKS_JSON: JSON.stringify({ keys: [jwk] }), ACCESS_AUD: "" }, "browser"),
    (err) => err.status === 503 && err.code === "config_error");
});

test("buildInternalRequest strips client-supplied x-rngdle-* headers, assertion header, and sets server-verified context", async () => {
  const f = await createJwtFixture();
  const token = await f.browserJwt();
  const session = await verifyAccessRequest(req(token), f.env, "browser");
  const incoming = new Request("http://[::1]:4322/api/settings", {
    method: "PATCH",
    headers: {
      "cf-access-jwt-assertion": token,
      "x-rngdle-access-kind": "admin",
      "x-rngdle-access-subject": "forged",
      "x-rngdle-csrf-token": "forged-csrf",
      "x-rngdle-custom-evil": "1",
      origin: "http://[::1]:4322",
      "content-type": "application/json",
    },
    body: '{"POEM_ENABLED":false}',
  });
  const internal = buildInternalRequest(incoming, Buffer.from('{"POEM_ENABLED":false}'), session);
  assert.equal(internal.headers.get("cf-access-jwt-assertion"), null);
  assert.equal(internal.headers.get(INTERNAL_HEADERS.kind), "browser");
  assert.equal(internal.headers.get(INTERNAL_HEADERS.subject), "user-sub-123");
  assert.equal(internal.headers.get(INTERNAL_HEADERS.csrf), session.csrfToken);
  assert.equal(internal.headers.get("x-rngdle-custom-evil"), null);
  assert.equal(await internal.text(), '{"POEM_ENABLED":false}');
});

test("local dev auto-login is strictly gated to loopback+origin match and disabled when test JWKS is set", async () => {
  const f = await createJwtFixture();
  // Without ACCESS_LOCAL_JWKS_JSON, local dev mode allows loopback browser with matching origin
  const devEnv = { ...f.env };
  delete devEnv.ACCESS_LOCAL_JWKS_JSON;
  const s = await verifyAccessRequest(req(null, { headers: { accept: "text/html" } }), devEnv, "browser");
  assert.equal(s.localDev, true);
  assert.equal(s.subject, "local-dev-user");
  assert.ok(s.csrfToken);

  // Non-loopback host: never bypasses (returns 401 missing_token).
  const publicReq = new Request("https://control.example.com/api/overview", { headers: { accept: "text/html" } });
  await assert.rejects(verifyAccessRequest(publicReq, devEnv, "browser"), (err) => err.status === 401);

  // Origin mismatch between request and CONTROL_PUBLIC_URL: never bypasses.
  const wrongPortReq = new Request("http://[::1]:9999/api/overview");
  await assert.rejects(verifyAccessRequest(wrongPortReq, devEnv, "browser"), (err) => err.status === 401);

  // Non-loopback Host header on localhost hostname -> still loopback hostname check uses URL hostname; explicit non-loopback URL is blocked above.

  // With ACCESS_LOCAL_JWKS_JSON set (E2E mode), missing JWT must return 401.
  await assert.rejects(verifyAccessRequest(req(null), f.env, "browser"), (err) => err.status === 401 && err.code === "missing_token");
});
