import assert from "node:assert/strict";
import test from "node:test";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { RUNTIME_SETTING_SPECS, SETTINGS_STORAGE_KEY } from "../src/runtime-settings.js";
import { MemoryStorage, fixtureConfig, bundle } from "./helpers/cloud-fixture.js";
import { serviceAdminHeaders, serviceBrowserHeaders } from "./helpers/access-fixture.js";

const baseEnv = (overrides = {}) => ({
  ...configToEnv(fixtureConfig),
  CONTROL_PUBLIC_URL: "https://control.example.com",
  ADMIN_TOKEN: "admin-private",
  ...overrides,
});

async function authedService(storage = new MemoryStorage(), env = baseEnv(), dependencies = {}) {
  const service = new AutomationService(storage, env, dependencies);
  const call = (method, path, body) => service.fetch(new Request(`https://control.example.com${path}`, {
    method,
    headers: { ...serviceBrowserHeaders({ method, origin: "https://control.example.com" }), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { service, storage, call };
}

test("spec list has exactly the 12 DO-managed plain variables and never overlaps runtimeVars", async () => {
  const { runtimeVars } = await import("../cloudflare.config.ts");
  assert.equal(RUNTIME_SETTING_SPECS.length, 12);
  const names = new Set(RUNTIME_SETTING_SPECS.map((spec) => spec.name));
  assert.equal(names.size, 12);
  for (const key of Object.keys(runtimeVars)) assert.equal(names.has(key), false, `${key} must stay in runtimeVars`);
  assert.equal(names.has("CONTROL_PUBLIC_URL"), false);
  assert.equal(names.has("LLM_MODEL"), false);
});

test("Control GET/PATCH settings persist in DO overrides with precedence over Worker env vars", async () => {
  const env = baseEnv({ POEM_ENABLED: "true", RETRY_MINUTES: "15" });
  const { service, storage, call } = await authedService(new MemoryStorage(), env);

  const initial = await (await call("GET", "/api/settings")).json();
  assert.equal(initial.fields.POEM_ENABLED.value, true);
  assert.equal(initial.fields.POEM_ENABLED.source, "default");
  assert.equal(initial.fields.RETRY_MINUTES.value, 15);

  const patchRes = await call("PATCH", "/api/settings", { POEM_ENABLED: false, RETRY_MINUTES: 5, LLM_THINKING: "high", LLM_MAX_TOKENS: 8192 });
  assert.equal(patchRes.status, 200);
  const updated = await patchRes.json();
  assert.equal(updated.fields.POEM_ENABLED.value, false);
  assert.equal(updated.fields.POEM_ENABLED.source, "override");
  assert.equal(updated.fields.RETRY_MINUTES.value, 5);
  assert.equal(updated.fields.LLM_THINKING.value, "high");
  assert.equal(updated.fields.LLM_MAX_TOKENS.value, 8192);

  const stored = await service.storage.get(SETTINGS_STORAGE_KEY);
  assert.equal(stored.POEM_ENABLED, false);
  assert.equal(stored.RETRY_MINUTES, 5);
  assert.equal((await service.config()).poem.enabled, false);
  assert.equal((await service.config()).schedule.retryMinutes, 5);
  assert.equal((await service.config()).control.publicUrl, "https://control.example.com");

  const recreated = new AutomationService(storage, env);
  assert.equal((await recreated.config()).poem.enabled, false);

  const reset = await (await call("PATCH", "/api/settings", { POEM_ENABLED: null })).json();
  assert.equal(reset.fields.POEM_ENABLED.value, true);
  assert.equal(reset.fields.POEM_ENABLED.source, "default");
  assert.equal((await service.storage.get(SETTINGS_STORAGE_KEY)).RETRY_MINUTES, 5);

  for (const bad of [
    { POEM_ENABLED: "false" },
    { RETRY_MINUTES: 0 },
    { RETRY_MINUTES: 181 },
    { POEM_RETRY_MINUTES: 2 },
    { LLM_MAX_TOKENS: 1000 },
    { LLM_THINKING: "ultra" },
    { CONTROL_PUBLIC_URL: "https://evil.example.com" },
    { LLM_MODEL: "@cf/evil/model" },
    { LLM_MAX_ATTEMPTS: 5 },
    { UNKNOWN_NULL: null },
    { POEM_ENABLED: true, UNKNOWN_NULL: null },
    [],
    {},
  ]) {
    assert.equal((await call("PATCH", "/api/settings", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await service.storage.get(SETTINGS_STORAGE_KEY)).RETRY_MINUTES, 5);

  const clearAll = await (await call("PATCH", "/api/settings", { RETRY_MINUTES: null, LLM_THINKING: null, LLM_MAX_TOKENS: null })).json();
  assert.equal(clearAll.fields.RETRY_MINUTES.value, 15);
  assert.equal(await service.storage.get(SETTINGS_STORAGE_KEY), undefined);

  const toggles = await Promise.all([
    call("PATCH", "/api/settings", { EMAIL_NOTIFICATIONS_ENABLED: false }),
    call("PATCH", "/api/settings", { BOT_NOTIFICATIONS_ENABLED: false }),
  ]);
  assert.ok(toggles.every((response) => response.status === 200));
  assert.deepEqual((await recreated.config()).notifications, { emailEnabled: false, botEnabled: false });
});

test("saving settings reconciles today's unfinished stages and updates workflow wait deadlines", async () => {
  const now = new Date("2026-10-18T02:00:00Z");
  const storage = new MemoryStorage();
  const { call, service } = await authedService(storage, baseEnv({ RETURN_LIKES_ENABLED: "false" }), { now: () => now });
  await service.storage.put("meta", { paused: false, importedAt: now.toISOString(), authenticated: true });
  await service.storage.put("state", {
    version: 1,
    days: {
      "2026-10-18": {
        status: "poem_pending", result: { number: 123456, poem: null }, attempts: 1, poemAttempts: 1,
        lastAttemptAt: "2026-10-18T01:50:00Z", nextPoemRetryAt: "2026-10-18T02:20:00Z",
      },
    },
  });
  // Retry deadlines are stored on the day record (read by DailyWorkflow's plan
  // step via readWorkflowState), NOT encoded in DO alarm timestamps.
  const beforeState = await service.readWorkflowState("2026-10-18");
  assert.equal(beforeState.action, "wait");
  assert.equal(beforeState.stage, "poem");
  assert.equal(beforeState.timeoutMs, 15 * 60_000); // capped at 15m self-heal (until 02:20 retry is 20m away)
  await service.schedule();
  assert.equal(await service.storage.getAlarm(), null); // return likes disabled in this test

  const res = await call("PATCH", "/api/settings", { POEM_ENABLED: false });
  assert.equal(res.status, 200);
  const day = (await service.storage.get("state")).days["2026-10-18"];
  assert.equal(day.status, "success");
  assert.equal(day.nextEmailRetryAt, undefined);
  assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");

  day.nextEmailRetryAt = "2026-10-18T02:45:00Z";
  day.emailLastAttemptAt = "2026-10-18T01:55:00Z";
  await service.storage.put("state", { version: 1, days: { "2026-10-18": day } });
  await call("PATCH", "/api/settings", { EMAIL_RETRY_MINUTES: 10 });
  const nextDay = (await service.storage.get("state")).days["2026-10-18"];
  assert.ok(Date.parse(nextDay.nextEmailRetryAt) <= Date.parse("2026-10-18T02:05:00Z"));
  assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");
  assert.equal(await service.storage.getAlarm(), null);

  await service.storage.put("state", {
    version: 1,
    days: {
      "2026-10-18": { status: "success", emailSentAt: now.toISOString() },
      "2026-10-17": { status: "poem_pending", nextPoemRetryAt: "2026-10-17T03:00:00Z" },
    },
  });
  await call("PATCH", "/api/settings", { POEM_RETRY_MINUTES: 30 });
  const untouched = await service.storage.get("state");
  assert.equal(untouched.days["2026-10-18"].status, "success");
  assert.equal(untouched.days["2026-10-17"].status, "poem_pending");
  assert.equal(untouched.days["2026-10-17"].nextPoemRetryAt, "2026-10-17T03:00:00Z");
  assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");

  // Return-like settings, not workflow retries, control the DO alarm.
  const enabledLikes = await call("PATCH", "/api/settings", { RETURN_LIKES_ENABLED: true, RETURN_LIKES_POLL_MINUTES: 10 });
  assert.equal(enabledLikes.status, 200);
  assert.ok((await service.storage.getAlarm()) > now.getTime());
  await call("PATCH", "/api/settings", { RETURN_LIKES_ENABLED: false });
  assert.equal(await service.storage.getAlarm(), null);
});

test("settings reconciliation never blocks email with model retries or crosses UTC midnight", async () => {
  const { reconcileDayStateForSettings } = await import("../src/runtime-settings.js");
  const prev = await new AutomationService(new MemoryStorage(), baseEnv()).config();
  const nextPoemEnabled = { ...prev, poem: { ...prev.poem, enabled: true, retryMinutes: 10 } };
  const nextPoemDisabled = { ...prev, poem: { ...prev.poem, enabled: false } };

  const emailRetryState = {
    version: 1,
    days: { "2026-10-18": { status: "email_pending", result: { number: 123, poem: null }, emailAttempts: 2, lastAttemptAt: "2026-10-18T02:00:00Z", nextEmailRetryAt: "2026-10-18T02:01:00Z" } },
  };
  reconcileDayStateForSettings(emailRetryState, { ...prev, poem: { ...prev.poem, enabled: false } }, nextPoemEnabled, "2026-10-18", new Date("2026-10-18T02:00:30Z"));
  assert.equal(emailRetryState.days["2026-10-18"].status, "email_pending");
  assert.equal(emailRetryState.days["2026-10-18"].nextEmailRetryAt, "2026-10-18T02:01:00Z");

  const lateNightState = {
    version: 1,
    days: { "2026-10-18": { status: "poem_pending", result: { number: 123, poem: null }, lastAttemptAt: "2026-10-18T23:30:00Z", nextPoemRetryAt: "2026-10-18T23:45:00Z" } },
  };
  const prevNight = { ...prev, poem: { ...prev.poem, enabled: true, retryMinutes: 15 }, schedule: { ...prev.schedule, emailRetryMinutes: 30 } };
  reconcileDayStateForSettings(lateNightState, prevNight, { ...nextPoemDisabled, schedule: { ...prev.schedule, emailRetryMinutes: 30 } }, "2026-10-18", new Date("2026-10-18T23:40:00Z"));
  const lateDay = lateNightState.days["2026-10-18"];
  assert.equal(lateDay.status, "success");
  assert.equal(lateDay.nextEmailRetryAt, undefined);

  lateDay.nextEmailRetryAt = "2026-10-19T00:30:00Z";
  lateDay.emailLastAttemptAt = "2026-10-18T23:51:00Z";
  reconcileDayStateForSettings(lateNightState, prevNight, { ...nextPoemDisabled, schedule: { ...prev.schedule, emailRetryMinutes: 5 } }, "2026-10-18", new Date("2026-10-18T23:55:00Z"));
  assert.ok(Date.parse(lateNightState.days["2026-10-18"].nextEmailRetryAt) < Date.parse("2026-10-19T00:00:00Z"));
});

test("settings snapshot normalizes legacy env LLM_THINKING=disabled to a selectable option", async () => {
  const { service } = await authedService(new MemoryStorage(), baseEnv({ LLM_THINKING: "disabled" }));
  const full = await service.settingsPayload();
  assert.equal(full.fields.LLM_THINKING.value, "none");
  assert.equal(full.fields.LLM_THINKING.baseValue, "none");
  assert.ok(full.fields.LLM_THINKING.options.includes(full.fields.LLM_THINKING.value));
});

test("re-enabling poems while email is retrying leaves the completed core day alone", async () => {
  const now = new Date("2026-10-18T02:00:00Z");
  let poemCalls = 0, emailCalls = 0;
  const storage = new MemoryStorage();
  const deps = {
    now: () => now,
    getRoll: async () => { throw new Error("must not roll again"); },
    composePoem: async () => { poemCalls++; throw new Error("model failed"); },
    sendRoll: async () => {
      emailCalls++;
      if (emailCalls === 1) throw new Error("mail offline");
      return { messageId: "sent" };
    },
  };
  const { call, service } = await authedService(storage, baseEnv({ RETURN_LIKES_ENABLED: "false", EMAIL: { send: async () => assert.fail("test sender should be used") } }), deps);
  service.dependencies.fetchAchievements ??= async () => { throw new Error("achievements disabled in unit test"); };
  await service.storage.put("meta", { paused: false, importedAt: now.toISOString(), authenticated: true });
  await service.storage.put("state", {
    version: 1,
    days: { "2026-10-18": { status: "poem_pending", result: { number: 123, badges: [], poem: null }, attempts: 1, poemAttempts: 1, lastAttemptAt: "2026-10-18T01:50:00Z" } },
  });

  // Disabling poems completes today and makes the result eligible for email.
  assert.equal((await call("PATCH", "/api/settings", { POEM_ENABLED: false })).status, 200);
  now.setTime(now.getTime() + 60_000);
  await service.rpcEmailNotifications("2026-10-18");
  assert.equal(poemCalls, 0);
  assert.equal(emailCalls, 1);
  assert.equal((await service.day("2026-10-18")).status, "success");
  assert.ok((await service.day("2026-10-18")).nextEmailRetryAt);

  // Turn poem back on while email is still retrying -> next tick must send
  // email, never call the model or block on model failure.
  assert.equal((await call("PATCH", "/api/settings", { POEM_ENABLED: true })).status, 200);
  now.setTime(now.getTime() + 60_000);
  await service.rpcEmailNotifications("2026-10-18");
  assert.equal(poemCalls, 0);
  assert.equal(emailCalls, 2);
  assert.equal((await service.storage.get("state")).days["2026-10-18"].status, "success");
});

test("runtime settings are included in backups and restored only into empty targets with validation", async () => {
  const storage = new MemoryStorage();
  const { call } = await authedService(storage);
  await call("PATCH", "/api/settings", { POEM_ENABLED: false, RETURN_LIKES_MAX_PER_DAY: 4 });
  await new AutomationService(storage, baseEnv()).storage.put("cookies", { version: 1, cookies: [] });

  const backupRes = await new AutomationService(storage, baseEnv()).fetch(new Request("https://control.example.com/__admin/export", {
    headers: { ...serviceAdminHeaders() },
  }));
  assert.equal(backupRes.status, 200);
  const backup = await backupRes.json();
  assert.deepEqual(backup.runtimeOverrides, { POEM_ENABLED: false, RETURN_LIKES_MAX_PER_DAY: 4 });

  const dup = await new AutomationService(storage, baseEnv()).fetch(new Request("https://control.example.com/__admin/import", {
    method: "POST", headers: { ...serviceAdminHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(backup),
  }));
  assert.equal(dup.status, 409);

  const freshStorage = new MemoryStorage();
  const freshService = new AutomationService(freshStorage, baseEnv());
  void freshService.storage;
  const importRes = await freshService.fetch(new Request("https://control.example.com/__admin/import", {
    method: "POST", headers: { ...serviceAdminHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(backup),
  }));
  assert.equal(importRes.status, 200);
  assert.equal((await freshService.config()).poem.enabled, false);
  assert.equal((await freshService.config()).likes.maxPerDay, 4);
  assert.equal((await freshService.meta()).paused, true);

  for (const badOverrides of [{ POEM_ENABLED: "yes" }, { LLM_MAX_TOKENS: 10 }, { UNKNOWN_KEY: 1 }]) {
    const target = new AutomationService(new MemoryStorage(), baseEnv());
    const res = await target.fetch(new Request("https://control.example.com/__admin/import", {
      method: "POST", headers: { ...serviceAdminHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ ...backup, runtimeOverrides: badOverrides }),
    }));
    assert.equal(res.status, 400, JSON.stringify(badOverrides));
  }

  const legacyTarget = new AutomationService(new MemoryStorage(), baseEnv());
  const legacy = await bundle();
  const legacyRes = await legacyTarget.fetch(new Request("https://control.example.com/__admin/import", {
    method: "POST", headers: { ...serviceAdminHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(legacy),
  }));
  assert.equal(legacyRes.status, 200);
  assert.equal(await legacyTarget.storage.get(SETTINGS_STORAGE_KEY), undefined);
});
