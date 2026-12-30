import assert from "node:assert/strict";
import test from "node:test";
import { configToEnv, splitWorkerBindings, workerConfig } from "../src/cloud/config.js";
import { sendRollEmail } from "../src/mail.js";
import { MemoryStorage } from "./helpers/cloud-fixture.js";

const required = {
  CONTROL_PUBLIC_URL: "https://control.example.com",
  RNGDLE_EMAIL: "player@example.com",
  MAIL_FROM: "rngdle-automation@notify.moeblue.top",
  MAIL_TO: "receiver@example.com",
};

test("minimal Worker bindings use defaults and Durable Object storage", async () => {
  const storage = new MemoryStorage();
  const config = await workerConfig(required, storage);
  assert.equal(config.timezone, "UTC");
  assert.equal(config.rngdle.baseUrl, "https://www.rngdle.com");
  for (const name of ["TZ", "SCHEDULE_TIME", "RNGDLE_BASE_URL", "HTTP_TIMEOUT_MS", "LLM_TIMEOUT_MS", "MAIL_FROM_NAME", "MAIL_SUBJECT_PREFIX"]) {
    assert.equal(name in configToEnv(config), false);
  }
  assert.deepEqual(config.schedule, { time: "01:00", retryMinutes: 10, emailRetryMinutes: 1 });
  assert.deepEqual(config.control, { publicUrl: required.CONTROL_PUBLIC_URL });
  assert.deepEqual(config.storage, { adapter: storage });
  assert.equal(config.http.timeoutMs, 45_000);
  assert.equal(config.llm.timeoutMs, 120_000);
  assert.equal(config.llm.maxTokens, 16_384);
  assert.equal(config.llm.thinking, "max");
  assert.equal(config.llm.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.equal(config.llm.gatewayId, null);
  assert.equal("AI_GATEWAY_ID" in configToEnv(config), false);
  const gatewayConfig = await workerConfig({ ...required, AI_GATEWAY_ID: " rngdle-automation " }, storage);
  assert.equal(gatewayConfig.llm.gatewayId, "rngdle-automation");
  assert.equal(configToEnv(gatewayConfig).AI_GATEWAY_ID, "rngdle-automation");
  assert.equal(splitWorkerBindings({ AI_GATEWAY_ID: "rngdle-automation" }).vars.AI_GATEWAY_ID, "rngdle-automation");
  assert.equal(config.mail.from, required.MAIL_FROM);
  assert.deepEqual(config.mail.to, [required.MAIL_TO]);
  assert.equal(configToEnv(config).MAIL_FROM, required.MAIL_FROM);
  assert.equal(configToEnv(config).MAIL_TO, required.MAIL_TO);
  assert.deepEqual(config.likes, { enabled: true, pollMinutes: 60, maxPerDay: 10, lookbackDays: 7 });
  assert.equal(config.poem.enabled, true);
  assert.equal(config.poem.retryMinutes, 10);
});

test("built-in defaults cover DO-managed runtime settings when omitted from Worker vars", async () => {
  const varsOnly = {
    CONTROL_PUBLIC_URL: "https://rngdle.moeblue.top",
    RNGDLE_EMAIL: "player@example.com",
    MAIL_FROM: "rngdle-automation@notify.moeblue.top",
    MAIL_TO: "receiver@example.com",
  };
  assert.throws(() => workerConfig({ ...varsOnly, CONTROL_PUBLIC_URL: "" }), /CONTROL_PUBLIC_URL is required/);
  assert.equal((await workerConfig({ ...varsOnly, CONTROL_PUBLIC_URL: "https://staging.example.com/" })).control.publicUrl, "https://staging.example.com");
  const config = await workerConfig(varsOnly, new MemoryStorage());
  assert.equal(config.control.publicUrl, "https://rngdle.moeblue.top");
    assert.equal(config.schedule.retryMinutes, 10);
  assert.equal(config.schedule.emailRetryMinutes, 1);
  assert.equal(config.poem.enabled, true);
  assert.equal(config.poem.retryMinutes, 10);
  assert.equal(config.likes.enabled, true);
  assert.equal(config.likes.pollMinutes, 60);
  assert.equal(config.likes.maxPerDay, 10);
  assert.equal(config.likes.lookbackDays, 7);
  assert.equal(config.llm.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.equal(config.llm.maxTokens, 16384);
  assert.equal(config.llm.maxAttempts, 3);
  assert.equal(config.llm.thinking, "max");
});

test("mail sender overrides and multiple recipients are normalized", async () => {
  const config = await workerConfig({ ...required, MAIL_FROM: "other@example.com", MAIL_TO: "a@example.com, b@example.com", CONTROL_PUBLIC_URL: "https://control.example.com/" });
  assert.equal(config.mail.from, "other@example.com");
  assert.deepEqual(config.mail.to, ["a@example.com", "b@example.com"]);
  assert.equal(config.control.publicUrl, required.CONTROL_PUBLIC_URL);
});

test("missing required Worker bindings fail before a workflow can run", async () => {
  for (const name of ["CONTROL_PUBLIC_URL", "RNGDLE_EMAIL"]) {
    assert.throws(() => workerConfig({ ...required, [name]: "" }), /required|non-empty/);
  }
  const { mail } = await workerConfig({ CONTROL_PUBLIC_URL: required.CONTROL_PUBLIC_URL, RNGDLE_EMAIL: required.RNGDLE_EMAIL });
  assert.equal(mail.from, null);
  assert.deepEqual(mail.to, []);
});

test("deployment variables validate types and URLs", async () => {
  for (const extra of [
    { RETURN_LIKES_POLL_MINUTES: "0" }, { POEM_ENABLED: "yes" },
    { CONTROL_PUBLIC_URL: "invalid" },
  ]) assert.throws(() => workerConfig({ ...required, ...extra }));
});

test("retired bindings no longer affect Worker configuration", async () => {
  const retired = {
    TZ: "invalid", SCHEDULE_TIME: "25:00",
    RNGDLE_BASE_URL: "https://other.example.com", HTTP_TIMEOUT_MS: "1", LLM_TIMEOUT_MS: "1",
    MAIL_FROM_NAME: "Custom sender", MAIL_SUBJECT_PREFIX: "[Custom]",
  };
  const config = await workerConfig({
    ...required, ...retired, BROWSER_TIMEOUT_MS: "90000", MAIL_RETRY_MINUTES: "10", llm_model: "old-model",
    POLL_SECONDS: "1", CONTROL_PORT: "9000", CONTROL_COOKIE_SECURE: "false",
    SMTP_HOST: "old.example.com", SMTP_USER: "old@example.com", SMTP_PASSWORD: "old-password",
  });
  assert.equal(config.rngdle.baseUrl, "https://www.rngdle.com");
  assert.equal(config.timezone, "UTC");
  assert.equal(config.schedule.time, "01:00");
  assert.deepEqual(config.mail, {
    fromName: "RNGdle Today",
    from: required.MAIL_FROM,
    subjectPrefix: "[RNGdle]",
    to: [required.MAIL_TO],
  });
  assert.deepEqual(splitWorkerBindings(retired), { vars: {}, secrets: {} });
  assert.equal(config.http.timeoutMs, 45_000);
  assert.equal(config.llm.timeoutMs, 120_000);
  assert.equal(config.schedule.emailRetryMinutes, 1);
  assert.equal(config.llm.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.equal(config.schedule.pollSeconds, undefined);
  assert.deepEqual(Object.keys(config.control).sort(), ["publicUrl"]);
  assert.equal(splitWorkerBindings({ SMTP_PASSWORD: "old-password" }).secrets.SMTP_PASSWORD, undefined);
});

test("Cloudflare EMAIL binding sends messages without appearing in serialized config", async () => {
  const sent = [];
  const EMAIL = {
    send: async (message) => {
      sent.push(message);
      return { messageId: "cloudflare-message-id" };
    },
  };
  const config = await workerConfig({ ...required, EMAIL }, new MemoryStorage());
  assert.equal(Object.keys(config.mail).includes("send"), false);
  assert.doesNotMatch(JSON.stringify(config), /cloudflare-message-id|function/);
  const result = await sendRollEmail(config, "2026-11-15", {
    number: 123456, earnedEp: 100, totalEp: 200, badges: [],
  });
  assert.equal(result.messageId, "cloudflare-message-id");
  assert.deepEqual(sent[0].from, { name: "RNGdle Today", email: required.MAIL_FROM });
  assert.deepEqual(sent[0].to, [required.MAIL_TO]);

  const unbound = await workerConfig(required, new MemoryStorage());
  await assert.rejects(
    sendRollEmail(unbound, "2026-11-15", { number: 1, earnedEp: 1, totalEp: 1, badges: [] }),
    /EMAIL send_email binding is required/,
  );
});

test("poetry uses Workers AI model bindings and attaches AI binding without serializing it", async () => {
  const fakeAI = { run: async () => ({}) };
  const config = await workerConfig({
    ...required, POEM_ENABLED: "true", LLM_MODEL: "@cf/openai/gpt-oss-120b", AI: fakeAI,
  });
  assert.equal(config.llm.model, "@cf/openai/gpt-oss-120b");
  assert.equal(config.llm.ai, fakeAI);
  assert.equal(Object.keys(config.llm).includes("ai"), false);
  assert.doesNotMatch(JSON.stringify(config), /"ai"/);

  // Legacy LLM_API_KEY / LLM_ENDPOINT values are ignored, never mapped into config.
  const withLegacy = await workerConfig({
    ...required, POEM_ENABLED: "true", LLM_API_KEY: "old-secret", LLM_ENDPOINT: "https://api.deepseek.com",
  });
  assert.equal("apiKey" in withLegacy.llm, false);
  assert.equal("endpoint" in withLegacy.llm, false);
  assert.equal(splitWorkerBindings({ LLM_API_KEY: "old-secret", LLM_ENDPOINT: "https://x" }).secrets.LLM_API_KEY, undefined);

  for (const extra of [
    { LLM_MODEL: "deepseek-flash" },
    { LLM_MAX_ATTEMPTS: "6" }, { LLM_THINKING: "maybe" }, { LLM_THINKING: "enabled" },
  ]) assert.throws(() => workerConfig({ ...required, ...extra }));
});
