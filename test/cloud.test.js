import assert from "node:assert/strict";
import test from "node:test";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { advanceWorkflow } from "../src/cloud/workflow.js";
import { createCloudStore } from "../src/cloud/store.js";
import { nextWake } from "../src/cloud/schedule.js";
import { AuthenticationRequiredError } from "../src/rngdle.js";
import { utcDate } from "../src/schedule.js";
import { createReturnLikeState } from "../src/rngdle-likes.js";

import { MemoryStorage, fixtureConfig, bundle } from "./helpers/cloud-fixture.js";

const roll = { number: 123456, earnedEp: 100, totalEp: 200, badges: [], poem: null };
const empty = () => ({ version: 1, days: {} });
const fixtureBindings = (config = fixtureConfig) => ({ ...configToEnv(config), CONTROL_PASSWORD: "control-test-password" });
const request = (path, body, headers = {}) => new Request(`https://control.example.com${path}`, {
  method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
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
  assert.deepEqual(calls, ["roll", "poem", "poem", "email"]);
  assert.equal((await store.get("state")).days["2026-10-18"].status, "success");
});

test("cloud mail failures retry only delivery, preserving completed roll and poem", async () => {
  const { config, storage } = setup();
  const store = createCloudStore(storage);
  const state = { version: 1, days: { "2026-10-18": { result: { ...roll, poem: "saved" }, status: "email_pending" } } };
  await store.put("state", state);
  const noAchievements = async () => { throw new Error("achievements disabled in unit test"); };
  await advanceWorkflow(config, state, "2026-10-18", { fetchAchievements: noAchievements, sendRoll: async () => { throw new Error("mail offline"); } });
  const pending = (await store.get("state")).days["2026-10-18"];
  assert.equal(pending.status, "email_pending");
  assert.ok(pending.nextEmailRetryAt);
  assert.equal("nextPoemRetryAt" in pending, false);
  assert.equal("nextRetryAt" in pending, false);
  await advanceWorkflow(config, await store.get("state"), "2026-10-18", {
    getRoll: () => assert.fail("must not roll"), composePoem: () => assert.fail("must not compose"), fetchAchievements: noAchievements, sendRoll: async () => ({ messageId: "retry" }),
  });
  assert.equal((await store.get("state")).days["2026-10-18"].emailAttempts, 2);
});

test("authentication failure pauses the stage and sends one notification", async () => {
  const { config } = setup();
  const state = empty();
  let notifications = 0;
  const deps = { getRoll: async () => { throw new AuthenticationRequiredError(); }, sendAuthentication: async () => notifications++ };
  await advanceWorkflow(config, state, "2026-10-18", deps);
  await advanceWorkflow(config, state, "2026-10-18", deps);
  assert.equal(state.days["2026-10-18"].status, "auth_required");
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
  state.days["2026-10-18"] = { status: "email_pending", lastAttemptAt: "2026-10-18T01:02:00Z", nextEmailRetryAt: "2026-10-18T01:04:23Z" };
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

test("import requires a bearer token and empty storage, ignoring the old password and sessions", async () => {
  const { storage } = setup();
  const service = new AutomationService(storage, { ...fixtureBindings(), ADMIN_TOKEN: "admin-private", CONTROL_PUBLIC_URL: "https://control.example.com" });
  const data = await bundle();
  data.config = { ...data.config, timezone: "Asia/Shanghai", schedule: { ...data.config.schedule, time: "08:02" } };
  assert.equal((await service.fetch(request("/__admin/import", data))).status, 404);
  assert.equal((await service.fetch(request("/__migration/import", data))).status, 401);
  const headers = { Authorization: "Bearer admin-private" };
  assert.equal((await service.fetch(request("/__migration/import", data, headers))).status, 401);
  assert.equal((await service.fetch(request("/__admin/import", data, headers))).status, 200);
  assert.equal(await service.storage.get("auth"), undefined);
  assert.equal((await service.storage.get("meta")).paused, true);
  assert.equal((await service.fetch(request("/__admin/import", data, headers))).status, 409);
  const login = await service.fetch(request("/api/auth/login", { password: "control-test-password" }));
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /HttpOnly.*Secure/);
  assert.equal("password" in await service.storage.get("auth"), false);
  const backup = await (await service.fetch(request("/__admin/export", undefined, headers))).json();
  assert.equal(backup.config.timezone, "UTC");
  assert.equal(backup.config.schedule.time, "01:00");
  assert.equal("auth" in backup, false);
  assert.doesNotMatch(JSON.stringify(backup), /control-test-password/);
});

test("Control sessions, CSRF, and logs survive service recreation with config fixed to environment variables", async () => {
  const { storage } = setup();
  const env = { ...fixtureBindings(), ADMIN_TOKEN: "admin-private", CONTROL_PUBLIC_URL: "https://control.example.com" };
  let service = new AutomationService(storage, env);
  await service.fetch(request("/__admin/import", await bundle(), { Authorization: "Bearer admin-private" }));
  const login = await service.fetch(request("/api/auth/login", { password: "control-test-password" }));
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const session = await login.json();
  const authLink = (headers) => new Request("https://control.example.com/api/auth-link", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", ...headers }, body: JSON.stringify({ link: "https://www.rngdle.com/api/auth/magic-link/verify?token=x" }) });
  assert.equal((await service.fetch(authLink({}))).status, 403);
  assert.equal((await service.fetch(authLink({ "x-csrf-token": session.csrfToken, Origin: "https://evil.invalid" }))).status, 403);
  const removed = (path) => new Request(`https://control.example.com${path}`, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json", "x-csrf-token": session.csrfToken }, body: "{}" });
  assert.equal((await service.fetch(removed("/api/settings"))).status, 404);
  assert.equal((await service.fetch(new Request("https://control.example.com/api/settings", { headers: { Cookie: cookie } }))).status, 200);
  assert.equal((await service.fetch(removed("/api/auth/password"))).status, 404);
  assert.equal((await service.fetch(request("/__admin/pause", {}, { Authorization: "Bearer admin-private" }))).status, 200);
  service = new AutomationService(storage, env);
  const overview = await (await service.fetch(request("/api/overview", undefined, { Cookie: cookie }))).json();
  assert.equal(overview.schedule.time, fixtureConfig.schedule.time);
  assert.equal(JSON.stringify(overview).includes("llm-private"), false);
  const logs = await (await service.fetch(request("/api/logs", undefined, { Cookie: cookie }))).json();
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

test("concurrent alarms serialize and never generate a second roll", async () => {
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
  await Promise.all([service.tick(), service.tick(), service.tick()]);
  assert.equal(rolls, 1);
  assert.equal((await service.storage.get("state")).days["2026-10-18"].status, "success");
  assert.ok(await storage.getAlarm());
});

test("an alarm runs the return-like workflow without rerunning a completed daily roll", async () => {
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
  await service.tick();
  assert.equal(calls, 1);
  assert.ok((await service.storage.get("social")).lastCheckedAt);
});

test("failed login limits remain enforced after object restart", async () => {
  const { storage } = setup();
  const env = { ...fixtureBindings(), ADMIN_TOKEN: "admin-private", CONTROL_PUBLIC_URL: "https://control.example.com" };
  let service = new AutomationService(storage, env);
  await service.fetch(request("/__admin/import", await bundle(), { Authorization: "Bearer admin-private" }));
  for (let i = 0; i < 5; i++) assert.equal((await service.fetch(request("/api/auth/login", { password: "incorrect" }))).status, 401);
  service = new AutomationService(storage, env);
  assert.equal((await service.fetch(request("/api/auth/login", { password: "control-test-password" }))).status, 429);
});

test("authentication-required automation stays asleep across dates and object restarts", async () => {
  const { storage } = setup();
  await storage.put("meta", { paused: false, authenticated: false, importedAt: new Date().toISOString() });
  const service = new AutomationService(storage, { ...configToEnv(fixtureConfig) }, { getRoll: () => assert.fail("must wait for authentication") });
  await service.schedule();
  assert.equal(await storage.getAlarm(), null);
  await service.tick();
  assert.equal(await service.storage.get("state"), undefined);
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
  assert.deepEqual(Object.keys(config.control).sort(), ["publicUrl", "sessionDays"]);

  const partial = new AutomationService(storage, { CONTROL_PUBLIC_URL: "https://control.example.com" });
  await assert.rejects(() => partial.config(), /mail\.to must contain at least one recipient/);
  await partial.storage.put("meta", { paused: false, authenticated: true });
  await partial.schedule();
  assert.equal(await storage.getAlarm(), null);
  await assert.rejects(() => partial.config(), /mail\.to must contain at least one recipient/);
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
  await service.tick();
  assert.equal((await service.storage.get("meta")).authenticated, false);
  assert.equal(await storage.getAlarm(), null);
});

test("a fresh Worker uses the password secret and can enable automation without importing a backup", async () => {
  const storage = new MemoryStorage();
  const env = { ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com", ADMIN_TOKEN: "private-admin-token" };
  let service = new AutomationService(storage, env);
  const headers = { Authorization: "Bearer private-admin-token" };
  assert.equal((await service.fetch(request("/__admin/resume", {}, headers))).status, 409);
  service = new AutomationService(storage, { ...env, CONTROL_PASSWORD: "control-test-password" });
  assert.equal((await service.fetch(request("/api/auth/login", { password: "control-test-password" }))).status, 200);
  assert.equal((await service.fetch(request("/__admin/resume", {}, headers))).status, 200);
  assert.equal((await service.status()).state, "authenticated");
  assert.ok(await storage.getAlarm());
  assert.equal((await service.storage.get("meta")).importedAt, undefined);
});

test("a Worker with an old stored password still requires the password secret", async () => {
  const storage = new MemoryStorage();
  await storage.put("auth", (await bundle()).auth);
  const service = new AutomationService(storage, {});
  const session = await (await service.fetch(request("/api/auth/session"))).json();
  assert.deepEqual(session, { authenticated: false, configured: false });
  assert.equal((await service.status()).label, "Waiting for CONTROL_PASSWORD secret");
  assert.equal((await service.fetch(request("/api/auth/login", { password: "control-test-password" }))).status, 503);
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

  const env = { ...fixtureBindings(), CONTROL_PUBLIC_URL: "https://control.example.com" };
  const service = new AutomationService(storage, env);
  const overviewResp = await (async () => {
    const login = await service.fetch(request("/api/auth/login", { password: "control-test-password" }));
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const logsFiltered = await (await service.fetch(request("/api/logs?level=error&q=poem&limit=500", undefined, { Cookie: cookie }))).json();
    assert.equal(logsFiltered.logs.length, 1);
    assert.equal(logsFiltered.logs[0].message, "Legacy poem failure");
    return await (await service.fetch(request("/api/overview", undefined, { Cookie: cookie }))).json();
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
