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

test("fetch() enforces login rate limit (429) and request body cap (413) before reaching the DO", async () => {
  let doFetches = 0;
  const env = {
    LOGIN_RATE_LIMITER: { async limit() { return { success: false }; } },
    AUTOMATION: {
      getByName() {
        return { async fetch() { doFetches += 1; return new Response("{}"); } };
      },
    },
  };
  const rateLimited = await worker.fetch(
    new Request("https://control.example.com/api/auth/login", {
      method: "POST",
      body: "{}",
      headers: { "cf-connecting-ip": "203.0.113.10" },
    }),
    env,
    {},
  );
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get("cache-control"), "no-store");
  assert.equal(rateLimited.headers.get("x-content-type-options"), "nosniff");

  const tooLarge = await worker.fetch(
    new Request("https://control.example.com/api/settings", {
      method: "PATCH",
      body: "x".repeat(32_769),
    }),
    { ...env, LOGIN_RATE_LIMITER: { async limit() { return { success: true }; } } },
    {},
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get("cache-control"), "no-store");
  assert.equal(tooLarge.headers.get("x-content-type-options"), "nosniff");
  assert.equal(doFetches, 0);
});
