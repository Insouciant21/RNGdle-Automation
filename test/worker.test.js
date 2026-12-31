import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { registerHooks } from "node:module";
import { MemoryStorage } from "./helpers/cloud-fixture.js";

const MAX_EMAIL_BYTES = 2 * 1024 * 1024;

// Isolate Worker-only modules so the real default export in src/worker.js can be
// imported in plain Node tests (each test file runs in its own child process).
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cf-workers", shortCircuit: true };
    }
    if (specifier === "@astrojs/cloudflare/handler") {
      return { url: "virtual:astro-handler", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:cf-workers") {
      return {
        format: "module",
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
        shortCircuit: true,
      };
    }
    if (url === "virtual:astro-handler") {
      return {
        format: "module",
        source: "export async function handle() { return new Response('astro'); }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const workerModule = await import("../src/worker.js");
const worker = workerModule.default;
hooks.deregister();

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function byteStream(totalBytes, chunkSize = 256 * 1024) {
  return new ReadableStream({
    pull(controller) {
      const remaining = totalBytes - (this.sent ?? 0);
      if (remaining <= 0) { controller.close(); return; }
      const size = Math.min(chunkSize, remaining);
      controller.enqueue(new Uint8Array(size).fill(97));
      this.sent = (this.sent ?? 0) + size;
    },
  });
}

function mockEnv(result = { accepted: true }) {
  const calls = [];
  return {
    calls,
    env: {
      AUTOMATION: {
        getByName(name) {
          return {
            async inboundEmail(payload) {
              calls.push({ name, payload });
              return result;
            },
          };
        },
      },
    },
  };
}

function emailMessage(overrides = {}) {
  const rejects = [];
  const message = {
    from: "player@example.com",
    to: "inbound@example.com",
    headers: new Headers({ "authentication-results": "spf=pass dkim=pass" }),
    setReject(reason) { rejects.push(reason); },
  };
  Object.defineProperties(message, Object.getOwnPropertyDescriptors(overrides));
  return { message, rejects };
}

test("email() rejects rawSize above 2 MiB without reading message.raw or calling the DO", async () => {
  const { message, rejects } = emailMessage({
    rawSize: MAX_EMAIL_BYTES + 1,
    get raw() { throw new Error("raw stream must not be read for oversized email"); },
  });
  const { env, calls } = mockEnv();
  await worker.email(message, env, {});
  assert.deepEqual(rejects, ["Inbound email exceeds maximum allowed size"]);
  assert.equal(calls.length, 0);
});

test("email() accepts rawSize and stream exactly equal to 2 MiB", async () => {
  const { message, rejects } = emailMessage({ rawSize: MAX_EMAIL_BYTES, raw: byteStream(MAX_EMAIL_BYTES) });
  const { env, calls } = mockEnv();
  await worker.email(message, env, {});
  assert.deepEqual(rejects, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.raw.byteLength, MAX_EMAIL_BYTES);
});

test("email() falls back to bounded stream reading when rawSize is missing", async () => {
  const { message, rejects } = emailMessage({ raw: byteStream(MAX_EMAIL_BYTES + 1) });
  const { env, calls } = mockEnv();
  await worker.email(message, env, {});
  assert.deepEqual(rejects, ["Inbound email exceeds maximum allowed size"]);
  assert.equal(calls.length, 0);
});

test("email() enforces stream limit even when rawSize under-reports the payload", async () => {
  const { message, rejects } = emailMessage({
    rawSize: 1024,
    raw: byteStream(MAX_EMAIL_BYTES + 1024),
  });
  const { env, calls } = mockEnv();
  await worker.email(message, env, {});
  assert.deepEqual(rejects, ["Inbound email exceeds maximum allowed size"]);
  assert.equal(calls.length, 0);
});

test("email() forwards concatenated raw bytes, envelope addresses, and authentication-results", async () => {
  const part1 = new TextEncoder().encode("From: player@example.com\r\n");
  const part2 = new TextEncoder().encode("Subject: login\r\n\r\nhttps://example.test/auth");
  const expectedLength = part1.byteLength + part2.byteLength;
  const { message, rejects } = emailMessage({
    rawSize: expectedLength,
    raw: streamOf([part1, part2]),
  });
  const { env, calls } = mockEnv({ accepted: true });
  await worker.email(message, env, {});
  assert.deepEqual(rejects, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "primary");
  assert.equal(calls[0].payload.from, "player@example.com");
  assert.equal(calls[0].payload.to, "inbound@example.com");
  assert.equal(calls[0].payload.authResults, "spf=pass dkim=pass");
  assert.equal(calls[0].payload.raw.byteLength, expectedLength);
  const combined = Buffer.concat([part1, part2]);
  assert.deepEqual(Buffer.from(calls[0].payload.raw), combined);
});

test("email() preserves DO rejection reason and falls back to a default reason", async () => {
  for (const [result, expected] of [
    [{ accepted: false, reason: "Inbound sender is not authorized" }, "Inbound sender is not authorized"],
    [{ accepted: false }, "Inbound email rejected"],
    [null, "Inbound email rejected"],
  ]) {
    const { message, rejects } = emailMessage({ raw: streamOf([new TextEncoder().encode("hi")]) });
    const { env } = mockEnv(result);
    await worker.email(message, env, {});
    assert.deepEqual(rejects, [expected]);
  }
});

import { deriveCsrfToken, INTERNAL_HEADERS } from "../src/access-auth.js";
import { createJwtFixture } from "./helpers/access-fixture.js";

test("Bot Gateway has one signed ingress while code issuance and revocation require Access and CSRF", async () => {
  const fixture = await createJwtFixture();
  const origin = fixture.env.CONTROL_PUBLIC_URL;
  const endpoint = origin + "/api/bot/gateway";
  const settings = origin + "/api/bot/notifications";
  const secret = "test-gateway-signing-secret";
  const namespace = {
    idFromName: (name) => name,
    getByName(name) {
      assert.equal(name, "bot-notifications");
      return notifications;
    },
  };
  const env = {
    ...fixture.env,
    BOT_GATEWAY_URL: "https://bot.example.test",
    BOT_GATEWAY_SIGNING_SECRET: secret,
    BOT_GATEWAY_API_TOKEN: "test-gateway-api-token",
    AUTOMATION: namespace,
  };
  const notifications = new workerModule.Automation({
    id: { equals(name) { return name === "bot-notifications"; } },
    storage: new MemoryStorage(),
  }, env);
  await assert.rejects(() => notifications.rpcStatus(), /only serve notification RPCs/);
  const send = (url, init) => worker.fetch(new Request(url, init), env, {});
  assert.equal((await send(endpoint, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await send(endpoint, { method: "GET" })).status, 405);
  assert.equal((await send(endpoint, { method: "POST", body: "0".repeat(128 * 1024 + 1) })).status, 413);
  assert.equal((await send(settings, { method: "POST" })).status, 401);

  const token = await fixture.browserJwt();
  const csrf = await deriveCsrfToken(token, env.ACCESS_AUD, "user-sub-123");
  const auth = { "cf-access-jwt-assertion": token, origin };
  assert.equal((await send(settings, { method: "POST", headers: auth })).status, 403);
  const headers = { ...auth, "x-csrf-token": csrf };
  const created = await send(settings, { method: "POST", headers });
  assert.equal(created.status, 201);
  const { code, expiresAt } = await created.json();
  assert.deepEqual(await (await send(settings, { headers: auth })).json(), {
    enabled: true, bindings: [], codeExpiresAt: expiresAt,
  });

  const body = JSON.stringify({
    version: 1, deliveryId: "qq:message-1", timestamp: new Date().toISOString(),
    bot: { id: "qq-bot", platform: "qq" },
    event: {
      type: "message.created", scene: "c2c", sender: { id: "user-openid" },
      conversation: { id: "chat-openid" }, command: { name: "bind", args: [code] },
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
  const signed = {
    "x-gateway-action": "event", "x-gateway-timestamp": timestamp,
    "x-gateway-signature": `v1=${signature}`, "x-gateway-delivery-id": "qq:message-1",
  };
  assert.equal((await send(endpoint + "/other", { method: "POST", headers: signed, body })).status, 401);
  assert.equal((await send(endpoint, { method: "POST", headers: signed, body })).status, 200);

  const { bindings, codeExpiresAt } = await (await send(settings, { headers: auth })).json();
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].target, "openid");
  assert.equal(codeExpiresAt, null);
  const nextCode = await send(settings, { method: "POST", headers });
  assert.equal(nextCode.status, 201);
  const issued = await nextCode.json();
  assert.deepEqual(issued.bindings, bindings);

  const unbound = await send(`${settings}/${bindings[0].id}`, { method: "DELETE", headers });
  assert.equal(unbound.status, 200);
  assert.deepEqual(await unbound.json(), { ok: true, enabled: true, bindings: [], codeExpiresAt: issued.expiresAt });
});

test("POST /api/bot/send requires Access + CSRF and delegates to bot-notifications DO", async () => {
  const fixture = await createJwtFixture();
  const origin = fixture.env.CONTROL_PUBLIC_URL;
  const sendUrl = origin + "/api/bot/send";
  const calls = [];
  const namespace = {
    idFromName: (name) => name,
    getByName(name) {
      if (name === "primary") return { async rpcLatestResultDate() { return "2026-12-29"; } };
      assert.equal(name, "bot-notifications");
      return { async botSendNow(date) { calls.push(date); return { state: "sent", sent: 2, snapshot: { boundCount: 2 } }; } };
    },
  };
  const env = {
    ...fixture.env,
    BOT_GATEWAY_URL: "https://bot.example.test",
    BOT_GATEWAY_SIGNING_SECRET: "secret",
    BOT_GATEWAY_API_TOKEN: "token",
    AUTOMATION: namespace,
  };
  const send = (url, init) => worker.fetch(new Request(url, init), env, {});
  assert.equal((await send(sendUrl, { method: "POST", body: "{}" })).status, 401);

  const token = await fixture.browserJwt();
  const csrf = await deriveCsrfToken(token, env.ACCESS_AUD, "user-sub-123");
  const auth = { "cf-access-jwt-assertion": token, origin };
  assert.equal((await send(sendUrl, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" })).status, 403);

  const headers = { ...auth, "x-csrf-token": csrf, "content-type": "application/json" };
  assert.equal((await send(sendUrl, { method: "GET", headers: auth })).status, 404);
  assert.equal((await send(sendUrl, { method: "POST", headers, body: "{bad json" })).status, 400);
  assert.equal((await send(sendUrl, { method: "POST", headers, body: JSON.stringify({ date: "12/31" }) })).status, 400);

  const ok = await send(sendUrl, { method: "POST", headers, body: JSON.stringify({ date: "2026-12-31" }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { state: "sent", sent: 2, date: "2026-12-31", snapshot: { boundCount: 2 } });
  assert.deepEqual(calls, ["2026-12-31"]);

  // Omitted date resolves via primary.rpcLatestResultDate (latest result date), not current UTC date.
  const defaulted = await send(sendUrl, { method: "POST", headers, body: "{}" });
  assert.equal(defaulted.status, 200);
  assert.equal((await defaulted.json()).date, "2026-12-29");
  assert.deepEqual(calls, ["2026-12-31", "2026-12-29"]);

  // Also returns 404 when no result exists at all.
  namespace.getByName = (name) => name === "primary"
    ? { async rpcLatestResultDate() { return null; } }
    : { async botSendNow() { throw new Error("should not be called"); } };
  assert.equal((await send(sendUrl, { method: "POST", headers, body: "{}" })).status, 404);
});

test("fetch() verifies Access JWTs for /api/*, enforces Origin+CSRF on writes, and strips client-spoofed internal headers", async () => {
  const f = await createJwtFixture();
  const received = [];
  let rateLimiterTouched = false;
  const env = {
    ...f.env,
    LOGIN_RATE_LIMITER: { async limit() { rateLimiterTouched = true; return { success: false }; } },
    AUTOMATION: {
      getByName() {
        return {
          async fetch(request) {
            received.push({
              url: request.url,
              method: request.method,
              kind: request.headers.get(INTERNAL_HEADERS.kind),
              csrf: request.headers.get(INTERNAL_HEADERS.csrf),
              assertionHeader: request.headers.get("cf-access-jwt-assertion"),
              body: request.method === "GET" || request.method === "HEAD" ? null : await request.text(),
            });
            return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
          },
        };
      },
    },
  };

  // Unauthenticated requests never reach the DO, even when spoofing internal headers.
  const unauth = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/overview`, {
    headers: { "x-rngdle-access-kind": "browser", "x-rngdle-csrf-token": "forged" },
  }), env, {});
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("cache-control"), "no-store");
  assert.equal(received.length, 0);

  const browserToken = await f.browserJwt();
  const csrf = await deriveCsrfToken(browserToken, f.env.ACCESS_AUD, "user-sub-123");

  // Browser JWT via cookie on GET works and strips assertion/cookie-spoofed internal headers.
  const getOk = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/overview`, {
    headers: { cookie: `CF_Authorization=${browserToken}`, "x-rngdle-access-kind": "admin" },
  }), env, {});
  assert.equal(getOk.status, 200);
  assert.equal(received.at(-1).kind, "browser");
  assert.equal(received.at(-1).assertionHeader, null);
  assert.equal(csrf.length > 20, true);

  // Browser POST without Origin or without CSRF -> 403, never reaches DO.
  const before = received.length;
  const missingOrigin = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/email/send`, {
    method: "POST", headers: { "cf-access-jwt-assertion": browserToken, "x-csrf-token": csrf }, body: "{}",
  }), env, {});
  assert.equal(missingOrigin.status, 403);

  const missingCsrf = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/email/send`, {
    method: "POST", headers: { "cf-access-jwt-assertion": browserToken, origin: f.env.CONTROL_PUBLIC_URL }, body: "{}",
  }), env, {});
  assert.equal(missingCsrf.status, 403);

  const crossOrigin = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/email/send`, {
    method: "POST", headers: { "cf-access-jwt-assertion": browserToken, origin: "https://evil.example", "x-csrf-token": csrf }, body: "{}",
  }), env, {});
  assert.equal(crossOrigin.status, 403);
  assert.equal(received.length, before);

  const writeOk = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/email/send`, {
    method: "POST",
    headers: { "cf-access-jwt-assertion": browserToken, origin: f.env.CONTROL_PUBLIC_URL, "x-csrf-token": csrf, "sec-fetch-site": "same-origin" },
    body: '{"type":"result"}',
  }), env, {});
  assert.equal(writeOk.status, 200);
  assert.equal(received.at(-1).kind, "browser");
  assert.equal(received.at(-1).body, '{"type":"result"}');

  // Oversized body rejected with 413 after auth, before reaching DO.
  const tooLarge = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/settings`, {
    method: "PATCH",
    headers: { "cf-access-jwt-assertion": browserToken, origin: f.env.CONTROL_PUBLIC_URL, "x-csrf-token": csrf },
    body: "x".repeat(32_769),
  }), env, {});
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get("x-content-type-options"), "nosniff");
  assert.equal(received.length, before + 1);

  // Legacy login endpoint and LOGIN_RATE_LIMITER are gone.
  assert.equal(rateLimiterTouched, false);
  const legacyLogin = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/api/auth/login`, {
    method: "POST", headers: { "cf-access-jwt-assertion": browserToken, origin: f.env.CONTROL_PUBLIC_URL, "x-csrf-token": csrf }, body: "{}",
  }), { ...env, AUTOMATION: { getByName() { return { fetch: async () => Response.json({ message: "Not found" }, { status: 404 }) }; } } }, {});
  assert.equal(legacyLogin.status, 404);
});

test("fetch() covers both bare /__admin and /__admin/* with Service Token JWT only", async () => {
  const f = await createJwtFixture();
  const seen = [];
  const env = {
    ...f.env,
    AUTOMATION: {
      getByName() {
        return {
          async fetch(request) {
            seen.push({ url: new URL(request.url).pathname, kind: request.headers.get(INTERNAL_HEADERS.kind) });
            return new Response("{}", { headers: { "content-type": "application/json" } });
          },
        };
      },
    },
  };

  for (const path of ["/__admin", "/__admin/status", "/__admin/pause"]) {
    const noJwt = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}${path}`, { method: "POST" }), env, {});
    assert.equal(noJwt.status, 401, `missing jwt ${path}`);
  }
  const browserToken = await f.browserJwt();
  const userOnAdmin = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}/__admin/status`, {
    headers: { cookie: `CF_Authorization=${browserToken}` },
  }), env, {});
  assert.equal(userOnAdmin.status, 401, "browser user cookie cannot authenticate to admin endpoints");

  const adminToken = await f.adminJwt();
  for (const path of ["/__admin", "/__admin/status"]) {
    const res = await worker.fetch(new Request(`${f.env.CONTROL_PUBLIC_URL}${path}`, {
      headers: { "cf-access-jwt-assertion": adminToken },
    }), env, {});
    assert.equal(res.status, 200, path);
  }
  assert.deepEqual(seen.map((s) => [s.url, s.kind]), [["/__admin", "admin"], ["/__admin/status", "admin"]]);
});

test("P2 regression: remote JWKS fetch failures return 503 fail-closed through Worker entry (browser + admin), never 401", async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const vm = await import("node:vm");
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: "worker-remote-jwks-key", alg: "RS256", use: "sig" };
  const now = Math.floor(Date.now() / 1000);
  const makeToken = (aud, extra = {}) => new SignJWT({ type: "app", ...extra })
    .setProtectedHeader({ alg: "RS256", kid: "worker-remote-jwks-key" })
    .setIssuer("https://insouciant21.cloudflareaccess.com")
    .setAudience(aud)
    .setSubject(extra.common_name ? "" : "user-123")
    .setIssuedAt(now - 10)
    .setExpirationTime(now + 3600)
    .sign(privateKey);
  const browserToken = await makeToken("prod-aud-test");
  const adminToken = await makeToken("prod-admin-aud-test", { common_name: "cid.access" });

  let doCalls = 0;
  const env = {
    ACCESS_AUD: "prod-aud-test",
    ACCESS_ADMIN_AUD: "prod-admin-aud-test",
    CONTROL_PUBLIC_URL: "https://rngdle.moeblue.top",
    AUTOMATION: { getByName() { return { fetch: async () => { doCalls++; return new Response("{}"); } }; } },
  };

  const originalFetch = globalThis.fetch;
  const scenarios = {
    "cross-realm TypeError": async () => { throw vm.runInNewContext('new TypeError("fetch failed")'); },
    "network cause ECONNRESET": async () => { const e = new Error("socket hang up"); e.cause = { code: "ECONNRESET" }; throw e; },
    "JWKS HTTP 500": async () => new Response("Internal Server Error", { status: 500 }),
    "JWKS HTTP 503": async () => new Response("Service Unavailable", { status: 503 }),
    "JWKS bad JSON": async () => new Response("{broken", { status: 200, headers: { "content-type": "application/json" } }),
  };
  try {
    for (const [label, impl] of Object.entries(scenarios)) {
      globalThis.fetch = async (url, init) => {
        if (String(url).includes("cloudflareaccess.com/cdn-cgi/access/certs")) return impl(url, init);
        return originalFetch(url, init);
      };
      for (const [path, token, method] of [
        ["/api/overview", browserToken, "GET"],
        ["/__admin/status", adminToken, "GET"],
      ]) {
        // Unique kid suffix per scenario forces cache miss & refresh even if cache were warm.
        const freshToken = await new SignJWT({ type: "app", ...(token === adminToken ? { common_name: "cid.access" } : {}) })
          .setProtectedHeader({ alg: "RS256", kid: `kid-${label.replace(/\W+/g, "-")}` })
          .setIssuer("https://insouciant21.cloudflareaccess.com")
          .setAudience(token === adminToken ? "prod-admin-aud-test" : "prod-aud-test")
          .setSubject(token === adminToken ? "" : "user-123")
          .setIssuedAt(now - 10)
          .setExpirationTime(now + 3600)
          .sign(privateKey);
        void token;
        const res = await worker.fetch(new Request(`https://rngdle.moeblue.top${path}`, {
          method,
          headers: { "cf-access-jwt-assertion": freshToken },
        }), env, {});
        const body = await res.json();
        assert.equal(res.status, 503, `${label} on ${path} must return 503, got ${res.status}: ${JSON.stringify(body)}`);
        assert.equal(body.code, "jwks_unavailable", `${label} on ${path} code`);
        assert.equal(res.headers.get("cache-control"), "no-store");
      }
      void browserToken;
    }
    assert.equal(doCalls, 0, "fail-closed requests must never reach the Durable Object");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DailyWorkflow is exported and runs runDailyWorkflowLoop against the primary DO stub", async () => {
  assert.equal(typeof workerModule.DailyWorkflow, "function");
  const instance = new workerModule.DailyWorkflow({}, {
    AUTOMATION: {
      getByName(name) {
        assert.equal(name, "primary");
        return {
          async readWorkflowState(date) {
            assert.equal(date, "2026-10-18");
            return { action: "finish", stage: "rngdle", timeoutMs: 1000, stepTimeout: 60000 };
          },
        };
      },
    },
  });
  const names = [];
  const result = await instance.run(
    { instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } },
    { async do(name, _cfg, fn) { names.push(name); return fn(); } },
  );
  assert.deepEqual(names, ["plan-0"]);
  assert.deepEqual(result, { ok: true, date: "2026-10-18", iterations: 1 });
});

test("Automation DO alarm() only runs tickReturnLikes (never workflow stages) and binds workflow callbacks", async () => {
  const { Automation } = workerModule;
  const storage = new MemoryStorage();
  const ctx = { storage, id: { toString: () => "do-id" } };
  const wakeCalls = [];
  const batchCalls = [];
  const env = {
    CONTROL_PUBLIC_URL: "https://control.example.com",
    MAIL_TO: "to@example.com",
    MAIL_FROM: "from@example.com",
    RNGDLE_EMAIL: "roll@example.com",
    DAILY_WORKFLOW: {
      async createBatch(opts) { batchCalls.push(opts); return { created: opts.instances, errors: [] }; },
      get(id) {
        return {
          async status() { return { status: "running" }; },
          async sendEvent(ev) { wakeCalls.push({ id, ev }); },
        };
      },
    },
  };
  const doInstance = new Automation(ctx, env);
  const service = doInstance.service;
  assert.ok(service);

  let likesRan = 0;
  service.tickReturnLikes = async () => { likesRan++; return { skipped: true, onlyLikes: true }; };
  service.executeDueWorkflow = async () => { throw new Error("DO alarm must never execute daily workflow stages"); };
  assert.deepEqual(await doInstance.alarm(), { skipped: true, onlyLikes: true });
  assert.equal(likesRan, 1);
  assert.equal(typeof doInstance.workflowWatchdogSnapshot, "function");
  assert.equal(typeof doInstance.ensureLikesAlarm, "function");
  assert.equal(typeof doInstance.runWorkflowStageStep, "function");
  assert.equal(typeof doInstance.readWorkflowState, "function");
  assert.equal(typeof doInstance.tickReturnLikes, "function");

  // Resume should trigger best-effort ensure + wake through the DAILY_WORKFLOW binding.
  await service.handlePauseResume("resume");
  assert.ok(batchCalls.some((c) => c.instances?.[0]?.id?.startsWith("daily-")));
});

test("scheduled() dispatches 0 1 * * * to workflow creation and 5 * * * * to watchdog via ctx.waitUntil", async () => {
  const batchCalls = [];
  const watchdogCalls = [];
  const env = {
    DAILY_WORKFLOW: {
      async createBatch(opts) { batchCalls.push(opts); return { created: opts.instances, errors: [] }; },
      get() { throw new Error("instance.not_found"); },
    },
    AUTOMATION: {
      getByName(name) {
        assert.equal(name, "primary");
        return {
          async workflowWatchdogSnapshot(date) { watchdogCalls.push(date); return { ensureWorkflow: false, paused: false }; },
          async pitrGuardActive() { return env._guardActive ?? false; },
          async ensureLikesAlarm() { watchdogCalls.push("alarm"); },
        };
      },
    },
  };
  const runScheduled = async (cron) => {
    const pending = [];
    worker.scheduled({ cron }, env, { waitUntil(p) { pending.push(p); } });
    assert.equal(pending.length, 1);
    await Promise.all(pending);
  };

  const batchBefore = batchCalls.length;
  await runScheduled("0 1 * * *");
  assert.equal(batchCalls.length, batchBefore + 1);
  assert.equal(watchdogCalls.length, 0);

  await runScheduled("5 * * * *");
  assert.equal(watchdogCalls.length, 2);
  assert.equal(batchCalls.length, batchBefore + 1, "watchdog must not create workflow when ensureWorkflow is false");
});

test("scheduled() never creates daily workflow instances when PITR guard is active (or guard check fails)", async () => {
  const batchCalls = [];
  const runWith = async (cron, guardImpl) => {
    const env = {
      DAILY_WORKFLOW: { async createBatch(o) { batchCalls.push(o); return { created: o.instances, errors: [] }; } },
      AUTOMATION: { getByName: () => ({
        pitrGuardActive: guardImpl,
        workflowWatchdogSnapshot: async () => ({ ensureWorkflow: false }),
        ensureLikesAlarm: async () => {},
      }) },
    };
    const pending = [];
    worker.scheduled({ cron }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  };
  await runWith("0 1 * * *", async () => true);
  await runWith("0 1 * * *", async () => { throw new Error("guard unavailable"); });
  assert.equal(batchCalls.length, 0, "no workflow instances may be created while PITR guard is active or unknown");
});

test("watchdog wakes independent notification alarms and email retries keep the earliest wake", async (t) => {
  const now = Date.parse("2026-12-30T02:05:00Z");
  const date = "2026-12-30";
  t.mock.timers.enable({ apis: ["Date"], now });
  const objects = new Map();
  const env = {
    MAIL_FROM: "sender@example.invalid", MAIL_TO: "recipient@example.invalid", EMAIL: {},
    BOT_GATEWAY_URL: "https://bot.example.test",
    BOT_GATEWAY_SIGNING_SECRET: "test-signing-secret", BOT_GATEWAY_API_TOKEN: "test-api-token",
    AUTOMATION: { idFromName: (name) => name, getByName: (name) => objects.get(name) },
  };
  for (const name of ["email-notifications", "bot-notifications"]) {
    objects.set(name, new workerModule.Automation({ id: { equals: (other) => other === name }, storage: new MemoryStorage() }, env));
  }
  let calls = 0;
  const email = objects.get("email-notifications");
  objects.set("primary", {
    async rpcEmailNotifications(day) {
      assert.equal(day, date);
      calls++;
      if (calls === 2) {
        await email.wakeNotifications(date);
        t.mock.timers.setTime(now + 2000);
      }
      return now + 60_000;
    },
  });

  const pending = [];
  await worker.scheduled({ cron: "5 * * * *" }, env, { waitUntil: (promise) => pending.push(promise) });
  await Promise.all(pending);
  assert.equal(calls, 0);
  assert.equal(await email.ctx.storage.getAlarm(), now + 1000);
  assert.equal(await objects.get("bot-notifications").ctx.storage.getAlarm(), now + 1000);
  await assert.rejects(() => email.rpcStatus(), /only serve notification RPCs/);

  await email.ctx.storage.deleteAlarm(); // An alarm consumes its current scheduled timestamp.
  await email.alarm();
  assert.equal(calls, 1);
  assert.equal(await email.ctx.storage.getAlarm(), now + 60_000);
  await email.ctx.storage.deleteAlarm();
  await email.alarm();
  assert.equal(calls, 2);
  assert.equal(await email.ctx.storage.getAlarm(), now + 1000);
});
