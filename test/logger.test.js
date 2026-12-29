import assert from "node:assert/strict";
import test from "node:test";
import { alertErrorSummary, errorSummary, withLogSink, log } from "../src/logger.js";

test("errorSummary excludes multiline request details", () => {
  const error = new Error("request failed\nCall log:\n  - cookie: secret-session-token");
  const summary = errorSummary(error);

  assert.equal(summary, "request failed");
  assert.doesNotMatch(summary, /cookie|secret-session-token/);
});

test("Durable Object log entries recursively redact sensitive fields", () => {
  const entries = [];
  withLogSink((entry) => entries.push(entry), () => log("info", "configuration test", {
    smtpPassword: "top-secret",
    changed: ["scheduleTime"],
    request: { headers: { authorization: "Bearer top-secret" } },
  }));
  const [entry] = entries;

  assert.equal(entry.level, "info");
  assert.equal(entry.message, "configuration test");
  assert.equal(entry.fields.smtpPassword, "[redacted]");
  assert.deepEqual(entry.fields.changed, ["scheduleTime"]);
  assert.equal(entry.fields.request.headers.authorization, "[redacted]");
});

test("LLM credentials are redacted from nested structured logs", () => {
  const entries = [];
  withLogSink((entry) => entries.push(entry), () => log("info", "LLM config", { llm: { apiKey: "private", model: "deepseek-flash" }, LLM_API_KEY: "private" }));
  const [entry] = entries;
  assert.doesNotMatch(JSON.stringify(entry), /private/);
  assert.equal(entry.fields.llm.model, "deepseek-flash");
});

test("concurrent operations keep their Durable Object log sinks separate", async () => {
  const first = [];
  const second = [];
  await Promise.all([
    withLogSink((entry) => first.push(entry), async () => { await Promise.resolve(); log("info", "first operation"); }),
    withLogSink((entry) => second.push(entry), async () => { await Promise.resolve(); log("info", "second operation"); }),
  ]);
  assert.deepEqual(first.map((entry) => entry.message), ["first operation"]);
  assert.deepEqual(second.map((entry) => entry.message), ["second operation"]);
});

test("log emits redacted structured objects to Workers Observability matching the sink entry", () => {
  const original = console.log;
  const calls = [];
  console.log = (...args) => calls.push(args);
  let sinkEntry;
  try {
    withLogSink((entry) => { sinkEntry = entry; }, () => {
      log("info", "json format check", { stage: "poem", attempt: 2, apiKey: "secret-val" });
    });
  } finally {
    console.log = original;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1);
  const parsed = calls[0][0];
  assert.deepEqual(parsed, sinkEntry);
  assert.equal(typeof parsed.timestamp, "string");
  assert.equal(parsed.level, "info");
  assert.equal(parsed.message, "json format check");
  assert.deepEqual(parsed.fields, { stage: "poem", attempt: 2, apiKey: "[redacted]" });
  assert.equal(parsed.stack, undefined);
});

test("log routes levels to the matching console method and protects top-level metadata", () => {
  const originals = { log: console.log, warn: console.warn, error: console.error };
  const seen = { log: [], warn: [], error: [] };
  console.log = (value) => seen.log.push(value);
  console.warn = (value) => seen.warn.push(value);
  console.error = (value) => seen.error.push(value);
  try {
    log("info", "info message", { level: "spoof", message: "spoof", timestamp: "1970-01-01T00:00:00.000Z" });
    log("warn", "warn message", { cookie: "abc" });
    log("error", "error message", { token: "xyz" });
  } finally {
    Object.assign(console, originals);
  }

  assert.equal(seen.log.length, 1);
  assert.equal(seen.log[0].level, "info");
  assert.equal(seen.log[0].message, "info message");
  assert.notEqual(seen.log[0].timestamp, "1970-01-01T00:00:00.000Z");
  assert.deepEqual(seen.log[0].fields, { level: "spoof", message: "spoof", timestamp: "1970-01-01T00:00:00.000Z" });

  assert.equal(seen.warn.length, 1);
  assert.equal(seen.warn[0].level, "warn");
  assert.deepEqual(seen.warn[0].fields, { cookie: "[redacted]" });

  assert.equal(seen.error.length, 1);
  assert.equal(seen.error[0].level, "error");
  assert.deepEqual(seen.error[0].fields, { token: "[redacted]" });
  assert.equal(seen.error[0] instanceof Error, false);
  assert.equal(seen.error[0].stack, undefined);
});

test("alertErrorSummary strips tokens, URLs, cookies, and free-text bodies from upstream errors", () => {
  const leaky = new Error("HTTP 401 unauthorized token=secret-token-value https://www.rngdle.com/auth?magic=abc123 cookie=cf_clearance%3Dxyz\nbody: private user data");
  const summary = alertErrorSummary(leaky);
  assert.equal(summary, "Error: unclassified error");
  assert.doesNotMatch(summary, /secret-token|magic=|cookie|private|https?:/);

  const structuredHttp = Object.assign(new Error("upstream failed https://evil.example/?token=abc"), { status: 401 });
  assert.equal(alertErrorSummary(structuredHttp), "Upstream error (HTTP 401)");

  const leakyCode = Object.assign(new Error("E_RECIPIENT_SUPPRESSED: user player@example.com with key SENTINEL-SECRET-VALUE-1234"), { code: "E_RECIPIENT_SUPPRESSED" });
  assert.equal(alertErrorSummary(leakyCode), "Upstream error (E_RECIPIENT_SUPPRESSED)");

  const arbitrary = new Error("ECONNRESET socket closed by https://internal-host.example/callback?session=tok123");
  assert.equal(alertErrorSummary(arbitrary), "Error: unclassified error");

  const customNamed = Object.assign(new Error("Bearer abcdefghijklmnop leaked"), { name: "InferenceUpstreamError" });
  assert.equal(alertErrorSummary(customNamed), "InferenceUpstreamError: unclassified error");
});

test("alertErrorSummary preserves known application-owned error messages and statuses", () => {
  assert.equal(alertErrorSummary(new Error("LLM request failed (HTTP 503); check model ID and Workers AI availability")),
    "LLM request failed (HTTP 503); check model ID and Workers AI availability");
  assert.equal(alertErrorSummary(new Error("RNGdle /api/home returned HTTP 502")), "RNGdle /api/home returned HTTP 502");
  assert.equal(alertErrorSummary(new Error("Poem must contain between 1 and 10 tiles (including punctuation)")),
    "Poem must contain between 1 and 10 tiles (including punctuation)");
  assert.equal(alertErrorSummary("plain string with secret"), "Unclassified error");
});

test("alertErrorSummary never forwards model-controlled poem review problems or nested failure text", () => {
  const reviewLeak = new Error(
    `Poem quality review rejected the candidate (understandable): Authorization: Bearer ${'sentinel'}-${'secret'}-${'token'} https://evil.example/?cookie=abc`,
  );
  assert.equal(alertErrorSummary(reviewLeak), "Poem quality review rejected the candidate (understandable)");
  // Sentinel without colons (prefix-only attack suffix) must not pass prefix allowlist:
  const bareSuffix = new Error(`Poem quality review rejected the candidate (): ${"sentinel"}-${"secret"}-${"token"}`);
  assert.equal(alertErrorSummary(bareSuffix), "Poem quality review rejected the candidate");
  const bareSuffixUnclosed = new Error("Poem quality review rejected the candidate (): sentinel");
  assert.doesNotMatch(alertErrorSummary(bareSuffixUnclosed), /sentinel/);

  const wrappedNested = new Error(`LLM poem validation failed after 3 attempts: Poem quality review rejected the candidate (naturalEnglish): Bearer ${"abcdefghijkl"}${"mnop12345"}`);
  assert.equal(alertErrorSummary(wrappedNested), "LLM poem validation failed after 3 attempts");
  // Arbitrary text after known prefix without ":" is also rejected.
  assert.equal(
    alertErrorSummary(new Error("Poem quality review rejected the candidate (naturalEnglish) extra-leak-text")),
    "Poem quality review rejected the candidate",
  );
  assert.equal(
    alertErrorSummary(new Error("LLM poem validation failed after 3 attempts extra-leak-text")),
    "LLM poem validation failed",
  );
});

test("alertErrorSummary blocks E_-in-cookie smuggling via long first lines, CR/LF, and suffixes", () => {
  const fakeCode = ["E_", "12345678", "ABCD"].join("");
  const smuggle = `Cookie: session=${fakeCode}`;
  const cases = [
    new Error(`Poem quality review rejected the candidate (understandable): ${"x".repeat(450)} ${smuggle}`),
    new Error(`Poem quality review rejected the candidate (understandable): ${smuggle}\rMore text`),
    new Error(`LLM poem validation failed after 3 attempts: ${smuggle}\n\r${"y".repeat(600)}`),
    new Error(`LLM poem validation failed after 99999 attempts: ${smuggle}`),
    new Error(`LLM poem validation failed after abc attempts ${fakeCode}`),
    new Error(`${fakeCode}`),
    new Error(`Poem submission superseded (lease-lost)\n${smuggle}`),
    Object.assign(new Error(`upstream failed with ${fakeCode} embedded`), { code: `PASSWORD_LEAK_${fakeCode}` }),
  ];
  for (const err of cases) {
    const out = alertErrorSummary(err);
    assert.doesNotMatch(out, /E_12345678|PASSWORD_LEAK|lease-lost/, `leaked from: ${out}`);
    assert.ok(out.length < 200);
  }
  assert.equal(alertErrorSummary(cases[0]), "Poem quality review rejected the candidate (understandable)");
  assert.equal(alertErrorSummary(cases[2]), "LLM poem validation failed after 3 attempts");
});
