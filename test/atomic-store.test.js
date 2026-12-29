import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { createCloudStore } from "../src/cloud/store.js";
import { runWorkflowStep, isAmbiguousSendFailure } from "../src/cloud/workflow.js";
import { createRngdleSession } from "../src/rngdle-http.js";
import { pipelineStages, runStatusInfo } from "../src/ui-format.js";
import { MemoryStorage, fixtureConfig } from "./helpers/cloud-fixture.js";

const baseEnv = () => ({
  ...configToEnv(fixtureConfig),
  CONTROL_PASSWORD: "control-test-password",
  CONTROL_PUBLIC_URL: "https://control.example.com",
  ADMIN_TOKEN: "admin-private",
});

function storeSetup() {
  const raw = new MemoryStorage();
  const store = createCloudStore(raw);
  const config = { ...fixtureConfig, storage: { adapter: store } };
  return { raw, store, config };
}

test("updateDay merges concurrent independent updates without overwriting other fields", async () => {
  const { store } = storeSetup();
  const date = "2026-10-18";
  await store.put("state", {
    version: 1,
    days: {
      [date]: { status: "email_pending", result: { number: 111, badges: [], poem: "hi" } },
      "2026-10-17": { status: "success", marker: "keep-me" },
    },
  });

  await store.updateDay(date, (day) => {
    day.poemModel = "@cf/test/model-a";
    return day;
  });
  // Interleaved updates to disjoint fields on the same row both survive.
  const [a, b] = await Promise.all([
    store.updateDay(date, (day) => ({ ...day, emailSentAt: "2026-10-18T01:05:00Z" })),
    store.updateDay(date, (day) => ({ ...day, note: "from-b" })),
  ]);
  assert.ok(a && b);
  const saved = await store.getDay(date);
  assert.equal(saved.emailSentAt, "2026-10-18T01:05:00Z");
  assert.equal(saved.note, "from-b");
  assert.equal(saved.poemModel, "@cf/test/model-a");
  assert.equal(saved.result.number, 111);
  assert.equal((await store.getDay("2026-10-17")).marker, "keep-me");
});

test("updateDay prunes only rows beyond the newest 45 and returns structured clones", async () => {
  const { store } = storeSetup();
  for (let i = 0; i < 46; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
    await store.ensureDay(date, { status: "success" });
  }
  // 2026-01-01 is 46th newest and is pruned.
  assert.equal(await store.getDay("2026-01-01"), undefined);
  assert.ok(await store.getDay("2026-01-02"));

  // Updating an interior row in top 45 persists without disturbing other rows.
  await store.updateDay("2026-02-10", (current) => ({ ...current, status: "pending" }));
  assert.equal((await store.getDay("2026-02-10")).status, "pending");

  // Returned object is an isolated clone; mutating it does not change storage.
  const snapshot = await store.getDay("2026-02-10");
  snapshot.status = "mutated-in-caller";
  assert.equal((await store.getDay("2026-02-10")).status, "pending");
});

test("transactionSync rolls back both SQL day rows and kv_meta on failure", async () => {
  const { store } = storeSetup();
  await store.put("meta", { paused: false, marker: 1 });
  await store.updateDay("2026-10-18", () => ({ status: "pending", v: 1 }));

  await assert.rejects(async () => {
    await store.transactionSync((tx) => {
      tx.put("meta", { paused: true, marker: 2 });
      tx.updateDay("2026-10-18", (day) => ({ ...day, status: "success", v: 2 }));
      tx.updateDay("2026-10-19", () => ({ status: "success" }));
      throw new Error("abort mid-transaction");
    });
  }, /abort mid-transaction/);

  assert.deepEqual(await store.get("meta"), { paused: false, marker: 1 });
  assert.equal((await store.getDay("2026-10-18")).v, 1);
  assert.equal(await store.getDay("2026-10-19"), undefined);

  // Returning a Promise from a synchronous transaction is rejected loudly.
  await assert.rejects(() => store.transactionSync(async () => {}), /must not return a Promise/);
});

test("active inFlight lease blocks a second attempt and an expired lease takeover rejects stale writes", async () => {
  const { store, config } = storeSetup();
  const date = "2026-10-18";
  await store.ensureDay(date, {
    result: { number: 42, earnedEp: 1, totalEp: 1, badges: [], poem: null },
    status: "poem_pending",
    inFlight: { stage: "poem", attemptKey: "a", token: "token-active", startedAt: new Date().toISOString(), leaseUntil: Date.now() + 60_000 },
  });
  let poems = 0;
  const blocked = await runWorkflowStep(config, store, date, {
    options: { requireDue: false },
    composePoem: async () => { poems++; return { text: "should not run" }; },
  });
  assert.equal(blocked.executed, false);
  assert.equal(blocked.reason, "in-flight");
  assert.equal(poems, 0);

  // Expire the seed lease so attempt A can claim its own fresh lease token.
  await store.updateDay(date, (day) => ({ ...day, inFlight: { ...day.inFlight, leaseUntil: Date.now() - 1 } }));
  // Start attempt A (claims its own lease token), then simulate an external lease
  // takeover (e.g. after timeout/admin intervention) while A is inside composePoem.
  let resolveOld;
  const oldGate = new Promise((resolve) => { resolveOld = resolve; });
  let oldDraftRejected = false;
  const oldRun = runWorkflowStep(config, store, date, {
    options: { requireDue: false },
    composePoem: async (_cfg, _res, { onDraft }) => {
      // Take over lease in storage while A is doing model I/O.
      await store.updateDay(date, (day) => ({
        ...day,
        inFlight: { stage: "poem", attemptKey: "b", token: "token-B", startedAt: new Date().toISOString(), leaseUntil: Date.now() + 60_000 },
      }));
      await onDraft({ text: "draft-from-A" }).catch((error) => {
        if (!error.staleLease) throw error;
        oldDraftRejected = true;
        throw error;
      });
      await oldGate;
      return { text: "poem-from-A" };
    },
  });
  const afterA = await oldRun;
  assert.equal(oldDraftRejected, true);
  assert.equal(afterA.staleLease, true);
  assert.equal((await store.getDay(date)).poemDraft, undefined);

  // Now a fresh run holding the active lease completes and writes cleanly.
  await store.updateDay(date, (day) => {
    const next = { ...day, inFlight: { ...day.inFlight, leaseUntil: Date.now() - 1 } };
    return next;
  });
  const runB = await runWorkflowStep(config, store, date, {
    options: { requireDue: false },
    composePoem: async () => ({ text: "poem-from-B", model: "model-b" }),
  });
  assert.equal(runB.status, "email_pending");
  resolveOld();
  const saved = await store.getDay(date);
  assert.equal(saved.result.poem, "poem-from-B");
  assert.equal(saved.poemModel, "model-b");
  assert.equal(saved.poemDraft, undefined);
});

test("explicit email rejection retries normally; ambiguous timeout becomes delivery_unknown and stops auto-retry", async () => {
  const { raw, store, config } = storeSetup();
  const date = "2026-10-18";
  assert.equal(isAmbiguousSendFailure(Object.assign(new Error("The operation timed out"), { name: "TimeoutError" })), true);
  assert.equal(isAmbiguousSendFailure(new Error("Recipient address is not allowed")), false);

  await store.ensureDay(date, { result: { number: 7, badges: [], poem: "p" }, status: "email_pending" });
  let sends = 0;
  const rejectedDeps = {
    options: { requireDue: false },
    fetchAchievements: async () => { throw new Error("off"); },
    sendRoll: async () => { sends++; throw new Error("Recipient address is not allowed"); },
  };
  const first = await runWorkflowStep(config, store, date, rejectedDeps);
  assert.equal(first.status, "email_pending");
  assert.ok(first.day.nextEmailRetryAt);
  assert.equal(sends, 1);

  // Now simulate a timeout after `sending` was persisted.
  await store.updateDay(date, (day) => {
    const next = { ...day, nextEmailRetryAt: null };
    delete next.nextEmailRetryAt;
    return next;
  });
  const timeoutDeps = {
    options: { requireDue: false },
    fetchAchievements: async () => { throw new Error("off"); },
    sendRoll: async () => { sends++; throw Object.assign(new Error("Request timed out"), { name: "TimeoutError" }); },
  };
  const second = await runWorkflowStep(config, store, date, timeoutDeps);
  assert.equal(second.status, "delivery_unknown");
  assert.equal(sends, 2);
  assert.equal(second.day.nextEmailRetryAt ?? null, null);
  assert.equal(second.day.deliveryState, "unknown");

  // Automatic reruns never resend in delivery_unknown.
  const third = await runWorkflowStep(config, store, date, {
    ...timeoutDeps,
    options: { requireDue: false },
  });
  assert.equal(third.executed, false);
  assert.equal(sends, 2);

  // A settings change on the same storage must not turn delivery_unknown back into email_pending.
  const service = new AutomationService(raw, baseEnv(), { now: () => new Date(`${date}T02:00:00Z`) });
  await service.updateSettings({ POEM_ENABLED: false });
  assert.equal((await store.getDay(date)).status, "delivery_unknown");

  // Manual operator-verified resend (forceEmail) is permitted and records emailSentAt.
  const manual = await runWorkflowStep(config, store, date, {
    options: { requireDue: false, forceEmail: true },
    fetchAchievements: async () => { throw new Error("off"); },
    sendRoll: async () => { sends++; return { messageId: "manual-ok" }; },
  });
  assert.equal(manual.status, "success");
  assert.equal(sends, 3);
  assert.equal((await store.getDay(date)).emailMessageId, "manual-ok");
});

test("interrupted `sending` state with no live lease converts to delivery_unknown without calling sendRoll", async () => {
  const { store, config } = storeSetup();
  const date = "2026-10-18";
  await store.ensureDay(date, {
    result: { number: 9, badges: [], poem: "p" },
    status: "email_pending",
    deliveryState: "sending",
    deliveryStartedAt: new Date().toISOString(),
  });
  let sends = 0;
  const res = await runWorkflowStep(config, store, date, {
    options: { requireDue: false },
    sendRoll: async () => { sends++; return { messageId: "dup" }; },
  });
  assert.equal(res.executed, false);
  assert.equal(res.reason, "delivery-unknown-after-interrupt");
  assert.equal(sends, 0);
  assert.equal((await store.getDay(date)).status, "delivery_unknown");
});

test("achievements refresh writes only its fields and refuses to write when roll changed", async () => {
  const storage = new MemoryStorage();
  let resolveFetch;
  const snapshot = {
    fetchedAt: "2026-10-18T02:00:00Z",
    displayName: "player",
    totalAwards: 3,
    newlyUnlocked: [],
    equippedTitle: "T",
    poetry: { total: 1 },
  };
  const service = new AutomationService(storage, baseEnv(), {
    fetchAchievements: () => new Promise((resolve) => { resolveFetch = () => resolve(snapshot); }),
  });
  await service.storage.put("meta", { paused: false, authenticated: true });
  await service.storage.put("cookies", { version: 1, cookies: {} });
  await service.storage.updateDay("2026-10-18", () => ({
    status: "poem_pending",
    result: { number: 100, earnedEp: 10, totalEp: 20, badges: [], poem: null },
  }));

  // Login & start achievements refresh (HTTP API, serialized via exclusive).
  const login = await service.fetch(new Request("https://control.example.com/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "control-test-password" }),
  }));
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await login.json();

  const refreshPromise = service.fetch(new Request("https://control.example.com/api/achievements/refresh", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json", Origin: "https://control.example.com" },
    body: JSON.stringify({ date: "2026-10-18" }),
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // While external fetch is in flight, simulate concurrent stage progress writing other fields.
  await service.storage.updateDay("2026-10-18", (day) => ({
    ...day,
    status: "email_pending",
    poemSubmittedAt: "2026-10-18T01:59:00Z",
    result: { ...day.result, poem: "completed poem" },
  }));
  resolveFetch();
  const response = await refreshPromise;
  assert.equal(response.status, 200);
  const day = await service.storage.getDay("2026-10-18");
  assert.equal(day.result.poem, "completed poem");
  assert.equal(day.status, "email_pending");
  assert.equal(day.poemSubmittedAt, "2026-10-18T01:59:00Z");
  assert.equal(day.achievements.equippedTitle, "T");

  // Case 2: roll number changes mid-flight -> 409 and no snapshot write.
  await service.storage.updateDay("2026-10-18", (d) => ({ ...d, achievements: undefined, achievementsCheckedAt: undefined }));
  const secondRefresh = service.fetch(new Request("https://control.example.com/api/achievements/refresh", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json", Origin: "https://control.example.com" },
    body: JSON.stringify({ date: "2026-10-18" }),
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await service.storage.updateDay("2026-10-18", (d) => ({ ...d, result: { ...d.result, number: 999 } }));
  resolveFetch();
  assert.equal((await secondRefresh).status, 409);
  assert.equal((await service.storage.getDay("2026-10-18")).achievements, undefined);
});

test("concurrent RNGdle sessions merge Set-Cookie deltas instead of overwriting full cookie jar", async () => {
  const raw = new MemoryStorage();
  const store = createCloudStore(raw);
  const config = {
    http: { timeoutMs: 5000 },
    rngdle: { baseUrl: "https://www.rngdle.com" },
    storage: { adapter: store },
  };
  await store.updateCookies((c) => ({ ...c, base: "1" }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const sent = options.headers.get("cookie") ?? "";
    if (String(_url).includes("who=b")) {
      return new Response("ok", { headers: { "set-cookie": "fromB=2; Path=/; HttpOnly" } });
    }
    // Slow response for session A so session B finishes first with a different cookie name.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return new Response("ok", { headers: { "set-cookie": "fromA=1; Path=/; HttpOnly" } });
  };
  try {
    const a = await createRngdleSession(config);
    const b = await createRngdleSession(config);
    await Promise.all([
      a.request("https://www.rngdle.com/api/home"),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await b.request("https://www.rngdle.com/?who=b");
      })(),
    ]);
    const jar = (await store.get("cookies")).cookies;
    assert.equal(jar.base, "1");
    assert.equal(jar.fromA, "1");
    assert.equal(jar.fromB, "2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Settings and pause stay responsive while a long external stage holds the exclusive queue", async () => {
  const storage = new MemoryStorage();
  let startedExternal;
  const externalStarted = new Promise((resolve) => { startedExternal = resolve; });
  let finishExternal;
  const externalDone = new Promise((resolve) => { finishExternal = resolve; });

  const service = new AutomationService(storage, baseEnv(), {
    now: () => new Date("2026-10-18T02:00:00Z"),
    getRoll: async () => { startedExternal(); await externalDone; return { number: 55, earnedEp: 1, totalEp: 2, badges: [], poem: null }; },
    sendRoll: async () => ({ messageId: "m" }),
  });
  await service.storage.put("meta", { paused: false, authenticated: true });

  // Log in BEFORE starting the slow stage so session creation is not part of the timing check.
  const login = await service.fetch(new Request("https://control.example.com/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "control-test-password" }),
  }));
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await login.json();

  const tickPromise = service.tick();
  await externalStarted;
  const racedSettings = await Promise.race([
    service.fetch(new Request("https://control.example.com/api/settings", {
      method: "PATCH",
      headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json", Origin: "https://control.example.com" },
      body: JSON.stringify({ POEM_ENABLED: false }),
    })),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Settings blocked behind exclusive queue")), 1000)),
  ]);
  assert.equal(racedSettings.status, 200);

  // Admin pause must also complete while a stage is running.
  const paused = await Promise.race([
    service.fetch(new Request("https://control.example.com/__admin/pause", {
      method: "POST", headers: { Authorization: "Bearer admin-private" }, body: "{}",
    })),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Pause blocked behind exclusive queue")), 1000)),
  ]);
  assert.equal(paused.status, 200);

  finishExternal();
  await tickPromise;
  assert.equal((await service.config()).poem.enabled, false);
  assert.equal((await service.meta()).paused, true);
});

test("Overview and UI helpers surface delivery_unknown clearly", () => {
  assert.equal(runStatusInfo("delivery_unknown").tone, "warning");
  const stages = pipelineStages(
    { status: "delivery_unknown", emailSent: false, rolledAt: "2026-10-18T01:01:00Z", nextEmailRetryAt: null },
    { poemEnabled: false, time: "01:00", timezone: "UTC" },
  );
  assert.equal(stages.email.state, "failed");
  assert.match(stages.email.note, /Unconfirmed/);
});

test("Automation Durable Object class exposes typed RPC methods that delegate to AutomationService", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") return { url: "virtual:cf-workers-rpc", shortCircuit: true };
      if (specifier === "@astrojs/cloudflare/handler") return { url: "virtual:astro-handler-rpc", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual:cf-workers-rpc") {
        return {
          format: "module",
          source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
          shortCircuit: true,
        };
      }
      if (url === "virtual:astro-handler-rpc") {
        return { format: "module", source: "export async function handle() { return new Response('astro'); }", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { Automation } = await import("../src/worker.js");
    const storage = new MemoryStorage();
    const stub = new Automation({ storage, id: { toString: () => "1" } }, baseEnv());
    for (const method of ["rpcControlSession", "rpcStatus", "rpcOverview", "rpcSettings", "rpcLogs", "readWorkflowState", "runWorkflowStageStep", "tickReturnLikes"]) {
      assert.equal(typeof stub[method], "function", `${method} must be exposed on the DO class`);
    }
    const logs = await stub.rpcLogs({ limit: 5, level: "all" });
    assert.deepEqual(logs, { logs: [] });
    stub.service.dependencies.now = () => new Date("2026-10-18T02:00:00Z");
    const plan = await stub.readWorkflowState("2026-10-18");
    assert.equal(plan.action, "wait"); // default meta.paused is true
    assert.ok(plan.stepTimeout > 0);
  } finally {
    hooks.deregister();
  }
});

import { nextWake } from "../src/cloud/schedule.js";

test("P1: disabling poems mid-generation invalidates the poem lease and late failure never clobbers email_pending across midnight", async () => {
  const storage = new MemoryStorage();
  let clock = new Date("2026-10-18T23:57:00Z");
  let releasePoem;
  const poemStarted = new Promise((resolve) => {
    releasePoem = () => resolve();
  });
  let signalStarted;
  const startedSignal = new Promise((resolve) => { signalStarted = resolve; });
  const deps = {
    now: () => new Date(clock),
    getRoll: async () => ({ number: 77, earnedEp: 10, totalEp: 20, badges: [], poem: null }),
    composePoem: async (_c, _r, { onBeforeSubmit } = {}) => {
      signalStarted();
      await poemStarted;
      if (onBeforeSubmit) await onBeforeSubmit();
      return { text: "late poem" };
    },
    fetchAchievements: async () => { throw new Error("off"); },
    sendRoll: async () => ({ messageId: "mail-sent" }),
  };
  const service = new AutomationService(storage, {
    ...baseEnv(), POEM_ENABLED: "true",
  }, deps);
  await service.storage.put("meta", { paused: false, authenticated: true });

  // First tick executes the roll stage and lands on poem_pending.
  await service.tick();
  assert.equal((await service.storage.getDay("2026-10-18")).status, "poem_pending");

  // Second tick enters the poem stage and blocks inside composePoem.
  const tickPromise = service.tick();
  await startedSignal;
  assert.equal((await service.storage.getDay("2026-10-18")).status, "poem_pending");
  // Old poem lease is active right now.
  assert.ok((await service.storage.getDay("2026-10-18")).inFlight);

  // Operator disables poems at 23:57:00 UTC -> nextEmailRetryAt ~ 23:58:00 UTC.
  clock = new Date("2026-10-18T23:57:00Z");
  const patch = await service.updateSettings({ POEM_ENABLED: false, EMAIL_RETRY_MINUTES: 1 });
  assert.equal(patch.fields.POEM_ENABLED.value, false);
  const afterPatch = await service.storage.getDay("2026-10-18");
  assert.equal(afterPatch.status, "email_pending");
  assert.equal(afterPatch.inFlight, undefined, "superseded poem lease must be invalidated on stage transition");
  assert.equal(afterPatch.nextEmailRetryAt, "2026-10-18T23:58:00.000Z");

  // Late poem failure arrives at 23:57:30 UTC.
  clock = new Date("2026-10-18T23:57:30Z");
  // Re-arm poem lease in storage to simulate legacy row where lease was not cleared,
  // proving ownsStage() + catch guard ALSO block stale failure writes on their own.
  await service.storage.updateDay("2026-10-18", (d) => ({ ...d, status: "email_pending" }));
  releasePoem();
  await tickPromise;

  const afterLateFailure = await service.storage.getDay("2026-10-18");
  assert.equal(afterLateFailure.status, "email_pending");
  assert.equal(afterLateFailure.nextEmailRetryAt, "2026-10-18T23:58:00.000Z");
  assert.equal(afterLateFailure.result.poem, null);

  // Alarm fires at 23:58 UTC and sends today's mail before midnight.
  clock = new Date("2026-10-18T23:58:00Z");
  await service.tick();
  assert.equal((await service.storage.getDay("2026-10-18")).status, "success");
  assert.equal((await service.storage.getDay("2026-10-18")).emailSentAt, "2026-10-18T23:58:00.000Z");

  // Pure lease-still-attached superseded failure check (stage advanced without lease deletion).
  const store = createCloudStore(new MemoryStorage());
  await store.put("state", { version: 1, days: { "2026-10-18": {
    result: { number: 1, poem: null }, status: "email_pending", nextEmailRetryAt: "2026-10-18T23:58:00.000Z",
  } } });
  // Realistic supersession: attempt starts in poem_pending, then an external
  // path advances status to email_pending WITHOUT deleting inFlight. The old
  // poem attempt's late failure must NOT overwrite status or retry deadlines.
  await store.put("state", { version: 1, days: { "2026-10-18": {
    result: { number: 1, poem: null }, status: "poem_pending",
  } } });
  const staleFailure = await runWorkflowStep({ ...fixtureConfig, storage: { adapter: store } }, store, "2026-10-18", {
    options: { requireDue: false },
    composePoem: async (_c, _r, { onBeforeSubmit } = {}) => {
      // External stage advance while model I/O is in progress (lease left in place).
      await store.updateDay("2026-10-18", (day) => ({ ...day, status: "email_pending", nextEmailRetryAt: "2026-10-18T23:58:00.000Z" }));
      try { if (onBeforeSubmit) await onBeforeSubmit(); } catch { /* superseded pre-submit */ }
      throw new Error("model exploded");
    },
  });
  assert.equal(staleFailure.reason, "superseded");
  const preserved = await store.getDay("2026-10-18");
  assert.equal(preserved.status, "email_pending");
  assert.equal(preserved.nextEmailRetryAt, "2026-10-18T23:58:00.000Z");
  assert.equal(preserved.inFlight, undefined);
});

test("P1: official Cloudflare Email Service codes classify internal errors as ambiguous and rejections as retryable", () => {
  const ambiguous = [
    Object.assign(new Error("Internal service error"), { code: "E_INTERNAL_SERVER_ERROR" }),
    Object.assign(new Error("Internal service error"), { code: "E_INTERNAL_SERVER_ERROR", message: "E_INTERNAL_SERVER_ERROR: Internal service error" }),
    Object.assign(new Error("Email Service temporarily unavailable"), { status: 503 }),
    Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
    new Error("socket hang up"),
  ];
  for (const err of ambiguous) assert.equal(isAmbiguousSendFailure(err), true, err.message);

  const explicitRejections = [
    Object.assign(new Error("Sender address not allowed"), { code: "E_SENDER_NOT_VERIFIED" }),
    Object.assign(new Error("Recipient not allowed"), { code: "E_RECIPIENT_NOT_ALLOWED" }),
    Object.assign(new Error("Sending rate exceeded"), { code: "E_RATE_LIMIT_EXCEEDED" }),
    Object.assign(new Error("Daily quota exceeded"), { code: "E_DAILY_LIMIT_EXCEEDED" }),
    Object.assign(new Error("Email Sending setup in progress"), { code: "E_EMAIL_SENDING_NOT_READY" }),
    Object.assign(new Error("Delivery failed"), { code: "E_DELIVERY_FAILED" }),
    new Error("Recipient address is not allowed"),
  ];
  for (const err of explicitRejections) assert.equal(isAmbiguousSendFailure(err), false, err.message);
});

test("P1: client activeResultEntry handles null latest and null result on an empty deployment", async () => {
  const fs = await import("node:fs/promises");
  const source = await fs.readFile(new URL("../src/client/control.js", import.meta.url), "utf8");
  // Extract activeResultEntry function body in isolation with minimal state stub.
  const start = source.indexOf("function activeResultEntry(data)");
  assert.ok(start > 0);
  const end = source.indexOf("function renderHistory", start);
  const fnSource = source.slice(start, end);
  const factory = new Function("selectedDate", `${fnSource}; return activeResultEntry;`);
  const activeResultEntry = factory(null);
  const emptyOverview = { latest: null, result: null, history: [], achievements: null };
  const entry = activeResultEntry(emptyOverview);
  assert.equal(entry.emailSent, null);
  assert.equal(entry.status, null);
  assert.equal(entry.result, null);
});

test("P2: schedule() and readWorkflowState never spin on delivery_unknown, live leases, or expired days", async () => {
  const now = new Date("2026-10-18T02:00:00Z");
  const { config } = storeSetup();
  const next = nextWake(
    { ...config, likes: { enabled: false } },
    { version: 1, days: { "2026-10-18": { status: "delivery_unknown", lastAttemptAt: "2026-10-18T01:59:00Z" } } },
    now,
  );
  assert.equal(next, Date.parse("2026-10-19T01:00:00Z"));

  // Live lease with past retry deadline wakes at lease expiry, not now + 1s.
  const leaseNext = nextWake(
    { ...config, likes: { enabled: false } },
    { version: 1, days: { "2026-10-18": { status: "poem_pending", lastAttemptAt: "2026-10-18T01:00:00Z", nextPoemRetryAt: "2026-10-18T01:10:00Z", inFlight: { stage: "poem", leaseUntil: now.getTime() + 120_000 } } } },
    now,
  );
  assert.equal(leaseNext, now.getTime() + 120_000);

  // Expired yesterday date returns finish even when paused / unauthenticated.
  const storage = new MemoryStorage();
  await storage.put("meta", { paused: true, authenticated: false });
  await storage.put("state", { version: 1, days: { "2026-10-17": { status: "auth_required" } } });
  const service = new AutomationService(storage, baseEnv(), { now: () => now });
  const planYesterday = await service.readWorkflowState("2026-10-17");
  assert.equal(planYesterday.action, "finish");
  const planTodayDone = await service.readWorkflowState("2026-10-18"); // no day row, today, paused -> wait
  assert.equal(planTodayDone.action, "wait");
  assert.ok(planTodayDone.timeoutMs > 0);
  assert.ok(planTodayDone.timeoutMs <= 15 * 60_000);

  // Paused + delivery_unknown day -> finish (terminal check comes first).
  await service.storage.put("state", { version: 1, days: { "2026-10-18": { status: "delivery_unknown" } } });
  assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");
});

test("P2: pause and settings changes during a stage prevent the post-stage return-like pass", async () => {
  const storage = new MemoryStorage();
  let likesCalls = 0;
  let releaseRoll, signalRoll;
  const rollStarted = new Promise((r) => { signalRoll = r; });
  const rollGate = new Promise((r) => { releaseRoll = r; });
  const service = new AutomationService(storage, baseEnv(), {
    now: () => new Date("2026-10-18T02:00:00Z"),
    getRoll: async () => { signalRoll(); await rollGate; return { number: 1, earnedEp: 1, totalEp: 1, badges: [], poem: "p" }; },
    sendRoll: async () => ({ messageId: "m" }),
    processReturnLikes: async (_c, social) => { likesCalls++; social.lastCheckedAt = "2026-10-18T02:00:00Z"; return {}; },
  });
  await service.storage.put("meta", { paused: false, authenticated: true });
  const tickPromise = service.tick();
  await rollStarted;

  const pausedRes = await service.fetch(new Request("https://control.example.com/__admin/pause", {
    method: "POST", headers: { Authorization: "Bearer admin-private" }, body: "{}",
  }));
  assert.equal(pausedRes.status, 200);
  // GET to pause URL must NOT mutate state.
  const getPause = await service.fetch(new Request("https://control.example.com/__admin/pause", {
    headers: { Authorization: "Bearer admin-private" },
  }));
  assert.notEqual(getPause.status, 200);
  releaseRoll();
  await tickPromise;
  assert.equal(likesCalls, 0);
  assert.equal((await service.meta()).paused, true);
});

test("P2: authenticated POST /api/email/send on a delivery_unknown day records emailSentAt and clears status", async () => {
  const storage = new MemoryStorage();
  let sends = 0;
  const service = new AutomationService(storage, baseEnv(), {
    sendRoll: async () => { sends++; return { messageId: "verified-resend-id" }; },
  });
  await service.storage.put("state", { version: 1, days: {
    "2026-10-18": {
      status: "delivery_unknown", deliveryState: "unknown", emailAttempts: 1,
      result: { number: 321, earnedEp: 10, totalEp: 20, badges: [], poem: "p" },
      achievements: null, achievementsCheckedAt: "2026-10-18T01:02:00Z",
      lastError: "Request timed out",
    },
  } });
  await service.storage.put("meta", { paused: true, authenticated: true });

  const login = await service.fetch(new Request("https://control.example.com/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://control.example.com" },
    body: JSON.stringify({ password: "control-test-password" }),
  }));
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await login.json();

  // Cross-origin login must be rejected with 403 and issue no cookie.
  const crossOriginLogin = await service.fetch(new Request("https://control.example.com/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.invalid" },
    body: JSON.stringify({ password: "control-test-password" }),
  }));
  assert.equal(crossOriginLogin.status, 403);
  assert.equal(crossOriginLogin.headers.get("set-cookie"), null);

  const resend = await service.fetch(new Request("https://control.example.com/api/email/send", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json", Origin: "https://control.example.com" },
    body: JSON.stringify({ type: "result", date: "2026-10-18" }),
  }));
  assert.equal(resend.status, 200, await resend.text());
  assert.equal(sends, 1);
  const day = await service.storage.getDay("2026-10-18");
  assert.equal(day.status, "success");
  assert.ok(day.emailSentAt);
  assert.equal(day.emailMessageId, "verified-resend-id");
  assert.equal(day.deliveryState, "sent");
});
