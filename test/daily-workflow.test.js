import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareIsolatedWorkerConfig } from "../scripts/lib/preview-runtime.mjs";
import { nextReturnLikeAlarmAt } from "../src/cloud/schedule.js";
import {
  isEngineControlError,
  isWorkflowTimeoutError,
  runDailyWorkflowLoop,
} from "../src/cloud/workflow-loop.js";
import {
  DAILY_CRON,
  MAX_WAIT_MS,
  WAKE_EVENT_TYPE,
  WATCHDOG_CRON,
  clampWaitTimeoutMs,
  createDailyInstanceBinding,
  dailyInstanceId,
  ensureDailyWorkflowForDate,
  handleScheduledCron,
  runDailyCreateCron,
  runWatchdogCron,
  wakeDailyWorkflow,
} from "../src/cloud/workflow-scheduler.js";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { MemoryStorage, fixtureConfig } from "./helpers/cloud-fixture.js";

function makeTimeoutError() {
  return Object.assign(new Error("Execution timed out"), { name: "WorkflowTimeoutError", isUserError: true });
}

// Simulates the Workflows engine Context memoization semantics keyed by step
// name (all loop step names are unique per iteration -> engine count 0):
// - step.do: success cached under valueKey; exhausted failure cached under errorKey.
//   Either way, replay returns/rethrows from cache WITHOUT running fn.
// - step.sleep: once completed, sleepKey is set and replay returns immediately.
// - step.waitForEvent: first event OR timeout/error is cached and replayed.
function createMemoizedStep({ onDo, onWait, onSleep } = {}, store = null) {
  const memo = store ?? { values: new Map(), errors: new Map(), sleeps: new Map(), waits: new Map() };
  const executed = [];
  return {
    memo,
    executed,
    async do(name, config, fn) {
      if (memo.values.has(name)) return structuredClone(memo.values.get(name));
      if (memo.errors.has(name)) throw memo.errors.get(name);
      executed.push(name);
      try {
        const value = await onDo(name, config, fn);
        memo.values.set(name, structuredClone(value));
        return value;
      } catch (error) {
        memo.errors.set(name, error);
        throw error;
      }
    },
    async sleep(name, duration) {
      if (memo.sleeps.has(name)) return;
      executed.push(`sleep:${name}`);
      if (onSleep) await onSleep(name, duration);
      memo.sleeps.set(name, duration);
    },
    async waitForEvent(name, options) {
      assert.equal(options.type, WAKE_EVENT_TYPE);
      assert.ok(Number.isFinite(options.timeout) && options.timeout > 0, `wait timeout must be positive: ${options.timeout}`);
      if (memo.waits.has(name)) {
        const cached = memo.waits.get(name);
        if (cached.error) throw cached.error;
        return cached.value;
      }
      executed.push(`wait:${name}:${options.timeout}`);
      const outcome = onWait ? await onWait(name, options) : { timeout: true };
      if (outcome instanceof Error) {
        memo.waits.set(name, { error: outcome });
        throw outcome;
      }
      memo.waits.set(name, { value: outcome });
      return outcome;
    },
  };
}

function serviceAt(isoNow, extraDeps = {}, envExtra = {}) {
  const storage = new MemoryStorage();
  const service = new AutomationService(storage, {
    ...configToEnv(fixtureConfig),
    CONTROL_PUBLIC_URL: "https://control.example.com",
    ...envExtra,
  }, {
    now: () => new Date(isoNow),
    getRoll: async () => ({ number: 424242, earnedEp: 10, totalEp: 20, badges: [], poem: null }),
    fetchAchievements: async () => { throw new Error("achievements off"); },
    sendRoll: async () => ({ messageId: "msg-ok" }),
    ...extraDeps,
  });
  const putMeta = (meta) => service.storage.put("meta", { paused: false, authenticated: true, ...meta });
  return { storage: service.storage, rawStorage: storage, service, putMeta };
}

test("workflow loop: invalid or missing date rejects immediately without running any step", async () => {
  const step = {
    async do() { throw new Error("step.do must not run"); },
    async sleep() { throw new Error("step.sleep must not run"); },
    async waitForEvent() { throw new Error("step.waitForEvent must not run"); },
  };
  for (const event of [{ payload: {} }, { payload: { date: "" } }, { payload: { date: 20261018 } }, { payload: { date: "10-18" } }, {}]) {
    await assert.rejects(() => runDailyWorkflowLoop(event, step, () => ({})), /YYYY-MM-DD/);
  }
});

test("workflow loop: deterministic replay across different wall clocks produces identical step sequence and result", async () => {
  const runPass = async (clockStart) => {
    const store = { values: new Map(), errors: new Map(), sleeps: new Map(), waits: new Map() };
    const journal = [];
    const plans = [
      { action: "wait", stage: "rngdle", timeoutMs: 120_000, stepTimeout: 60_000 },
      { action: "execute", stage: "rngdle", timeoutMs: 1000, stepTimeout: 300_000 },
      { action: "execute", stage: "email", timeoutMs: 1000, stepTimeout: 300_000 },
      { action: "finish", stage: "email", timeoutMs: 900_000, stepTimeout: 300_000 },
    ];
    const step = createMemoizedStep({
      onDo: async (name, _cfg, fn) => {
        journal.push(`do:${name}`);
        if (name.startsWith("plan-")) return plans.find((_, idx) => name === `plan-${idx}`) ?? { action: "finish" };
        return fn();
      },
      onWait: async (name) => {
        journal.push(`wait:${name}`);
        return makeTimeoutError();
      },
      onSleep: async (name, duration) => { journal.push(`sleep:${name}:${duration}`); },
    }, store);

    let clock = clockStart;
    const realDateNow = Date.now;
    Date.now = () => clock;
    let result;
    try {
      result = await runDailyWorkflowLoop(
        { instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } },
        step,
        () => ({
          async readWorkflowState(date) { clock += 137; assert.equal(date, "2026-10-18"); return { action: "execute", stage: "rngdle", timeoutMs: 1, stepTimeout: 1 }; },
          async runWorkflowStageStep(date, stage, attemptKey) {
            clock += 291;
            assert.equal(date, "2026-10-18");
            assert.ok(attemptKey.startsWith("daily-2026-10-18-"));
            return { action: "execute" };
          },
        }),
      );
    } finally {
      Date.now = realDateNow;
    }
    const firstJournal = [...journal];

    // Simulate eviction/restart replay: rerun run() against memoized store with a
    // completely different wall clock and poisoned callbacks that throw if called.
    journal.length = 0;
    const replayResult = await runDailyWorkflowLoop(
      { instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } },
      step,
      () => { throw new Error("resolveStub must not be called during memoized replay"); },
    );
    assert.deepEqual(replayResult, result);
    assert.deepEqual(journal, [], "journal records only fresh executions; replay must execute zero callbacks");

    return { result, firstJournal, memoizedStepCount: store.values.size };
  };

  const a = await runPass(Date.parse("2026-10-18T01:00:00Z"));
  const b = await runPass(Date.parse("2031-07-04T13:37:42Z"));
  assert.deepEqual(a, b);
  assert.deepEqual(a.result, { ok: true, date: "2026-10-18", iterations: 4 });
  assert.deepEqual(a.firstJournal, [
    "do:plan-0",
    "wait:wake-0",
    "do:plan-1",
    "do:execute-1-rngdle",
    "do:plan-2",
    "do:execute-2-email",
    "do:plan-3",
  ]);
});

test("workflow loop: memoized failed steps replay without re-invoking RPC and continue forward", async () => {
  const store = { values: new Map(), errors: new Map(), sleeps: new Map(), waits: new Map() };
  let rpcAttempts = 0;
  const plans = [
    { action: "execute", stage: "email", timeoutMs: 1000, stepTimeout: 120_000 },
    { action: "execute", stage: "email", timeoutMs: 1000, stepTimeout: 120_000 },
    { action: "finish", stage: "email", timeoutMs: 900_000, stepTimeout: 120_000 },
  ];
  const step = createMemoizedStep({
    onDo: async (name, _cfg, fn) => {
      if (name.startsWith("plan-")) {
        const idx = Number(name.split("-")[1]);
        return plans[idx] ?? { action: "finish" };
      }
      return fn();
    },
  }, store);
  const stub = {
    calls: 0,
    async runWorkflowStageStep(_date, _stage, attemptKey) {
      this.calls++;
      if (attemptKey === "daily-2026-10-18-0") throw new Error("transient DO overload");
      return { action: "finish" };
    },
  };
  const result = await runDailyWorkflowLoop({ instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } }, step, () => stub);
  assert.deepEqual(result, { ok: true, date: "2026-10-18", iterations: 3 });
  assert.equal(stub.calls, 2, "one failed execute + one successful execute");
  assert.equal(rpcAttempts, 0);

  // Replay: cached error for execute-0-email must be rethrown from memo WITHOUT calling stub
  const callsBefore = stub.calls;
  const replayResult = await runDailyWorkflowLoop({ instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } }, step, () => stub);
  assert.deepEqual(replayResult, result);
  assert.equal(stub.calls, callsBefore, "replay must not issue new RPC calls for memoized steps");
});

test("workflow loop: plan RPC transient failures sleep via memoized step.sleep and recover", async () => {
  const journal = [];
  let planCalls = 0;
  const step = {
    async do(name) {
      journal.push(`do:${name}`);
      if (name === "plan-0") { planCalls++; throw new Error("Durable Object RPC reset"); }
      if (name === "plan-1") return { action: "wait", stage: "rngdle", timeoutMs: 45_000, stepTimeout: 60_000 };
      return { action: "finish", stage: "rngdle", timeoutMs: 60_000, stepTimeout: 60_000 };
    },
    async sleep(name, duration) { journal.push(`sleep:${name}:${duration}`); },
    async waitForEvent(name, opts) { journal.push(`wait:${name}:${opts.timeout}`); return { type: WAKE_EVENT_TYPE }; },
  };
  const result = await runDailyWorkflowLoop({ payload: { date: "2026-10-18" } }, step, () => ({}));
  assert.deepEqual(result, { ok: true, date: "2026-10-18", iterations: 3 });
  assert.equal(planCalls, 1);
  assert.deepEqual(journal, [
    "do:plan-0",
    "sleep:plan-backoff-0:30 seconds",
    "do:plan-1",
    "wait:wake-1:45000",
    "do:plan-2",
  ]);
});

test("workflow loop: step.sleep errors always propagate (never spin without sleeping)", async () => {
  // Even if sleep throws a NON-control error, it must reject rather than loop.
  await assert.rejects(() => runDailyWorkflowLoop(
    { payload: { date: "2026-10-18" } },
    {
      async do() { throw new Error("transient plan error"); },
      async sleep() { throw new Error("storage write failure"); },
    },
    () => ({}),
  ), /storage write failure/);
});

test("workflow loop: wait timeout, transient wait error, and wake events all advance to a fresh plan step", async () => {
  const journal = [];
  const plans = [
    { action: "wait", stage: "rngdle", timeoutMs: 5000, stepTimeout: 60_000 },
    { action: "wait", stage: "rngdle", timeoutMs: 500, stepTimeout: 60_000 }, // below 1s floor -> clamped to 1000
    { action: "wait", stage: "rngdle", timeoutMs: 50_000_000, stepTimeout: 60_000 },
    { action: "finish", stage: "rngdle", timeoutMs: 1000, stepTimeout: 60_000 },
  ];
  let i = 0;
  const outcomes = [
    makeTimeoutError(),
    new Error("transient event bus hiccup"),
    { type: WAKE_EVENT_TYPE, payload: { reason: "resume" } },
  ];
  const step = createMemoizedStep({
    onDo: (name) => { journal.push(`do:${name}`); return plans[i++]; },
    onWait: (_name) => {
      const next = outcomes.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  });
  // Wrap journal to record positive timeout values seen by engine
  const seenTimeouts = [];
  const wrapped = {
    do: step.do,
    sleep: step.sleep,
    waitForEvent: (name, opts) => { seenTimeouts.push(opts.timeout); return step.waitForEvent(name, opts); },
  };
  const result = await runDailyWorkflowLoop({ payload: { date: "2026-10-18" } }, wrapped, () => ({}));
  assert.equal(result.ok, true);
  assert.deepEqual(seenTimeouts, [5000, 1000, MAX_WAIT_MS]);
  assert.deepEqual(journal, ["do:plan-0", "do:plan-1", "do:plan-2", "do:plan-3"]);
});

test("workflow loop: unknown action from future deployment backs off and propagates control errors", async () => {
  const calls = [];
  const step = {
    async do(name) { calls.push(name); return { action: "future-action", stage: "rngdle", timeoutMs: 1000 }; },
    async sleep(name, duration) { calls.push(`${name}:${duration}`); throw new Error("Aborting engine: User called terminate"); },
  };
  await assert.rejects(() => runDailyWorkflowLoop({ payload: { date: "2026-10-18" } }, step, () => ({})), /User called terminate/);
  assert.deepEqual(calls, ["plan-0", "unknown-action-backoff-0:30 seconds"]);
});

test("workflow loop: engine control and NonRetryableError signals always propagate from every step type", async () => {
  const controlErrors = [
    new Error("Aborting engine: User called terminate"),
    new Error("Aborting engine: User called pause"),
    new Error("Aborting engine: User called restart"),
    new Error("Aborting engine: User called delete"),
    Object.assign(new Error("fatal non-retryable"), { name: "NonRetryableError" }),
    Object.assign(new Error("fatal workflow"), { name: "WorkflowFatalError" }),
  ];
  for (const error of controlErrors) {
    assert.equal(isEngineControlError(error), true);
    assert.equal(isWorkflowTimeoutError(error), false);

    // 1. waitForEvent
    await assert.rejects(() => runDailyWorkflowLoop(
      { payload: { date: "2026-10-18" } },
      {
        async do() { return { action: "wait", stage: "rngdle", timeoutMs: 1000 }; },
        async sleep() { throw new Error("must not sleep on control error"); },
        async waitForEvent() { throw error; },
      },
      () => ({}),
    ), (err) => err === error);

    // 2. execute step.do callback
    await assert.rejects(() => runDailyWorkflowLoop(
      { payload: { date: "2026-10-18" } },
      {
        async do(name, _cfg, fn) { return name.startsWith("plan-") ? { action: "execute", stage: "poem", timeoutMs: 1000 } : fn(); },
        async sleep() { throw new Error("must not sleep on control error"); },
      },
      () => ({ async runWorkflowStageStep() { throw error; } }),
    ), (err) => err === error);

    // 3. plan step.do callback
    await assert.rejects(() => runDailyWorkflowLoop(
      { payload: { date: "2026-10-18" } },
      {
        async do(_name, _cfg, fn) { return fn(); },
        async sleep() { throw new Error("must not sleep on control error"); },
      },
      () => ({ async readWorkflowState() { throw error; } }),
    ), (err) => err === error);

    // 4. backoff sleep
    await assert.rejects(() => runDailyWorkflowLoop(
      { payload: { date: "2026-10-18" } },
      {
        async do() { throw new Error("transient plan error"); },
        async sleep() { throw error; },
      },
      () => ({}),
    ), (err) => err === error);
  }
});

test("workflow loop: NonRetryableError from cloudflare:workflows shape is treated as engine control error", () => {
  class NonRetryableError extends Error { constructor(m) { super(m); this.name = "NonRetryableError"; } }
  assert.equal(isEngineControlError(new NonRetryableError("boom")), true);
  assert.equal(isEngineControlError(new Error("NonRetryableError: bad input")), true);
  assert.equal(isEngineControlError(new Error("ordinary timeout")), false);
  assert.equal(isEngineControlError(null), false);
  assert.equal(isEngineControlError("string error"), false);
  assert.equal(isWorkflowTimeoutError(makeTimeoutError()), true);
});

test("workflow loop: end-to-end over real AutomationService executes roll+email, marks day success, then finishes", async () => {
  const { storage, service, putMeta } = serviceAt("2026-10-18T02:00:00Z", {}, { POEM_ENABLED: "false" });
  await putMeta({});
  const loopResult = await runDailyWorkflowLoop({ instanceId: "daily-2026-10-18", payload: { date: "2026-10-18" } }, {
    async do(_name, _cfg, fn) { return fn(); },
    async sleep() { throw new Error("unexpected backoff in happy path"); },
    async waitForEvent() { throw new Error("unexpected wait in happy path"); },
  }, () => service);
  assert.deepEqual(loopResult, { ok: true, date: "2026-10-18", iterations: 3 }); // rngdle -> email -> finish
  const day = (await storage.get("state")).days["2026-10-18"];
  assert.equal(day.status, "success");
  assert.equal(day.result.number, 424242);
});

test("workflow loop: real service returns finish for past UTC date & terminal days even when paused; wait for paused today", async () => {
  {
    const { service, putMeta } = serviceAt("2026-10-19T00:05:00Z");
    await putMeta({ paused: true });
    assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");
  }
  for (const status of ["success", "delivery_unknown"]) {
    const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({ paused: true });
    await storage.put("state", { version: 1, days: { "2026-10-18": { status, result: { number: 1 } } } });
    assert.equal((await service.readWorkflowState("2026-10-18")).action, "finish");
  }
  {
    const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({ paused: true });
    const pausedPlan = await service.readWorkflowState("2026-10-18");
    assert.equal(pausedPlan.action, "wait");
    assert.ok(pausedPlan.timeoutMs > 0);
    await storage.put("meta", { paused: false, authenticated: true });
    assert.equal((await service.readWorkflowState("2026-10-18")).action, "execute");
  }
});

test("clampWaitTimeoutMs: never returns 0/falsy (which workerd treats as 24h) and caps at 15 minutes", () => {
  assert.equal(clampWaitTimeoutMs(0), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(-5), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(NaN), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(Infinity), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(undefined), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs("abc"), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(2_000_000), MAX_WAIT_MS);
  assert.equal(clampWaitTimeoutMs(500), 1000);
  assert.equal(clampWaitTimeoutMs(5000), 5000);
});

test("dailyInstanceId validates YYYY-MM-DD shape", () => {
  assert.equal(dailyInstanceId("2026-10-18"), "daily-2026-10-18");
  assert.throws(() => dailyInstanceId("2026-1-8"));
  assert.throws(() => dailyInstanceId(""));
  assert.throws(() => dailyInstanceId(null));
});

test("createDailyInstanceBinding handles createBatch shapes and benign vs fatal codes", async () => {
  assert.deepEqual(
    await createDailyInstanceBinding({ createBatch: async () => ({ created: [{ id: "daily-2026-10-18" }], errors: [] }) }, "2026-10-18"),
    { created: true, id: "daily-2026-10-18" },
  );
  assert.deepEqual(
    await createDailyInstanceBinding({ createBatch: async () => ({ created: [], errors: [{ code: 10405, message: "exists" }] }) }, "2026-10-18"),
    { created: false, id: "daily-2026-10-18" },
  );
  assert.deepEqual(
    await createDailyInstanceBinding({ createBatch: async () => ({ created: [], errors: [{ code: 10415 }] }) }, "2026-10-18"),
    { created: false, id: "daily-2026-10-18" },
  );
  assert.deepEqual(
    await createDailyInstanceBinding({ createBatch: async () => ({ created: [], errors: [{ code: "instance.already_exists" }] }) }, "2026-10-18"),
    { created: false, id: "daily-2026-10-18" },
  );
  await assert.rejects(
    () => createDailyInstanceBinding({ createBatch: async () => ({ created: [], errors: [{ code: 10405 }, { code: 10001, message: "bad params" }] }) }, "2026-10-18"),
    /10001/,
  );
  await assert.rejects(
    () => createDailyInstanceBinding({ createBatch: async () => ({ errors: [{ code: 10001, message: "secret-value" }] }) }, "2026-10-18"),
    (err) => !err.message.includes("secret-value"),
  );
  assert.deepEqual(await createDailyInstanceBinding({ createBatch: async () => [{ id: "daily-2026-10-18" }] }, "2026-10-18"), { created: true, id: "daily-2026-10-18" });
  assert.deepEqual(await createDailyInstanceBinding({ createBatch: async () => [] }, "2026-10-18"), { created: false, id: "daily-2026-10-18" });
});

test("ensureDailyWorkflowForDate restarts errored/terminated instances, handles running ones, and never throws", async () => {
  let restarted = 0;
  let out = await ensureDailyWorkflowForDate({
    createBatch: async () => ({ created: [], errors: [{ code: 10405 }] }),
    get: (id) => ({
      async status() { return { status: "errored" }; },
      async restart() { restarted++; assert.equal(id, "daily-2026-10-18"); },
    }),
  }, "2026-10-18");
  assert.deepEqual(out, { created: false, restarted: true, id: "daily-2026-10-18" });
  assert.equal(restarted, 1);

  restarted = 0;
  out = await ensureDailyWorkflowForDate({
    createBatch: async () => ({ created: [], errors: [{ code: 10405 }] }),
    get: () => ({
      async status() { return "terminated"; },
      async restart() { restarted++; },
    }),
  }, "2026-10-18");
  assert.equal(out.restarted, true);
  assert.equal(restarted, 1);

  restarted = 0;
  out = await ensureDailyWorkflowForDate({
    createBatch: async () => ({ created: [], errors: [{ code: 10405 }] }),
    get: () => ({
      async status() { return { status: "running" }; },
      async restart() { restarted++; },
    }),
  }, "2026-10-18");
  assert.deepEqual(out, { created: false, restarted: false, id: "daily-2026-10-18" });
  assert.equal(restarted, 0);

  assert.deepEqual(await ensureDailyWorkflowForDate(undefined, "2026-10-18"), { skipped: true, reason: "no-binding" });
  assert.deepEqual(await ensureDailyWorkflowForDate({}, "2026-10-18"), { skipped: true, reason: "no-binding" });

  const badDate = await ensureDailyWorkflowForDate({ createBatch: async () => ({}) }, "not-a-date");
  assert.equal(badDate.skipped, true);

  out = await ensureDailyWorkflowForDate({
    createBatch: async () => { throw new Error("network down"); },
    get: async () => { throw new Error("not_found"); },
  }, "2026-10-18");
  assert.deepEqual(out, { created: false, restarted: false, id: "daily-2026-10-18" });
});

test("wakeDailyWorkflow sends wake event best-effort and swallows missing/failed instance errors", async () => {
  const sent = [];
  assert.deepEqual(await wakeDailyWorkflow({
    get: (id) => ({ sendEvent: async (ev) => { sent.push({ id, ev }); } }),
  }, "2026-10-18", "resume"), { sent: true });
  assert.deepEqual(sent, [{ id: "daily-2026-10-18", ev: { type: "wake", payload: { reason: "resume" } } }]);

  assert.deepEqual(await wakeDailyWorkflow({
    get: async () => { throw new Error("instance.not_found"); },
  }, "2026-10-18", "resume"), { sent: false });

  assert.deepEqual(await wakeDailyWorkflow({
    get: () => ({ sendEvent: async () => { throw new Error("instance complete"); } }),
  }, "2026-10-18", "update"), { sent: false });

  assert.deepEqual(await wakeDailyWorkflow(undefined, "2026-10-18", "update"), { sent: false });
});

test("runDailyCreateCron, runWatchdogCron, and handleScheduledCron dispatch correctly", async () => {
  const now = new Date("2026-10-18T01:00:10Z");
  const batches = [];
  const ensured = [];
  const env = {
    _ensureWorkflow: null,
    DAILY_WORKFLOW: {
      async createBatch(opts) { batches.push(opts); return { created: opts.instances, errors: [] }; },
    },
    AUTOMATION: {
      getByName(name) {
        assert.equal(name, "primary");
        return {
          async workflowWatchdogSnapshot(date) { ensured.push(`snapshot:${date}`); return env._ensureWorkflow; },
          async ensureLikesAlarm() { ensured.push("ensureLikesAlarm"); },
        };
      },
    },
  };

  await runDailyCreateCron(env, now);
  assert.deepEqual(batches, [{ instances: [{ id: "daily-2026-10-18", params: { date: "2026-10-18" } }] }]);

  env._ensureWorkflow = { ensureWorkflow: true, paused: false };
  batches.length = 0;
  await runWatchdogCron(env, now);
  assert.equal(batches.length, 1);
  assert.deepEqual(ensured, ["snapshot:2026-10-18", "ensureLikesAlarm"]);

  env._ensureWorkflow = { ensureWorkflow: false, paused: true };
  batches.length = 0;
  ensured.length = 0;
  await runWatchdogCron(env, now);
  assert.equal(batches.length, 0);
  assert.deepEqual(ensured, ["snapshot:2026-10-18", "ensureLikesAlarm"]);

  const failingEnv = {
    DAILY_WORKFLOW: env.DAILY_WORKFLOW,
    AUTOMATION: { getByName: () => ({ workflowWatchdogSnapshot: async () => { throw new Error("DO down"); } }) },
  };
  await runWatchdogCron(failingEnv, now);

  batches.length = 0;
  assert.equal(DAILY_CRON, "0 1 * * *");
  assert.equal(WATCHDOG_CRON, "5 * * * *");
  await handleScheduledCron(DAILY_CRON, env, now);
  assert.equal(batches.length, 1);
  await handleScheduledCron(WATCHDOG_CRON, env, now);
  assert.equal(batches.length, 1, "watchdog with ensureWorkflow=false must not create instances");
});

test("workflowWatchdogSnapshot returns ensureWorkflow=false when paused, unauthenticated, before schedule, or terminal", async () => {
  {
    const { service, putMeta } = serviceAt("2026-10-18T00:30:00Z");
    await putMeta({});
    assert.equal((await service.workflowWatchdogSnapshot("2026-10-18")).ensureWorkflow, false);
  }
  {
    const { service, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({});
    assert.equal((await service.workflowWatchdogSnapshot("2026-10-18")).ensureWorkflow, true);
  }
  {
    const { service, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({ paused: true });
    assert.equal((await service.workflowWatchdogSnapshot("2026-10-18")).ensureWorkflow, false);
  }
  {
    const { service, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({ authenticated: false });
    assert.equal((await service.workflowWatchdogSnapshot("2026-10-18")).ensureWorkflow, false);
  }
  {
    const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z");
    await putMeta({});
    await storage.put("state", { version: 1, days: { "2026-10-18": { status: "success", result: { number: 1 } } } });
    assert.equal((await service.workflowWatchdogSnapshot("2026-10-18")).ensureWorkflow, false);
  }
});

test("settings save / pause / resume / login best-effort workflow callbacks never break API even when binding throws or rejects", async () => {
  const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z", {
    workflowWake: async () => { throw new Error("workflow service unavailable"); },
    workflowEnsure: async () => { throw new Error("workflow createBatch rejected"); },
  });
  await putMeta({ paused: true });
  await storage.put("social", { lastCheckedAt: "2026-10-18T01:00:00.000Z" });

  const updated = await service.updateSettings({ RETURN_LIKES_ENABLED: true, RETURN_LIKES_POLL_MINUTES: 10 });
  assert.equal(updated.fields.RETURN_LIKES_ENABLED.value, true);
  // Unpaused by setting meta below, then likes alarm armed by updateSettings's schedule().
  await putMeta({ paused: false });
  await service.schedule();
  assert.ok((await storage.getAlarm()) > 0);

  const paused = await service.handlePauseResume("pause");
  assert.equal(paused.status, 200);
  const resumed = await service.handlePauseResume("resume");
  assert.equal(resumed.status, 200);

  await service.authenticateLink({ ...(await service.config()) }, "https://rngdle.com/login/magic-test").catch(() => {
    // network to rngdle not mocked here; authenticateLink failure happens BEFORE wake hooks
  });

  // Now mock successful followAuthenticationLink to verify post-auth hooks don't throw
  const { service: okService, putMeta: okPutMeta } = serviceAt("2026-10-18T02:00:00Z", {
    followAuthenticationLink: async () => {},
    workflowWake: async () => { throw new Error("binding down"); },
    workflowEnsure: async () => { throw new Error("binding down"); },
  });
  await okPutMeta({ authenticated: false, paused: false });
  await okService.authenticateLink({ ...(await okService.config()) }, "https://rngdle.com/login/magic-test");
  assert.equal((await okService.meta()).authenticated, true);
});

test("prepareIsolatedWorkerConfig rewrites both AUTOMATION and DAILY_WORKFLOW to the isolated worker name and strips secret placeholders", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-wf-cfg-test-"));
  try {
    const fakeSource = path.join(tmp, "source");
    const dest = path.join(tmp, "dest");
    await fs.mkdir(path.join(fakeSource, ".cloudflare/output/v1/workers/default"), { recursive: true });
    const originalCfg = {
      name: "rngdle-automation",
      domains: ["rngdle.moeblue.top"],
      manifest: { type: "partial", mainModule: "entry.mjs", modules: {} },
      env: {
        AUTOMATION: { type: "durable-object", name: "Automation", worker: "rngdle-automation" },
        DAILY_WORKFLOW: { type: "workflow", name: "rngdle-daily", worker: "rngdle-automation", exportName: "DailyWorkflow" },
        MAIL_TO: { type: "secret" },
        RNGDLE_EMAIL: { type: "secret" },
        MAIL_FROM: { type: "secret" },
        ACCESS_AUD: { type: "text", value: "prod-aud" },
        AI: { type: "ai" },
      },
      exports: {
        Automation: { type: "durable-object", storage: "sqlite" },
        DailyWorkflow: { type: "workflow", name: "rngdle-daily" },
      },
    };
    await fs.writeFile(path.join(fakeSource, ".cloudflare/output/v1/workers/default/worker.config.json"), JSON.stringify(originalCfg));

    const { config } = await prepareIsolatedWorkerConfig({
      directory: dest,
      workerName: "rngdle-isolated-preview",
      sourceRoot: fakeSource,
      extraTextEnv: { MAIL_TO: "preview@example.invalid" },
    });
    assert.equal(config.name, "rngdle-isolated-preview");
    assert.equal(config.domains, undefined);
    assert.deepEqual(config.env.AUTOMATION, { type: "durable-object", name: "Automation", worker: "rngdle-isolated-preview" });
    assert.deepEqual(config.env.DAILY_WORKFLOW, { type: "workflow", name: "rngdle-daily", worker: "rngdle-isolated-preview", exportName: "DailyWorkflow" });
    assert.equal(config.env.RNGDLE_EMAIL, undefined);
    assert.equal(config.env.MAIL_FROM, undefined);
    assert.deepEqual(config.env.MAIL_TO, { type: "text", value: "preview@example.invalid" });
    assert.equal(config.env.AI, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("nextReturnLikeAlarmAt schedules only likes on poll interval (min 10m) and returns null when disabled", () => {
  const now = new Date("2026-10-18T02:00:00Z");
  const nowMs = now.getTime();
  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: false, pollMinutes: 10 } }, {}, now), null);
  assert.equal(nextReturnLikeAlarmAt({}, {}, now), null);

  // Never baselined -> ~1s out (prompt baseline)
  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 60 } }, null, now), nowMs + 1000);
  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 60 } }, { lastCheckedAt: "bad" }, now), nowMs + 1000);

  // Last checked 20m ago, poll 10m -> overdue -> now + 1s (never in the past)
  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 10 } }, { lastCheckedAt: "2026-10-18T01:40:00.000Z" }, now),
    nowMs + 1000,
  );
  // Last checked 5m ago, poll 10m -> in 5m
  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 10 } }, { lastCheckedAt: "2026-10-18T01:55:00.000Z" }, now),
    nowMs + 5 * 60_000,
  );
  // pollMinutes below floor (e.g. 1) is treated as 10m interval
  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 1 } }, { lastCheckedAt: "2026-10-18T01:55:00.000Z" }, now),
    nowMs + 5 * 60_000,
  );
});
