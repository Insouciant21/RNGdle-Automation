import assert from "node:assert/strict";
import test from "node:test";
import { errorSummary, withLogSink, log } from "../src/logger.js";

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
