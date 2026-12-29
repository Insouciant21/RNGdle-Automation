import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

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
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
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

const worker = (await import("../src/worker.js")).default;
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
