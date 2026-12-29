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
  const wakeCalls = [];
  const ensureCalls = [];
  const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z", {
    followAuthenticationLink: async () => { throw new Error("deterministic login failure"); },
    workflowWake: async (date, reason) => { wakeCalls.push({ date, reason }); throw new Error("workflow service unavailable"); },
    workflowEnsure: async (date, reason, opts) => { ensureCalls.push({ date, reason, opts }); throw new Error("workflow createBatch rejected"); },
  });
  await putMeta({ paused: true });
  await storage.put("social", { lastCheckedAt: "2026-10-18T01:00:00.000Z" });

  const updated = await service.updateSettings({ RETURN_LIKES_ENABLED: true, RETURN_LIKES_POLL_MINUTES: 10 });
  assert.equal(updated.fields.RETURN_LIKES_ENABLED.value, true);
  assert.equal(wakeCalls.filter((c) => c.reason === "settings-updated").length, 1);

  await putMeta({ paused: false });
  await service.schedule();
  assert.ok((await storage.getAlarm()) > 0);

  assert.equal((await service.handlePauseResume("pause")).status, 200);
  assert.equal((await service.handlePauseResume("resume")).status, 200);
  assert.equal(wakeCalls.filter((c) => c.reason === "pause").length, 1);
  assert.equal(wakeCalls.filter((c) => c.reason === "resume").length, 1);
  assert.equal(ensureCalls.filter((c) => c.reason === "resume").length, 1);

  // Failed login (deterministic mock rejection) must NOT fire post-auth wake/ensure hooks.
  await assert.rejects(
    async () => service.authenticateLink(await service.config(), "https://www.rngdle.com/magic/bad"),
    /deterministic login failure/,
  );
  assert.equal(wakeCalls.filter((c) => c.reason === "authenticated").length, 0);
  assert.equal(ensureCalls.filter((c) => c.reason === "authenticated").length, 0);

  // Now with successful deterministic login mock, post-auth hooks run despite binding failures
  const { service: okService, putMeta: okPutMeta } = serviceAt("2026-10-18T02:00:00Z", {
    followAuthenticationLink: async () => {},
    workflowWake: async () => { throw new Error("binding down"); },
    workflowEnsure: async () => { throw new Error("binding down"); },
  });
  await okPutMeta({ authenticated: false, paused: false });
  await okService.authenticateLink(await okService.config(), "https://www.rngdle.com/magic/good");
  assert.equal((await okService.meta()).authenticated, true);
});


test("ensureDailyWorkflowForDate only restarts complete instances when restartComplete=true is explicitly opted in", async () => {
  let restarts = 0;
  const binding = {
    createBatch: async () => ({ created: [], errors: [{ code: 10405 }] }),
    get: () => ({
      async status() { return { status: "complete" }; },
      async restart() { restarts++; },
    }),
  };
  const defaultOut = await ensureDailyWorkflowForDate(binding, "2026-10-18");
  assert.deepEqual(defaultOut, { created: false, restarted: false, id: "daily-2026-10-18" });
  assert.equal(restarts, 0);

  const optedOut = await ensureDailyWorkflowForDate(binding, "2026-10-18", { restartComplete: false });
  assert.equal(optedOut.restarted, false);
  assert.equal(restarts, 0);

  const optedIn = await ensureDailyWorkflowForDate(binding, "2026-10-18", { restartComplete: true });
  assert.deepEqual(optedIn, { created: false, restarted: true, id: "daily-2026-10-18" });
  assert.equal(restarts, 1);
});

test("ensureTodayWorkflow guards terminal days (success, delivery_unknown, auth_required) and pause/unauth state before allowing complete restart", async () => {
  // For each non-actionable case, workflowEnsure must NEVER be invoked.
  const blockedCases = [
    { meta: { paused: false, authenticated: true }, day: { status: "success", result: { number: 1 } } },
    { meta: { paused: false, authenticated: true }, day: { status: "delivery_unknown", result: { number: 1 } } },
    { meta: { paused: false, authenticated: true }, day: { status: "auth_required", result: { number: 1 } } },
    { meta: { paused: true, authenticated: true }, day: { status: "email_pending", result: { number: 1 } } },
    { meta: { paused: false, authenticated: false }, day: { status: "pending" } },
  ];
  for (const tc of blockedCases) {
    let called = 0;
    const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z", {
      workflowEnsure: async () => { called++; },
    });
    await putMeta(tc.meta);
    await storage.put("state", { version: 1, days: { "2026-10-18": tc.day } });
    await service.ensureTodayWorkflow("test-guard");
    assert.equal(called, 0, `workflowEnsure must not run for ${JSON.stringify(tc)}`);
  }

  // Actionable non-terminal day -> workflowEnsure called with restartComplete: true
  const calls = [];
  const { service, storage, putMeta } = serviceAt("2026-10-18T02:00:00Z", {
    workflowEnsure: async (date, reason, opts) => { calls.push({ date, reason, opts }); },
  });
  await putMeta({ paused: false, authenticated: true });
  await storage.put("state", { version: 1, days: { "2026-10-18": { status: "email_pending", result: { number: 7 } } } });
  await service.ensureTodayWorkflow("resend-recovery");
  assert.deepEqual(calls, [{ date: "2026-10-18", reason: "resend-recovery", opts: { restartComplete: true } }]);
});

// Minimal in-memory Workflow instance simulator modeling engine lifecycle:
// `restart()` wipes step memoization (matching engine `wipeRestartState`) and
// re-runs runDailyWorkflowLoop on the real `AutomationService`.
// Minimal in-memory Workflow instance simulator modeling engine lifecycle:
// `restart()` (like the real engine) wipes state, kicks off a fresh `run()`
// asynchronously, and returns WITHOUT waiting for the whole run() to finish.
// Tests call `await instance.done()` to observe the settled outcome.
function createSimulatedWorkflowInstance(instanceId, date, getService, { advanceClock = null } = {}) {
  let status = "queued";
  const eventQueue = [];
  let runningPromise = null;

  const launch = () => {
    status = "running";
    runningPromise = runDailyWorkflowLoop(
      { instanceId, payload: { date } },
      {
        async do(_name, _cfg, fn) { return fn(); },
        async sleep() { return undefined; },
        async waitForEvent(_name, opts) {
          if (eventQueue.length > 0) {
            eventQueue.shift();
            return { type: WAKE_EVENT_TYPE };
          }
          if (advanceClock) advanceClock(opts.timeout);
          throw makeTimeoutError();
        },
      },
      () => getService(),
    ).then(() => { status = "complete"; }, () => { status = "errored"; });
  };

  return {
    start() {
      if (!runningPromise) launch();
      return runningPromise;
    },
    async done() { await runningPromise; },
    async status() { return { status }; },
    async restart() {
      launch();
      // Yield one tick to let execution begin, matching non-blocking engine restart().
      await Promise.resolve();
    },
    async sendEvent(ev) {
      eventQueue.push(ev);
    },
  };
}

test("P1 Path A: auth_required completes today's DailyWorkflow; re-login restarts the complete instance and finishes to success", async () => {
  let clock = new Date("2026-10-18T02:00:00Z");
  let sessionValid = false;
  let rollCalls = 0;
  let emailCalls = 0;
  let authAlertCalls = 0;
  let loginCalls = 0;
  const storage = new MemoryStorage();
  let restarts = 0;
  let instance = null;
  const { AuthenticationRequiredError } = await import("../src/rngdle.js");

  const binding = {
    async createBatch(opts) {
      const alreadyExists = Boolean(instance);
      if (!instance) {
        instance = createSimulatedWorkflowInstance(opts.instances[0].id, "2026-10-18", () => service, {
          advanceClock: (ms) => { clock = new Date(clock.getTime() + ms); },
        });
        instance.start();
      }
      return alreadyExists ? { created: [], errors: [{ code: 10405 }] } : { created: [{ id: opts.instances[0].id }], errors: [] };
    },
    get() {
      return {
        status: () => instance.status(),
        sendEvent: (ev) => instance.sendEvent(ev),
        restart: async () => { restarts++; await instance.restart(); },
      };
    },
  };

  const service = new AutomationService(storage, {
    ...configToEnv(fixtureConfig),
    CONTROL_PUBLIC_URL: "https://control.example.com",
    POEM_ENABLED: "false",
    RETURN_LIKES_ENABLED: "true",
  }, {
    now: () => new Date(clock),
    getRoll: async () => {
      rollCalls++;
      if (!sessionValid) throw new AuthenticationRequiredError("session expired");
      return { number: 987654, earnedEp: 50, totalEp: 100, badges: [], poem: null };
    },
    sendAuthentication: async () => { authAlertCalls++; return { messageId: "auth-alert" }; },
    fetchAchievements: async () => { throw new Error("off"); },
    sendRoll: async () => { emailCalls++; return { messageId: "roll-sent" }; },
    followAuthenticationLink: async () => { loginCalls++; sessionValid = true; },
    workflowWake: async (date, reason) => {
      await instance?.sendEvent({ type: WAKE_EVENT_TYPE, payload: { reason } });
    },
    workflowEnsure: (date, _reason, opts) => ensureDailyWorkflowForDate(binding, date, {
      restartFailed: true,
      restartComplete: opts?.restartComplete === true,
    }),
  });

  await storage.put("meta", { paused: false, authenticated: true });
  await service.schedule();
  assert.ok((await storage.getAlarm()) > 0, "pre-existing likes alarm armed before run");

  const firstEnsure = await ensureDailyWorkflowForDate(binding, "2026-10-18", { restartFailed: true, restartComplete: true });
  assert.equal(firstEnsure.created, true);
  await instance.done();
  assert.equal((await instance.status()).status, "complete");

  assert.equal((await service.day("2026-10-18")).status, "auth_required");
  assert.equal((await service.meta()).authenticated, false);
  assert.equal(await storage.getAlarm(), null, "P3: likes alarm must be cleared as soon as session is invalidated by workflow");

  clock = new Date("2026-10-18T02:10:00Z");
  await service.authenticateLink(await service.config(), "https://www.rngdle.com/magic/relogin");
  await instance.done();
  assert.equal(loginCalls, 1);
  assert.equal((await service.meta()).authenticated, true);
  assert.equal(restarts, 1, "re-login on actionable non-terminal day must restart the completed instance");
  assert.equal((await service.day("2026-10-18")).status, "success", "restarted instance drives day to success");
  assert.equal((await instance.status()).status, "complete");
  assert.equal(rollCalls, 2, "one failed roll + one successful roll");
  assert.equal(emailCalls, 1);
  assert.equal(authAlertCalls, 1);
});

test("P1 Path B: delivery_unknown completes today's DailyWorkflow; manual resend explicitly rejected back to email_pending restarts instance and retries to success", async () => {
  let clock = new Date("2026-10-18T03:00:00Z");
  let mode = "ambiguous-timeout";
  let emailCalls = 0;
  let restarts = 0;
  let instance = null;

  const storage = new MemoryStorage();
  await storage.put("meta", { paused: false, authenticated: true });
  await storage.put("state", {
    version: 1,
    days: {
      "2026-10-18": {
        status: "delivery_unknown",
        deliveryState: "unknown",
        deliveryUnknownAt: "2026-10-18T01:05:00.000Z",
        result: { number: 55555, earnedEp: 10, totalEp: 20, badges: [], poem: null },
        emailAttempts: 1,
        lastAttemptAt: "2026-10-18T01:05:00.000Z",
      },
    },
  });

  const advanceClockWithRecovery = (ms) => {
    clock = new Date(clock.getTime() + ms);
    if (mode === "explicit-reject") mode = "ok";
  };

  const binding = {
    async createBatch(opts) {
      const alreadyExists = Boolean(instance);
      if (!instance) {
        instance = createSimulatedWorkflowInstance(opts.instances[0].id, "2026-10-18", () => service, { advanceClock: advanceClockWithRecovery });
        instance.start();
      }
      return alreadyExists ? { created: [], errors: [{ code: 10405 }] } : { created: [{ id: opts.instances[0].id }], errors: [] };
    },
    get() {
      return {
        status: () => instance.status(),
        sendEvent: async () => {},
        restart: async () => { restarts++; await instance.restart(); },
      };
    },
  };

  const service = new AutomationService(storage, {
    ...configToEnv(fixtureConfig),
    CONTROL_PUBLIC_URL: "https://control.example.com",
    POEM_ENABLED: "false",
    RETURN_LIKES_ENABLED: "false",
  }, {
    now: () => new Date(clock),
    sendRoll: async () => {
      emailCalls++;
      if (mode === "ambiguous-timeout") throw Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" });
      if (mode === "explicit-reject") throw Object.assign(new Error("recipient rejected"), { code: "E_RECIPIENT_REJECTED" });
      return { messageId: "final-ok" };
    },
    fetchAchievements: async () => { throw new Error("off"); },
    workflowEnsure: (date, _reason, opts) => ensureDailyWorkflowForDate(binding, date, {
      restartFailed: true,
      restartComplete: opts?.restartComplete === true,
    }),
    workflowWake: async () => {},
  });

  // 1. DailyWorkflow runs over an already-delivery_unknown day -> finish immediately, instance completes.
  await ensureDailyWorkflowForDate(binding, "2026-10-18", { restartFailed: true, restartComplete: true });
  await instance.done();
  assert.equal((await instance.status()).status, "complete");
  assert.equal(emailCalls, 0, "automatic workflow never auto-sends a delivery_unknown day");

  const { serviceBrowserHeaders } = await import("./helpers/access-fixture.js");
  const headers = serviceBrowserHeaders({ method: "POST", origin: "https://control.example.com" });

  // 2. Manual resend with ambiguous timeout stays delivery_unknown -> NO complete instance restart.
  mode = "ambiguous-timeout";
  const resAmbiguous = await service.fetch(new Request("https://control.example.com/api/email/send", {
    method: "POST", headers, body: JSON.stringify({ type: "result", date: "2026-10-18" }),
  }));
  assert.equal(resAmbiguous.status, 502);
  assert.equal((await service.day("2026-10-18")).status, "delivery_unknown");
  assert.equal(restarts, 0, "still-terminal delivery_unknown must NOT restart completed workflow");
  assert.equal((await instance.status()).status, "complete");

  // 3. Manual resend gets explicit pre-acceptance rejection -> email_pending + retry deadline -> complete instance restarted.
  mode = "explicit-reject";
  const resRejected = await service.fetch(new Request("https://control.example.com/api/email/send", {
    method: "POST", headers, body: JSON.stringify({ type: "result", date: "2026-10-18" }),
  }));
  await instance.done();
  assert.equal(resRejected.status, 502);
  assert.equal(restarts, 1, "completed workflow must be restarted once delivery_unknown becomes non-terminal email_pending");
  assert.equal((await service.day("2026-10-18")).status, "success", "restarted workflow drove day to success without manual stage invocation");
  assert.equal((await instance.status()).status, "complete");
  assert.ok(emailCalls >= 3);
});

test("P1 Watchdog recovery: runWatchdogCron restarts a complete instance when workflowWatchdogSnapshot.ensureWorkflow is true, but never for success/delivery_unknown/paused", async () => {
  // Case 1: DO says ensureWorkflow=true (non-terminal email_pending past schedule) and instance is complete -> restart
  let restarts = 0;
  const envTrue = {
    DAILY_WORKFLOW: {
      async createBatch() { return { created: [], errors: [{ code: 10405 }] }; },
      get() {
        return {
          async status() { return { status: "complete" }; },
          async restart() { restarts++; },
        };
      },
    },
    AUTOMATION: {
      getByName() {
        return {
          async workflowWatchdogSnapshot() { return { ensureWorkflow: true, paused: false }; },
          async ensureLikesAlarm() {},
        };
      },
    },
  };
  await runWatchdogCron(envTrue, new Date("2026-10-18T03:05:00Z"));
  assert.equal(restarts, 1, "watchdog restarts complete instance when DO snapshot confirms ensureWorkflow=true");

  // Case 2: DO says ensureWorkflow=false (success, unresolved delivery_unknown, or paused) -> NEVER restart complete
  restarts = 0;
  const envFalse = structuredClone ? {
    DAILY_WORKFLOW: {
      async createBatch() { return { created: [], errors: [{ code: 10405 }] }; },
      get() {
        return {
          async status() { return { status: "complete" }; },
          async restart() { restarts++; },
        };
      },
    },
    AUTOMATION: {
      getByName() {
        return {
          async workflowWatchdogSnapshot() { return { ensureWorkflow: false, paused: false }; },
          async ensureLikesAlarm() {},
        };
      },
    },
  } : null;
  await runWatchdogCron(envFalse, new Date("2026-10-18T03:05:00Z"));
  assert.equal(restarts, 0, "watchdog must never restart a complete instance when ensureWorkflow is false");
});

test("prepareIsolatedWorkerConfig rewrites both AUTOMATION and DAILY_WORKFLOW to the isolated worker name and strips secret placeholders", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { prepareIsolatedWorkerConfig } = await import("../scripts/lib/preview-runtime.mjs");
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

test("nextReturnLikeAlarmAt schedules only likes on poll interval (min 10m) and returns null when disabled", async () => {
  const { nextReturnLikeAlarmAt } = await import("../src/cloud/schedule.js");
  const now = new Date("2026-10-18T02:00:00Z");
  const nowMs = now.getTime();
  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: false, pollMinutes: 10 } }, {}, now), null);
  assert.equal(nextReturnLikeAlarmAt({}, {}, now), null);

  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 60 } }, null, now), nowMs + 1000);
  assert.equal(nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 60 } }, { lastCheckedAt: "bad" }, now), nowMs + 1000);

  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 10 } }, { lastCheckedAt: "2026-10-18T01:40:00.000Z" }, now),
    nowMs + 1000,
  );
  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 10 } }, { lastCheckedAt: "2026-10-18T01:55:00.000Z" }, now),
    nowMs + 5 * 60_000,
  );
  assert.equal(
    nextReturnLikeAlarmAt({ likes: { enabled: true, pollMinutes: 1 } }, { lastCheckedAt: "2026-10-18T01:55:00.000Z" }, now),
    nowMs + 5 * 60_000,
  );
});
