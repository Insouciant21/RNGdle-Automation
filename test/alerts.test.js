import assert from "node:assert/strict";
import test from "node:test";
import { createCloudStore } from "../src/cloud/store.js";
import { deliverResultEmail, sendDayAlert } from "../src/cloud/email-notifications.js";
import { runWorkflowStep } from "../src/cloud/workflow.js";
import { generatePoem } from "../src/poem.js";
import { buildFailureAlertMessage, sendFailureAlertEmail } from "../src/mail.js";
import { reconcileDayStateForSettings } from "../src/runtime-settings.js";
import { withLogSink } from "../src/logger.js";
import { AuthenticationRequiredError } from "../src/rngdle-http.js";
import { MemoryStorage, fixtureConfig } from "./helpers/cloud-fixture.js";

const DATE = "2026-10-18";

function setup() {
  const raw = new MemoryStorage();
  const store = createCloudStore(raw);
  const config = {
    ...fixtureConfig,
    schedule: { ...fixtureConfig.schedule, retryMinutes: 5 },
    storage: { adapter: store },
  };
  const alerts = [];
  const authAlerts = [];
  const logs = [];
  let clock = Date.parse(`${DATE}T01:00:00.000Z`);
  const now = () => new Date(clock);
  const advanceMinutes = (minutes) => { clock += minutes * 60_000; };
  const deps = (extra = {}) => ({
    now,
    sendFailureAlert: async (cfg, details) => {
      // The attempt timestamp MUST already be persisted when the binding runs.
      const persisted = await store.getDay(DATE);
      assert.ok(persisted.failureAlertAttemptedAt, "failureAlertAttemptedAt must be persisted before sending");
      alerts.push({ details, message: buildFailureAlertMessage(cfg, details) });
    },
    sendAuthentication: async () => { authAlerts.push(Date.now()); },
    ...extra,
  });
  const run = (dependencies = {}) =>
    withLogSink((entry) => logs.push(entry), () => runWorkflowStep(config, store, DATE, deps(dependencies)));
  const checkAlert = (dependencies = {}) =>
    withLogSink((entry) => logs.push(entry), () => sendDayAlert(config, store, DATE, deps(dependencies)));
  const deliver = (sendRoll) =>
    withLogSink((entry) => logs.push(entry), () => deliverResultEmail(config, store, DATE, { now, sendRoll }));
  return {
    store, config, alerts, authAlerts, logs, now, advanceMinutes, deps, run, checkAlert, deliver,
    setClock: (iso) => { clock = Date.parse(iso); },
  };
}

test("failure streak sends one deduplicated plain-text alert after 30 min and >=2 failures", async () => {
  const s = setup();
  const failRoll = (extra = {}) => s.run({
    getRoll: async () => { throw new Error("RNGdle /api/home returned HTTP 502"); },
    ...extra,
  });

  // Attempt 1 at 01:00
  const first = await failRoll();
  assert.equal(first.status, "failed");
  assert.equal(first.day.consecutiveFailures, 1);
  assert.equal(first.day.failureStage, "rngdle");
  assert.equal(first.day.firstFailureAt, `${DATE}T01:00:00.000Z`);
  await s.checkAlert();
  assert.equal(s.alerts.length, 0);

  // Attempt 2 at 01:20 — >=2 failures but <30 min elapsed since first failure
  s.advanceMinutes(20);
  const second = await failRoll();
  assert.equal(second.day.consecutiveFailures, 2);
  assert.equal(second.day.firstFailureAt, `${DATE}T01:00:00.000Z`);
  await s.checkAlert();
  assert.equal(s.alerts.length, 0);

  // Attempt 3 at 01:31 — 31 min elapsed, 3 consecutive failures: one alert
  s.advanceMinutes(11);
  const third = await failRoll();
  assert.equal(third.day.consecutiveFailures, 3);
  assert.equal(s.alerts.length, 0);
  await Promise.all([s.checkAlert(), s.checkAlert()]);
  assert.equal(s.alerts.length, 1);
  assert.ok((await s.store.getDay(DATE)).failureAlertAttemptedAt);
  const sent = s.alerts[0];
  assert.equal(sent.message.subject, "[RNGdle] Alert: rngdle failing");
  assert.deepEqual(sent.message.from, { name: "RNGdle Today", email: fixtureConfig.mail.from });
  assert.deepEqual(sent.message.to, fixtureConfig.mail.to);
  assert.equal(sent.message.html, undefined);
  assert.match(sent.message.text, /UTC date: 2026-10-18/);
  assert.match(sent.message.text, /Stage: rngdle/);
  assert.match(sent.message.text, /Consecutive failures: 3/);
  assert.match(sent.message.text, /First failure: 2026-10-18T01:00:00.000Z/);
  assert.match(sent.message.text, /Last error: RNGdle \/api\/home returned HTTP 502/);
  assert.doesNotMatch(sent.message.text, /secret|cookie/i);

  // Attempt 4 at 02:05 — same continuous streak never alerts again
  s.advanceMinutes(34);
  const fourth = await failRoll();
  assert.equal(fourth.day.consecutiveFailures, 4);
  await s.checkAlert();
  assert.equal(s.alerts.length, 1);

  // Structured Monitor event is emitted on every retryable failure
  const failureEvents = s.logs.filter((entry) => entry.fields?.event === "workflow_stage_failed");
  assert.equal(failureEvents.length, 4);
  assert.equal(failureEvents[0].level, "error");
  assert.equal(failureEvents[0].fields.retryable, true);
  assert.equal(failureEvents[0].fields.stage, "rngdle");
  assert.equal(failureEvents[0].fields.date, DATE);
});

test("alert failure or missing EMAIL binding never alters retry schedule or day status", async () => {
  const s = setup();
  const boom = async () => { throw new Error("email binding down"); };
  await s.run({ getRoll: async () => { throw new Error("LLM-less roll fail"); } });
  s.advanceMinutes(35);
  const result = await s.run({
    getRoll: async () => { throw new Error("RNGdle did not expose the generated roll before the timeout"); },
  });
  assert.equal(result.status, "failed");
  await s.checkAlert({ sendFailureAlert: boom });
  assert.equal(result.day.consecutiveFailures, 2);
  const persisted = await s.store.getDay(DATE);
  assert.equal(persisted.failureAlertAttemptedAt, `${DATE}T01:35:00.000Z`);
  assert.equal(persisted.nextRngdleRetryAt, new Date(Date.parse(`${DATE}T01:35:00.000Z`) + s.config.schedule.retryMinutes * 60_000).toISOString());
  assert.equal(s.logs.some((entry) => entry.fields?.event === "workflow_failure_alert_error"), true);

  // Default sender with no EMAIL binding (unit test config without env.EMAIL) is also non-fatal.
  const s2 = setup();
  const rollFail = async () => { throw new Error("RNGdle HTTP request failed or timed out"); };
  await runWorkflowStep(s2.config, s2.store, DATE, { now: s2.now, getRoll: rollFail });
  s2.advanceMinutes(40);
  const out = await runWorkflowStep(s2.config, s2.store, DATE, { now: s2.now, getRoll: rollFail });
  assert.equal(out.status, "failed");
  await sendDayAlert(s2.config, s2.store, DATE, { now: s2.now });
  assert.ok((await s2.store.getDay(DATE)).failureAlertAttemptedAt);
});

test("sendFailureAlertEmail delivers via config.mail.send when provided", async () => {
  const sent = [];
  const config = { ...fixtureConfig, mail: { ...fixtureConfig.mail, send: async (m) => { sent.push(m); return { messageId: "m1" }; } } };
  const info = await sendFailureAlertEmail(config, {
    date: DATE, stage: "poem", consecutiveFailures: 4,
    firstFailureAt: `${DATE}T01:00:00Z`, lastError: "LLM request failed (HTTP 503); check model ID and Workers AI availability",
  });
  assert.deepEqual(info, { messageId: "m1" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "[RNGdle] Alert: poem failing");
});

test("stage progression, auth_required, delivery_unknown, and settings reconciliation reset streaks", async () => {
  // 1) rngdle fails twice, then succeeds -> streak cleared; poem failure starts a fresh poem streak.
  const s = setup();
  let failRoll = true;
  const rollDep = async () => {
    if (failRoll) throw new Error("RNGdle /api/home returned HTTP 502");
    return { number: 4242, badges: [], earnedEp: 1, totalEp: 10 };
  };
  await s.run({ getRoll: rollDep });
  s.advanceMinutes(35);
  await s.run({ getRoll: rollDep });
  s.advanceMinutes(35);
  // The background alert checks the streak independently.
  await s.run({ getRoll: rollDep });
  await s.checkAlert();
  assert.equal(s.alerts.length, 1);

  // Another full day seed to test stage change without prior alert:
  const t = setup();
  const poemFail = async () => { throw new Error("Workers AI stream returned an error event"); };
  failRoll = false;
  await t.run({ getRoll: async () => { throw new Error("RNGdle /api/home returned HTTP 503"); } });
  t.advanceMinutes(35);
  // Switch roll dependency to succeed -> roll stage success clears streak
  const rolled = await t.run({ getRoll: async () => ({ number: 77, badges: [], earnedEp: 1, totalEp: 10 }) });
  assert.equal(rolled.day.failureStage, undefined);
  assert.equal(rolled.day.consecutiveFailures, undefined);

  await t.run({ composePoem: poemFail });
  let day = await t.store.getDay(DATE);
  assert.equal(day.failureStage, "poem");
  assert.equal(day.consecutiveFailures, 1);
  assert.equal(day.firstFailureAt, `${DATE}T01:35:00.000Z`);
  assert.equal(t.alerts.length, 0);

  // Auth failure clears poem streak and logs workflow_auth_required with retryable=false
  t.advanceMinutes(20);
  await t.run({ composePoem: async () => { throw new AuthenticationRequiredError(); } });
  day = await t.store.getDay(DATE);
  assert.equal(day.status, "auth_required");
  assert.equal(day.failureStage, undefined);
  assert.equal(day.consecutiveFailures, undefined);
  const authEvents = t.logs.filter((entry) => entry.fields?.event === "workflow_auth_required");
  assert.equal(authEvents.length, 1);
  assert.equal(authEvents[0].fields.retryable, false);
  assert.equal(t.alerts.length, 0);

  // 2) Poem disabled in Settings while poem_pending completes the core day and clears the poem streak.
  const u = setup();
  await u.store.updateDay(DATE, () => ({
    status: "poem_pending",
    result: { number: 99, badges: [], earnedEp: 1 },
    failureStage: "poem",
    firstFailureAt: `${DATE}T01:00:00.000Z`,
    consecutiveFailures: 5,
    failureAlertAttemptedAt: null,
    poemAttempts: 5,
  }));
  const prevConfig = { ...fixtureConfig, poem: { ...fixtureConfig.poem, enabled: true } };
  const nextConfig = { ...fixtureConfig, poem: { ...fixtureConfig.poem, enabled: false } };
  const state = { days: { [DATE]: await u.store.getDay(DATE) } };
  assert.equal(reconcileDayStateForSettings(state, prevConfig, nextConfig, DATE, u.now()), true);
  assert.equal(state.days[DATE].status, "success");
  assert.equal(state.days[DATE].failureStage, undefined);
  assert.equal(state.days[DATE].consecutiveFailures, undefined);
  assert.equal(state.days[DATE].failureAlertAttemptedAt, undefined);

  // 3) Explicit email rejection is retryable workflow_stage_failed and tracks streak;
  //    ambiguous failure is workflow_delivery_unknown with retryable=false and clears streak.
  const v = setup();
  await v.store.updateDay(DATE, () => ({ status: "email_pending", result: { number: 12, badges: [], earnedEp: 5 } }));
  const rejected = await v.deliver(async () => { throw Object.assign(new Error("E_VALIDATION_ERROR"), { code: "E_VALIDATION_ERROR" }); });
  assert.equal(rejected.state, "retry");
  const failedEmailDay = await v.store.getDay(DATE);
  assert.equal(failedEmailDay.status, "success");
  assert.equal(failedEmailDay.failureStage, undefined);
  assert.equal(failedEmailDay.emailFailure.consecutiveFailures, 1);
  assert.ok(v.logs.some((e) => e.fields?.event === "workflow_stage_failed" && e.fields.stage === "email" && e.fields.retryable === true));

  v.advanceMinutes(40);
  const ambiguous = await v.deliver(async () => { throw Object.assign(new Error("E_INTERNAL_SERVER_ERROR"), { code: "E_INTERNAL_SERVER_ERROR" }); });
  assert.equal(ambiguous.state, "unknown");
  assert.equal((await v.store.getDay(DATE)).emailFailure, undefined);
  assert.ok(v.logs.some((e) => e.fields?.event === "workflow_delivery_unknown" && e.fields.retryable === false));

  // 4) Leftover `sending` interrupted attempt transitions to delivery_unknown and logs the Monitor event.
  const w = setup();
  await w.store.updateDay(DATE, () => ({
    status: "email_pending",
    deliveryState: "sending",
    result: { number: 12, badges: [], earnedEp: 5 },
    failureStage: "email",
    firstFailureAt: `${DATE}T00:30:00.000Z`,
    consecutiveFailures: 3,
  }));
  const interrupted = await w.deliver(async () => assert.fail("must not resend"));
  const interruptedDay = await w.store.getDay(DATE);
  assert.equal(interrupted.state, "unknown");
  assert.equal(interruptedDay.status, "success");
  assert.equal(interruptedDay.failureStage, undefined);
  assert.equal(interruptedDay.emailFailure, undefined);
  assert.ok(w.logs.some((e) => e.fields?.event === "workflow_delivery_unknown" && e.fields.retryable === false));
});

test("poem stage end-to-end: model-generated review.problems never reach workflow_stage_failed or alert email", async () => {
  const sentinel = `${"SENTINEL_BEARER"}_${"TOKEN_NEVER_LEAK"}_998877`;
  const fakeECode = ["E_", "99887766", "ZZ"].join("");
  const s = setup();
  await s.store.updateDay(DATE, () => ({
    status: "poem_pending",
    result: { number: 31415, earnedEp: 42, totalEp: 100, badges: [{ id: "M", label: "Mountain", description: "peak" }] },
  }));

  const wordBank = [
    { id: "M_0", word: "mountain", variants: [], badgeId: "M", category: "word" },
    { id: "P_0", word: ".", variants: [], badgeId: "P", category: "punct" },
  ];
  const ai = {
    run: async (_model, inputs) => {
      const reviewing = inputs.messages[0].content.includes("strict English poetry editor");
      const payload = reviewing
        ? { understandable: true, naturalEnglish: false, coherentImage: true, meaning: "x", problems: [`Authorization: Bearer ${sentinel}\rCookie: session=${fakeECode} ${"pad ".repeat(150)}`] }
        : { words: ["mountain", "."] };
      return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(payload) } }] };
    },
  };
  const config = {
    ...s.config,
    poem: { enabled: true, retryMinutes: 5 },
    llm: { ...s.config.llm, ai, maxAttempts: 1 },
  };

  const runPoem = () => withLogSink((entry) => s.logs.push(entry), () => runWorkflowStep(config, s.store, DATE, s.deps({
    composePoem: (cfg) => generatePoem(cfg, { number: 31415, badges: [], wordBank }),
  })));

  const first = await runPoem();
  assert.equal(first.executed, true);
  assert.equal(first.status, "poem_pending");
  s.advanceMinutes(35);
  await runPoem();
  await s.checkAlert();
  assert.equal(s.alerts.length, 1);
  const serializedLogs = JSON.stringify(s.logs.filter((e) => e.fields?.event === "workflow_stage_failed"));
  assert.doesNotMatch(serializedLogs, new RegExp(sentinel));
  assert.doesNotMatch(serializedLogs, /E_99887766/);
  assert.doesNotMatch(JSON.stringify(s.alerts), new RegExp(sentinel));
  assert.doesNotMatch(JSON.stringify(s.alerts), /E_99887766/);
  const failureFields = s.logs.filter((e) => e.fields?.event === "workflow_stage_failed").at(-1).fields;
  assert.equal(failureFields.error, "LLM poem validation failed after 1 attempts");
  assert.match(s.alerts[0].message.text, /Last error: LLM poem validation failed after 1 attempts/);
});
