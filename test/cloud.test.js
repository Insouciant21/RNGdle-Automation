import assert from "node:assert/strict";
import test from "node:test";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { advanceWorkflow } from "../src/cloud/workflow.js";
import { deliverResultEmail, sendDayAlert } from "../src/cloud/email-notifications.js";
import { createCloudStore } from "../src/cloud/store.js";
import { nextWake } from "../src/cloud/schedule.js";
import { AuthenticationRequiredError } from "../src/rngdle.js";
import { utcDate } from "../src/schedule.js";
import { createReturnLikeState } from "../src/rngdle-likes.js";

import { MemoryStorage, fixtureConfig, bundle } from "./helpers/cloud-fixture.js";
import { serviceAdminHeaders, serviceBrowserHeaders, TEST_CSRF } from "./helpers/access-fixture.js";

const roll = { number: 123456, earnedEp: 100, totalEp: 200, badges: [], poem: null };
const empty = () => ({ version: 1, days: {} });
const fixtureBindings = (config = fixtureConfig) => ({ ...configToEnv(config), CONTROL_PUBLIC_URL: "https://control.example.com" });
const adminHeaders = () => serviceAdminHeaders();
const browserHeaders = (extra = {}) => serviceBrowserHeaders({ method: "POST", ...extra });
const request = (path, body, headers = {}) => {
  const method = body === undefined ? "GET" : "POST";
  const isAdmin = path.startsWith("/__admin");
  const baseHeaders = isAdmin ? serviceAdminHeaders(headers) : { ...serviceBrowserHeaders({ method }), ...headers };
  if (baseHeaders.Cookie) { delete baseHeaders.Cookie; delete baseHeaders.cookie; }
  return new Request(`https://control.example.com${path}`, {
    method, headers: { "Content-Type": "application/json", ...baseHeaders }, body: body === undefined ? undefined : JSON.stringify(body),
  });
};
function setup() {
  const storage = new MemoryStorage();
  const config = structuredClone(fixtureConfig);
  config.storage = { adapter: createCloudStore(storage) };
  return { storage, config };
}

test("cloud workflow persists each stage and restores a poem draft after a failure", async () => {
  const { config, storage } = setup();
  const store = createCloudStore(storage);
  let state = empty();
  await store.put("state", state);
  const calls = [];
  const dependencies = {
    getRoll: async () => { calls.push("roll"); return { ...roll }; },
    composePoem: async (_config, _roll, { draft, onDraft }) => {
      calls.push("poem");
      if (!draft) { await onDraft({ text: "mountains rise" }); throw new Error("submission interrupted"); }
      return draft;
    },
    fetchAchievements: async () => { throw new Error("achievements disabled in unit test"); },
    sendRoll: async () => { calls.push("email"); return { messageId: "ok" }; },
  };
  await advanceWorkflow(config, state, "2026-10-18", dependencies);
  assert.deepEqual(calls, ["roll"]);
  state = await store.get("state");
  assert.equal(state.days["2026-10-18"].status, "poem_pending");
  await advanceWorkflow(config, state, "2026-10-18", dependencies);
  state = await store.get("state");
  assert.equal(state.days["2026-10-18"].poemDraft.text, "mountains rise");
  assert.ok(state.days["2026-10-18"].nextPoemRetryAt);
  await advanceWorkflow(config, state, "2026-10-18", dependencies);
  await advanceWorkflow(config, await store.get("state"), "2026-10-18", dependencies);
  await advanceWorkflow(config, await store.get("state"), "2026-10-18", dependencies);
  assert.deepEqual(calls, ["roll", "poem", "poem"]);
  assert.equal((await store.get("state")).days["2026-10-18"].status, "success");
});

test("cloud mail failures retry only delivery, preserving completed roll and poem", async () => {
  const { config, storage } = setup();
  const store = createCloudStore(storage);
  const state = { version: 1, days: { "2026-10-18": { result: { ...roll, poem: "saved" }, status: "email_pending" } } };
  await store.put("state", state);
  let now = new Date("2026-10-18T02:00:00Z");
  const rejected = await deliverResultEmail(config, store, "2026-10-18", {
    now: () => now, sendRoll: async () => { throw new Error("mail offline"); },
  });
  const pending = await store.getDay("2026-10-18");
  assert.equal(pending.status, "success");
  assert.equal(pending.result.poem, "saved");
  assert.ok(pending.nextEmailRetryAt);
  assert.equal("nextPoemRetryAt" in pending, false);
  assert.equal("nextRetryAt" in pending, false);
  now = new Date(rejected.retryAt);
  await deliverResultEmail(config, store, "2026-10-18", {
    now: () => now, sendRoll: async () => ({ messageId: "retry" }),
  });
  assert.equal((await store.getDay("2026-10-18")).emailAttempts, 2);
});

test("authentication failure pauses the stage and sends one notification", async () => {
  const { config } = setup();
  const state = empty();
  let notifications = 0;
  const deps = {
    now: () => new Date("2026-10-18T02:00:00Z"),
    getRoll: async () => { throw new AuthenticationRequiredError(); },
    sendAuthentication: async () => notifications++,
  };
  await advanceWorkflow(config, state, "2026-10-18", deps);
  await advanceWorkflow(config, state, "2026-10-18", deps);
  assert.equal(state.days["2026-10-18"].status, "auth_required");
  assert.equal(notifications, 0);
  await Promise.all([
    sendDayAlert(config, config.storage.adapter, "2026-10-18", deps),
    sendDayAlert(config, config.storage.adapter, "2026-10-18", deps),
  ]);
  assert.equal(notifications, 1);
  assert.equal("nextRngdleRetryAt" in state.days["2026-10-18"], false);
  assert.equal("nextRetryAt" in state.days["2026-10-18"], false);
});

test("alarms run at 01:00 UTC, recover unfinished work, and respect stage retry deadlines", () => {
  const { config } = setup();
  const state = empty();
  state.days["2026-10-17"] = { status: "success" };
  assert.equal(nextWake(config, state, new Date("2026-10-17T23:59:59.999Z")), Date.parse("2026-10-18T01:00:00Z"));
  assert.equal(nextWake(config, state, new Date("2026-10-18T00:30:00Z")), Date.parse("2026-10-18T01:00:00Z"));
  assert.equal(nextWake(config, state, new Date("2026-10-18T01:00:00Z")), Date.parse("2026-10-18T01:00:01Z"));
  assert.equal(nextWake(config, state, new Date("2026-10-18T01:01:00Z")), Date.parse("2026-10-18T01:01:01Z"));
  state.days["2026-10-18"] = { status: "success" };
  assert.equal(nextWake(config, state, new Date("2026-10-18T01:03:00Z")), Date.parse("2026-10-19T01:00:00Z"));
  state.days["2026-10-18"] = { status: "poem_pending", lastAttemptAt: "2026-10-18T01:02:00Z", nextPoemRetryAt: "2026-10-18T01:04:23Z" };
  assert.equal(nextWake(config, state, new Date("2026-10-18T01:03:00Z")), Date.parse("2026-10-18T01:04:23Z"));
});

test("return-like polling chooses an independent short alarm and resets after the enabled baseline", () => {
  const { config } = setup();
  config.likes = { enabled: true, pollMinutes: 10, maxPerDay: 10, lookbackDays: 7 };
  const now = new Date("2026-10-18T12:00:00Z");
  const completed = { version: 1, days: { "2026-10-18": { status: "success" } } };
  assert.equal(nextWake(config, completed, now, null), now.getTime() + 1000);
  assert.equal(nextWake(config, completed, now, { lastCheckedAt: "2026-10-18T11:55:00Z" }), Date.parse("2026-10-18T12:05:00Z"));
  config.likes.enabled = false;
  assert.equal(nextWake(config, completed, now, null), Date.parse("2026-10-19T01:00:00Z"));
});

test("a stage retry after midnight cannot delay the next UTC day", () => {
  const { config } = setup();
  const state = { version: 1, days: { "2026-10-18": {
    status: "failed", lastAttemptAt: "2026-10-18T23:50:00Z", nextRngdleRetryAt: "2026-10-19T00:20:00Z",
  } } };
  assert.equal(nextWake(config, state, new Date("2026-10-18T23:59:00Z")), Date.parse("2026-10-19T01:00:00Z"));
});

test("import requires admin context and empty storage, ignoring legacy password and session records", async () => {
  const { storage } = setup();
  const service = new AutomationService(storage, { ...fixtureBindings(), ADMIN_TOKEN: "admin-private", CONTROL_PUBLIC_URL: "https://control.example.com" });
  const data = await bundle();
  data.config = { ...data.config, timezone: "Asia/Shanghai", schedule: { ...data.config.schedule, time: "08:02" } };
  assert.equal((await service.fetch(new Request("https://control.example.com/__admin/import", { method: "POST", body: JSON.stringify(data) }))).status, 404);
  assert.equal((await service.fetch(new Request("https://control.example.com/__migration/import", { method: "POST", headers: { ...serviceAdminHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(data) }))).status, 401);
  const headers = serviceAdminHeaders();
  assert.equal((await service.fetch(request("/__admin/import", data, headers))).status, 200);
  assert.equal(await service.storage.get("auth"), undefined);
  assert.equal((await service.storage.get("meta")).paused, true);
  assert.equal((await service.fetch(request("/__admin/import", data, headers))).status, 409);
  assert.equal((await service.fetch(request("/api/auth/login", {}))).status, 404);
  assert.equal(await service.storage.get("auth"), undefined);
  const backup = await (await service.fetch(request("/__admin/export", undefined, headers))).json();
  assert.equal(backup.config.timezone, "UTC");
  assert.equal(backup.config.schedule.time, "01:00");
  assert.equal("auth" in backup, false);
  assert.doesNotMatch(JSON.stringify(backup), /control-test-password/);
});

test("Control browser APIs enforce CSRF and persist data across service recreation", async () => {
  const { storage } = setup();
  const env = fixtureBindings();
  let service = new AutomationService(storage, env);
  await service.fetch(request("/__admin/import", await bundle(), serviceAdminHeaders()));
  const authLink = (headers) => new Request("https://control.example.com/api/auth-link", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ link: "https://www.rngdle.com/api/auth/magic-link/verify?token=x" }) });
  assert.equal((await service.fetch(new Request("https://control.example.com/api/auth-link", { method: "POST", body: "{}" }))).status, 401);
  assert.equal((await service.fetch(authLink({ ...browserHeaders(), "x-csrf-token": "wrong-csrf" }))).status, 403);
  assert.equal((await service.fetch(authLink({ ...browserHeaders(), Origin: "https://evil.invalid" }))).status, 403);
  const removed = (path) => new Request(`https://control.example.com${path}`, { method: "PUT", headers: browserHeaders(), body: "{}" });
  assert.equal((await service.fetch(removed("/api/settings"))).status, 404);
  assert.equal((await service.fetch(new Request("https://control.example.com/api/settings", { headers: serviceBrowserHeaders() }))).status, 200);
  assert.equal((await service.fetch(removed("/api/auth/password"))).status, 404);
  assert.equal((await service.fetch(request("/__admin/pause", {}))).status, 200);
  service = new AutomationService(storage, env);
  const overview = await (await service.fetch(new Request("https://control.example.com/api/overview", { headers: serviceBrowserHeaders() }))).json();
  assert.equal(overview.schedule.time, fixtureConfig.schedule.time);
  assert.equal(JSON.stringify(overview).includes("llm-private"), false);
  const logs = await (await service.fetch(new Request("https://control.example.com/api/logs", { headers: serviceBrowserHeaders() }))).json();
  assert.ok(logs.logs.some((entry) => entry.message === "Automation paused"));
  assert.equal((await service.config()).mail.from, fixtureConfig.mail.from);
});

test("backups restore return-like history and daily limits without resetting the baseline", async () => {
  const env = { ...fixtureBindings(), ADMIN_TOKEN: "admin-private", CONTROL_PUBLIC_URL: "https://control.example.com" };
  const storage = new MemoryStorage();
  const service = new AutomationService(storage, env);
  const data = await bundle();
  data.social = {
    ...createReturnLikeState(new Date("2026-10-18T10:00:00Z")),
    baselineCompleted: true,
    processedIds: ["notification-already-liked"],
    actionsByDate: { "2026-10-18": 3 },
  };
  const headers = { Authorization: "Bearer admin-private" };
  assert.equal((await service.fetch(request("/__admin/import", data, headers))).status, 200);
  const exported = await (await service.fetch(request("/__admin/export", undefined, headers))).json();
  assert.deepEqual(exported.social, data.social);
  const target = new MemoryStorage();
  const restored = new AutomationService(target, env);
  assert.equal((await restored.fetch(request("/__admin/import", exported, headers))).status, 200);
  assert.deepEqual(await restored.storage.get("social"), data.social);

  const invalid = new AutomationService(new MemoryStorage(), env);
  data.social.initializedAt = "invalid";
  assert.equal((await invalid.fetch(request("/__admin/import", data, headers))).status, 400);
});

test("concurrent workflow stage steps serialize and never generate a second roll", async () => {
  const { storage } = setup();
  const config = structuredClone(fixtureConfig); config.poem.enabled = false;
  await storage.put("meta", { paused: false, importedAt: new Date().toISOString() });
  let rolls = 0;
  const fixedNow = new Date("2026-10-18T02:00:00Z");
  const service = new AutomationService(storage, { ...fixtureBindings(config), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
    now: () => new Date(fixedNow),
    getRoll: async () => { rolls++; await new Promise((resolve) => setTimeout(resolve, 15)); return { ...roll }; },
    fetchAchievements: async () => { throw new Error("achievements disabled in unit test"); },
    sendRoll: async () => ({ messageId: "concurrent" }),
  });
  await Promise.all([
    service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-1"),
    service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-2"),
    service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-3"),
  ]);
  assert.equal(rolls, 1);
  assert.equal((await service.storage.get("state")).days["2026-10-18"].status, "success");
  // DO alarms only run return-likes; with likes disabled by default no alarm is armed.
  assert.equal(await storage.getAlarm(), null);
});

test("tickReturnLikes runs the return-like pass without rerunning a completed daily roll and re-arms its own alarm", async () => {
  const { storage } = setup();
  const config = structuredClone(fixtureConfig);
  config.likes = { enabled: true, pollMinutes: 10, maxPerDay: 10, lookbackDays: 7 };
  const today = utcDate(new Date());
  await storage.put("state", { version: 1, days: { [today]: { status: "success" } } });
  await storage.put("meta", { paused: false, importedAt: new Date().toISOString() });
  let calls = 0;
  const service = new AutomationService(storage, { ...fixtureBindings(config), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
    getRoll: () => assert.fail("must not reroll a completed day"),
    processReturnLikes: async (_config, social) => {
      calls++;
      social.lastCheckedAt = new Date().toISOString();
      return { liked: 0, skipped: 0 };
    },
  });
  const result = await service.tickReturnLikes();
  assert.equal(result.skipped, false);
  assert.equal(calls, 1);
  assert.ok((await service.storage.get("social")).lastCheckedAt);
  const alarmAt = await storage.getAlarm();
  assert.ok(typeof alarmAt === "number" && alarmAt > Date.now());
});

test("legacy /api/auth/* password endpoints are removed and return 404", async () => {
  const { storage } = setup();
  const env = fixtureBindings();
  const service = new AutomationService(storage, env);
  for (const [method, path] of [["POST", "/api/auth/login"], ["POST", "/api/auth/logout"], ["GET", "/api/auth/session"], ["PUT", "/api/auth/password"]]) {
    const res = await service.fetch(new Request(`https://control.example.com${path}`, {
      method, headers: method === "GET" ? serviceBrowserHeaders() : browserHeaders(),
    }));
    assert.equal(res.status, 404, `${method} ${path}`);
  }
});

test("authentication-required automation stays asleep across dates and object restarts", async () => {
  const { storage } = setup();
  await storage.put("meta", { paused: false, authenticated: false, importedAt: new Date().toISOString() });
  const service = new AutomationService(storage, fixtureBindings(), { getRoll: () => assert.fail("must wait for authentication") });
  await service.schedule();
  assert.equal(await storage.getAlarm(), null);
  assert.deepEqual(await service.tickReturnLikes(), { skipped: true });
  await service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-auth-blocked");
  assert.equal(await service.storage.get("state"), undefined);
});

test("P3: session invalidation clears a pre-existing return-like DO alarm immediately (workflow stage, inbound email, verify rngdle)", async () => {
  // 1. Workflow stage transitions to auth_required -> clears pre-armed alarm right away.
  {
    const { storage } = setup();
    const config = structuredClone(fixtureConfig);
    config.likes.enabled = true;
    await storage.put("meta", { paused: false, authenticated: true });
    await storage.setAlarm(Date.now() + 30 * 60_000);
    assert.ok((await storage.getAlarm()) !== null);
    const service = new AutomationService(storage, { ...fixtureBindings(config), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
      now: () => new Date("2026-10-18T02:00:00Z"),
      getRoll: async () => { throw new AuthenticationRequiredError(); },
      sendAuthentication: async () => {},
    });
    await service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-prearmed-1");
    assert.equal((await service.meta()).authenticated, false);
    assert.equal(await storage.getAlarm(), null);
  }

  // 2. Inbound auth email path: meta.authenticated was true, checkHome finds session expired -> clears pre-armed alarm.
  {
    const { storage } = setup();
    const config = structuredClone(fixtureConfig);
    config.likes.enabled = true;
    await storage.put("meta", { paused: false, authenticated: true });
    await storage.setAlarm(Date.now() + 30 * 60_000);
    const raw = new TextEncoder().encode([
      "From: user@outlook.example.com",
      "To: rngdle-auth@inbox.example.com",
      "Subject: Fwd: Sign in to RNGdle",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Click: https://www.rngdle.com/api/auth/magic-link/verify?token=abc123",
      "",
    ].join("\r\n"));
    const service = new AutomationService(storage, {
      ...fixtureBindings(config),
      CONTROL_PUBLIC_URL: "https://control.example.com",
      INBOUND_AUTH_TO: "rngdle-auth@inbox.example.com",
      INBOUND_AUTH_FROM: "user@outlook.example.com",
    }, {
      fetchHome: async () => { throw new AuthenticationRequiredError(); },
      followAuthenticationLink: async () => { throw new Error("link rejected in deterministic test"); },
    });
    const result = await service.processInboundEmail({
      from: "user@outlook.example.com",
      to: "rngdle-auth@inbox.example.com",
      authResults: "spf=pass dkim=pass",
      raw,
    });
    assert.equal(result.accepted, false);
    assert.equal((await service.meta()).authenticated, false);
    assert.equal(await storage.getAlarm(), null);
  }

  // 3. Admin POST /__admin/verify { type: "rngdle" } with expired session -> clears pre-armed alarm.
  {
    const { storage } = setup();
    const config = structuredClone(fixtureConfig);
    config.likes.enabled = true;
    await storage.put("meta", { paused: false, authenticated: true });
    await storage.setAlarm(Date.now() + 30 * 60_000);
    const service = new AutomationService(storage, { ...fixtureBindings(config), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
      fetchHome: async () => { throw new AuthenticationRequiredError(); },
    });
    const res = await service.fetch(request("/__admin/verify", { type: "rngdle" }));
    assert.ok(res.status >= 400);
    assert.equal((await service.meta()).authenticated, false);
    assert.equal(await storage.getAlarm(), null);
  }
});

test("individual environment variables round-trip through the config and missing ones fail validation", async () => {
  const { storage } = setup();
  const env = { ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com" };
  const config = await new AutomationService(storage, env).config();
  assert.equal(config.timezone, fixtureConfig.timezone);
  assert.equal(config.schedule.retryMinutes, fixtureConfig.schedule.retryMinutes);
  assert.equal(config.schedule.emailRetryMinutes, fixtureConfig.schedule.emailRetryMinutes);
  assert.equal(config.llm.model, fixtureConfig.llm.model);
  assert.equal(config.mail.from, fixtureConfig.mail.from);
  assert.deepEqual(config.mail.to, fixtureConfig.mail.to);
  assert.equal(config.likes.pollMinutes, fixtureConfig.likes.pollMinutes);
  assert.equal(config.control.publicUrl, "https://control.example.com");
  assert.deepEqual(Object.keys(config.control).sort(), ["publicUrl"]);

  const partial = new AutomationService(storage, { CONTROL_PUBLIC_URL: "https://control.example.com" });
  await assert.rejects(() => partial.config(), /rngdle\.email must be a non-empty string/);
  await partial.storage.put("meta", { paused: false, authenticated: true });
  await partial.schedule();
  assert.equal(await storage.getAlarm(), null);
  await assert.rejects(() => partial.config(), /rngdle\.email must be a non-empty string/);
  await assert.rejects(() => new AutomationService(storage, configToEnv(fixtureConfig)).config(), /CONTROL_PUBLIC_URL is required/);
  await assert.rejects(() => new AutomationService(storage, { ...env, CONTROL_PUBLIC_URL: "invalid" }).config(), /Invalid URL/);
});

test("an expired daily session prevents a return-like check in the same alarm", async () => {
  const storage = new MemoryStorage();
  const config = structuredClone(fixtureConfig);
  config.likes.enabled = true;
  await storage.put("meta", { paused: false, importedAt: new Date().toISOString() });
  const service = new AutomationService(storage, { ...configToEnv(config), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
    now: () => new Date("2026-10-18T02:00:00Z"),
    getRoll: async () => { throw new AuthenticationRequiredError(); },
    sendAuthentication: async () => {},
    processReturnLikes: () => assert.fail("must wait for a new session"),
  });
  await service.runWorkflowStageStep("2026-10-18", "rngdle", "wf-auth-expired");
  assert.equal((await service.storage.get("meta")).authenticated, false);
  assert.equal(await storage.getAlarm(), null);
});

test("a fresh Worker can enable automation without a password secret or imported backup", async () => {
  const storage = new MemoryStorage();
  const wakes = [];
  const ensures = [];
  const service = new AutomationService(storage, { ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com" }, {
    workflowWake: async (date, reason) => { wakes.push({ date, reason }); },
    workflowEnsure: async (date, reason) => { ensures.push({ date, reason }); },
  });
  assert.equal((await service.fetch(request("/__admin/resume", {}))).status, 200);
  assert.equal((await service.status()).state, "authenticated");
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, "resume");
  assert.equal(ensures.length, 1);
  assert.equal(ensures[0].reason, "resume");
  // DO alarm is for return-likes only (disabled in fixtureConfig by default).
  assert.equal(await storage.getAlarm(), null);
  assert.equal((await service.storage.get("meta")).importedAt, undefined);
});

test("legacy stored auth documents never affect Control status or resume", async () => {
  const storage = new MemoryStorage();
  await storage.put("auth", (await bundle()).auth);
  const service = new AutomationService(storage, {});
  assert.equal((await service.status()).state, "idle");
  assert.equal((await service.status()).label, "Automation paused");
  assert.equal((await service.fetch(request("/__admin/status"))).status, 200);
});

test("the Worker keeps only the latest 45 daily records", async () => {
  const { config, storage } = setup();
  const state = empty();
  const store = createCloudStore(storage);
  const today = "2026-10-18";
  for (let offset = 1; offset <= 50; offset++) {
    const date = new Date(Date.parse(today) - offset * 86_400_000).toISOString().slice(0, 10);
    state.days[date] = { status: "success" };
  }
  await store.put("state", state);
  await advanceWorkflow(config, state, today, {
    getRoll: async () => ({ ...roll }),
    fetchAchievements: async () => { throw new Error("achievements disabled in unit test"); },
  });
  const saved = await store.get("state");
  assert.equal(Object.keys(saved.days).length, 45);
  assert.equal(saved.days[today].result.number, roll.number);
  assert.equal(saved.days["2026-09-03"], undefined);
});

test("legacy KV records migrate seamlessly to DO SQLite tables and support SQL log search", async () => {
  const storage = new MemoryStorage();
  await storage.put("meta", { paused: false, authenticated: true });
  await storage.put("cookies", { version: 1, cookies: { session: "legacy-cookie" } });
  await storage.put("state", { version: 1, days: { "2026-10-18": { status: "success", result: { ...roll } } } });
  await storage.put("logs", {
    nextId: 3,
    entries: [
      { id: 1, timestamp: "2026-10-18T01:00:00Z", level: "info", message: "Legacy info", fields: { stage: "rngdle" } },
      { id: 2, timestamp: "2026-10-18T01:05:00Z", level: "error", message: "Legacy poem failure", fields: { stage: "poem" } },
    ],
  });

  const env = fixtureBindings();
  const service = new AutomationService(storage, env);
  const overviewResp = await (async () => {
    const logsFiltered = await (await service.fetch(new Request("https://control.example.com/api/logs?level=error&q=poem&limit=500", { headers: serviceBrowserHeaders() }))).json();
    assert.equal(logsFiltered.logs.length, 1);
    assert.equal(logsFiltered.logs[0].message, "Legacy poem failure");
    return await (await service.fetch(new Request("https://control.example.com/api/overview", { headers: serviceBrowserHeaders() }))).json();
  })();

  assert.equal(overviewResp.result.number, 123456);
  assert.equal((await service.storage.get("cookies")).cookies.session, "legacy-cookie");
  assert.equal(await storage.get("state"), undefined);
  assert.equal(await storage.get("cookies"), undefined);
  assert.equal(await storage.get("logs"), undefined);
});

test("inbound forwarded auth emails verify magic links and resume paused days", async () => {
  const storage = new MemoryStorage();
  await storage.put("meta", { paused: false, authenticated: false });
  await createCloudStore(storage).put("state", { version: 1, days: { "2026-10-18": { status: "auth_required", nextRetryAt: null } } });

  const env = {
    ...fixtureBindings(),
    RETURN_LIKES_ENABLED: "true",
    CONTROL_PUBLIC_URL: "https://control.example.com",
    INBOUND_AUTH_TO: "rngdle-auth@inbox.moeblue.top",
    INBOUND_AUTH_FROM: "player@example.com",
  };
  let verifiedLink = null;
  const service = new AutomationService(storage, env, {
    followAuthenticationLink: async (_session, _config, link) => { verifiedLink = link; },
  });

  const raw = new TextEncoder().encode([
    "From: player@example.com",
    "To: rngdle-auth@inbox.moeblue.top",
    "Subject: Fwd: Sign in to RNGdle",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Sign in: https://eur01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fwww.rngdle.com%2Fapi%2Fauth%2Fmagic-link%2Fverify%3Ftoken%3Dabc123&data=05",
  ].join("\r\n"));

  const rejected = await service.processInboundEmail({
    from: "attacker@evil.invalid",
    to: "rngdle-auth@inbox.moeblue.top",
    authResults: "spf=pass",
    raw,
  });
  assert.equal(rejected.accepted, false);

  const accepted = await service.processInboundEmail({
    from: "player@example.com",
    to: "rngdle-auth@inbox.moeblue.top",
    authResults: "spf=pass dkim=pass",
    raw,
  });
  assert.deepEqual(accepted, { accepted: true });
  assert.equal(verifiedLink, "https://www.rngdle.com/api/auth/magic-link/verify?token=abc123");
  assert.equal((await service.storage.get("meta")).authenticated, true);
  assert.equal((await service.storage.get("state")).days["2026-10-18"].status, "pending");
  assert.ok(await storage.getAlarm());
});

test("inbound forwarded auth emails do not consume the magic link when the Worker session is still valid", async () => {
  const storage = new MemoryStorage();
  await storage.put("meta", { paused: false, authenticated: true });
  const env = {
    ...fixtureBindings(),
    RETURN_LIKES_ENABLED: "true",
    CONTROL_PUBLIC_URL: "https://control.example.com",
    INBOUND_AUTH_TO: "rngdle-auth@inbox.moeblue.top",
    INBOUND_AUTH_FROM: "player@example.com",
  };
  let sessionValid = true;
  let consumedLink = null;
  const service = new AutomationService(storage, env, {
    fetchHome: async () => {
      if (!sessionValid) throw new AuthenticationRequiredError();
      return { hasRolledToday: true, lastRoll: { number: 123456 } };
    },
    followAuthenticationLink: async (_session, _config, link) => { consumedLink = link; },
  });

  const raw = new TextEncoder().encode([
    "From: player@example.com",
    "To: rngdle-auth@inbox.moeblue.top",
    "Subject: Fwd: Sign in to RNGdle",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Sign in: https://www.rngdle.com/api/auth/magic-link/verify?token=browser-login",
  ].join("\r\n"));

  const skipped = await service.processInboundEmail({
    from: "player@example.com",
    to: "rngdle-auth@inbox.moeblue.top",
    authResults: "spf=pass",
    raw,
  });
  assert.deepEqual(skipped, { accepted: true, skipped: true });
  assert.equal(consumedLink, null);

  sessionValid = false;
  const consumed = await service.processInboundEmail({
    from: "player@example.com",
    to: "rngdle-auth@inbox.moeblue.top",
    authResults: "spf=pass",
    raw,
  });
  assert.deepEqual(consumed, { accepted: true });
  assert.equal(consumedLink, "https://www.rngdle.com/api/auth/magic-link/verify?token=browser-login");
});
