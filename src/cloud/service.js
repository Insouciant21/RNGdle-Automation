import { INTERNAL_HEADERS } from "../access-auth.js";
import { overviewPayload, newestDay } from "../control-data.js";
import { buildAuthenticationRequiredMessage, buildRollMessage, emailConfigured, hasResultEmailReceipt, sendAuthenticationRequiredEmail, sendRollEmail, verifyEmailBinding } from "../mail.js";
import { createRngdleSession, isRngdleUrl } from "../rngdle-http.js";
import { AuthenticationRequiredError, fetchHome, followAuthenticationLink } from "../rngdle.js";
import { inspectPoem } from "../poem-http.js";
import { fetchAchievementsSummary } from "../achievements.js";
import { generatePoem } from "../poem.js";
import { isCompletedDay, isTerminalDay, utcDate, workflowRetryAt } from "../schedule.js";
import { alertErrorSummary, errorSummary, log, withLogSink } from "../logger.js";
import { workerConfig } from "./config.js";
import { nextReturnLikeAlarmAt } from "./schedule.js";
import { createCloudStore } from "./store.js";
import { defaultDayRecord, determineWorkflowStage, runWorkflowStep } from "./workflow.js";
import { createReturnLikeState, isReturnLikeState, processReturnLikes } from "../rngdle-likes.js";
import { parseInboundAuthEmail } from "../inbound-auth.js";
import { PitError, parseRestoreRequest } from "./pitr.js";
import { BOT_NOTIFICATIONS_NAME, botGatewayConfig, buildBotReport } from "./bot-notifications.js";
import { deliverResultEmail, sendDayAlert, withNotificationTimeout } from "./email-notifications.js";
import {
  SETTINGS_STORAGE_KEY,
  sanitizeStoredOverrides,
  validateOverridesObject,
  applySettingsPatch,
  settingsSnapshot,
  reconcileDayStateForSettings,
} from "../runtime-settings.js";

const EMPTY_STATE = () => ({ version: 1, days: {} });
const DAY_DATE = /^\d{4}-\d{2}-\d{2}$/;
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
function fail(message, statusCode = 400, code = undefined) { throw Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) }); }

function assertDayDate(date) {
  if (typeof date !== "string" || !DAY_DATE.test(date)) fail("Date must use YYYY-MM-DD format", 400);
}

function reconcileRowForSettings(day, previousConfig, nextConfig, date, now) {
  if (!day) return day;
  const wrapper = { version: 1, days: { [date]: structuredClone(day) } };
  if (!reconcileDayStateForSettings(wrapper, previousConfig, nextConfig, date, now)) return day;
  const next = wrapper.days[date];
  // A stage transition (e.g. poem_pending -> success when poems are
  // disabled) supersedes any in-flight lease for the old stage.
  if (next.status !== day.status && next.inFlight) delete next.inFlight;
  return next;
}

async function readJson(request, maximum = 32768) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > maximum) fail("Request body is too large", 413);
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// Resolves/rejects with `promise` or rejects after `ms`, always clearing the
// timer so completed calls never leave dangling timers behind.
async function withDeadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Workflow binding callback timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class AutomationService {
  constructor(storage, env, dependencies = {}) {
    this.storage = createCloudStore(storage);
    this.env = env;
    this.dependencies = dependencies;
    this.pending = Promise.resolve();
    this.pit = dependencies.pit ?? null;
    this.achievementPreparation = null;
  }

  async guardSnapshot() {
    if (!this.pit) return { enabled: false, active: false, unavailable: false, blocked: false, record: null };
    return this.pit.snapshot();
  }

  async assertGuardClear() {
    if (this.pit) await this.pit.assertSideEffectsAllowed();
  }

  requirePit() {
    if (!this.pit) throw new PitError("PITR management is unavailable on this service instance", 503, "pitr_guard_unavailable");
    return this.pit;
  }

  exclusive(operation) {
    const next = this.pending.then(() => this.logged(operation));
    this.pending = next.catch(() => {});
    return next;
  }

  async logged(operation) {
    const entries = [];
    return withLogSink((entry) => entries.push(entry), async () => {
      try { return await operation(); }
      finally {
        if (entries.length) await this.storage.appendLogs(entries);
      }
    });
  }

  now() { return this.dependencies.now?.() ?? new Date(); }
  async meta() {
    const meta = (await this.storage.get("meta")) ?? { paused: true };
    if (this.pit?.guardUnavailable && !meta.paused) return { ...meta, paused: true, pitrGuardPaused: true };
    return meta;
  }
  async state() { return this.storage.listDays(); }
  async day(date) { return (await this.storage.getDay(date)) ?? null; }
  async readOverrides(store = this.storage) { return sanitizeStoredOverrides(await store.get(SETTINGS_STORAGE_KEY)); }
  async baseConfig() { return workerConfig(this.env, this.storage); }
  async config() { return workerConfig(this.env, this.storage, await this.readOverrides()); }

  async settingsPayload() {
    const overrides = await this.readOverrides();
    const baseConfig = workerConfig(this.env, this.storage);
    const config = workerConfig(this.env, this.storage, overrides);
    return settingsSnapshot(config, baseConfig, overrides);
  }

  // Short storage transaction; does NOT hold `exclusive` so Settings saves are
  // never blocked behind a multi-minute AI poem generation.
  async updateSettings(patch) {
    await this.assertGuardClear();
    const { date, nextOverrides } = await this.storage.transactionSync((tx) => {
      const currentOverrides = sanitizeStoredOverrides(tx.get(SETTINGS_STORAGE_KEY));
      const next = applySettingsPatch(currentOverrides, patch);
      const previousConfig = workerConfig(this.env, this.storage, currentOverrides);
      const nextConfig = workerConfig(this.env, this.storage, next);
      const now = this.now();
      const date = utcDate(now);
      if (Object.keys(next).length) tx.put(SETTINGS_STORAGE_KEY, next);
      else tx.delete(SETTINGS_STORAGE_KEY);
      tx.updateDay(date, (currentDay) => reconcileRowForSettings(currentDay, previousConfig, nextConfig, date, now));
      return { date, nextOverrides: next };
    });
    this.wakeNotifications(date);
    try {
      await this.schedule();
    } catch (error) {
      log("error", "Settings saved but scheduling failed", { error: errorSummary(error) });
      fail("Settings were saved, but re-arming the schedule failed. Save again to retry.", 503);
    }
    await this.notifyWorkflowWake("settings-updated");
    await this.logged(async () => {
      log("info", "Control runtime settings updated", {
        updated: Object.keys(patch).filter((key) => nextOverrides[key] !== undefined),
        reset: Object.keys(patch).filter((key) => nextOverrides[key] === undefined),
      });
    });
    return this.settingsPayload();
  }

  async status() {
    const meta = await this.meta();
    if (meta.authenticated === false) return { state: "waiting", label: "Waiting for RNGdle login" };
    if (meta.paused) return { state: "idle", label: "Automation paused" };
    return { state: "authenticated", label: "Authenticated" };
  }

  // The primary DO alarm is exclusively a return-likes timer. Daily workflow stages are
  // driven by DailyWorkflow instances (readWorkflowState / runWorkflowStageStep),
  // never by DO alarms — avoiding dual-engine duplicate execution.
  async schedule() {
    const guard = await this.guardSnapshot();
    if (guard.blocked) return this.storage.deleteAlarm();
    const meta = await this.meta();
    if (meta.paused || meta.authenticated === false) return this.storage.deleteAlarm();
    let config;
    try { config = await this.config(); }
    catch { return this.storage.deleteAlarm(); }
    const at = nextReturnLikeAlarmAt(config, await this.storage.get("social"), this.now());
    if (at === null || !Number.isFinite(at)) return this.storage.deleteAlarm();
    await this.storage.setAlarm(at);
  }

  // Best-effort notification to the active DailyWorkflow instance. Never throws
  // and never blocks on a hanging Workflow binding (3s cap).
  async notifyWorkflowWake(reason) {
    const notify = this.dependencies.workflowWake;
    if (typeof notify !== "function") return;
    const date = utcDate(this.now());
    try {
      await withDeadline(Promise.resolve().then(() => notify(date, reason)), 3000);
    } catch (error) {
      log("warn", "Daily workflow wake notification failed", { reason, error: errorSummary(error) });
    }
  }

  // Best-effort ensure that today's DailyWorkflow instance exists and is running
  // when today's DO task is actionable (on resume or re-authentication) so
  // work starts immediately instead of waiting for the next
  // hourly cron watchdog (`5 * * * *` runs at minute 5 of each hour, HH:05).
  // Strictly refuses to restart a `complete` instance for days that are still
  // terminal or paused / unauthenticated.
  async ensureTodayWorkflow(reason) {
    const ensure = this.dependencies.workflowEnsure;
    if (typeof ensure !== "function") return;
    const date = utcDate(this.now());
    const meta = await this.meta();
    if (meta.paused || meta.authenticated === false) return;
    const day = await this.day(date);
    if (isTerminalDay(day)) return;
    try {
      await withDeadline(Promise.resolve().then(() => ensure(date, reason, { restartComplete: true })), 5000);
    } catch (error) {
      log("warn", "Daily workflow ensure failed", { reason, error: errorSummary(error) });
    }
  }

  async workflowWatchdogSnapshot(date) {
    assertDayDate(date);
    const guard = await this.guardSnapshot();
    if (guard.blocked) {
      return { ensureWorkflow: false, paused: true, pitrGuard: true, guardUnavailable: guard.unavailable };
    }
    const meta = await this.meta();
    const now = this.now();
    let scheduleTime = "01:00";
    try { scheduleTime = (await this.config()).schedule.time; } catch { /* default */ }
    const due = now.getTime() >= Date.parse(`${date}T${scheduleTime}:00Z`);
    const day = await this.day(date);
    const ensureWorkflow = !meta.paused && meta.authenticated !== false && due && !isTerminalDay(day);
    return { ensureWorkflow, paused: Boolean(meta.paused), pitrGuard: false };
  }

  async ensureLikesAlarm() {
    return this.schedule();
  }

  async pitrGuardActive() {
    const guard = await this.guardSnapshot();
    return Boolean(guard.blocked);
  }

  async returnLikes(config, now = this.now()) {
    if (!config.likes?.enabled) return null;
    const current = await this.storage.get("social");
    const lastChecked = Date.parse(current?.lastCheckedAt);
    const interval = (config.likes.pollMinutes ?? 60) * 60_000;
    if (Number.isFinite(lastChecked) && lastChecked + interval > now.getTime()) return null;
    const social = structuredClone(current ?? createReturnLikeState(now));
    const session = await createRngdleSession(config);
    const process = this.dependencies.processReturnLikes ?? processReturnLikes;
    try {
      const result = await process(config, social, {
        ...(this.dependencies.returnLikeDependencies ?? {}),
        session,
        now,
      });
      return result;
    } catch (error) {
      log("error", "RNGdle return-like check failed", { error: errorSummary(error) });
      return null;
    } finally {
      await this.storage.put("social", social);
    }
  }

  // Runs one due workflow stage step inside `exclusive` (serializing cookie
  // updates and side effects with magic-link login / return likes), while all
  // persistence itself goes through per-day transactions with lease checks.
  async executeDueWorkflow(date, options = {}) {
    return this.exclusive(() => this.executeDueWorkflowUnlocked(date, options));
  }

  // Internal step runner — caller MUST hold `exclusive`.
  async executeDueWorkflowUnlocked(date, options = {}) {
    await this.assertGuardClear();
    const meta = await this.meta();
    if (meta.paused || meta.authenticated === false) return { executed: false, reason: "paused-or-unauthenticated" };
    let config;
    try { config = await this.config(); }
    catch (error) {
      log("error", "Workflow skipped because configuration is invalid", { error: errorSummary(error) });
      return { executed: false, reason: "invalid-config" };
    }
    const now = this.now();
    if (utcDate(now) !== date) return { executed: false, reason: "not-today" };

    const existing = await this.day(date);
    if (isTerminalDay(existing)) {
      return { executed: false, reason: "terminal", status: existing.status, day: existing };
    }
    const deps = {
      ...this.dependencies,
      now: () => this.now(),
      options: {
        requireDue: options.requireDue !== false,
        attemptKey: options.attemptKey,
        attemptToken: options.attemptToken,
        expectedStage: options.expectedStage,
        enforceDateGuard: true,
      },
    };
    const result = await runWorkflowStep(config, this.storage, date, deps);
    if (result.status === "auth_required") {
      await this.storage.updateMeta((current) => ({ ...current, authenticated: false }));
      await this.storage.deleteAlarm();
    }
    if (result.status) this.wakeNotifications(date);
    return result;
  }

  // ---- RPC surface used by the same-Worker entry, SSR, and (in PR 6) Workflows ----

  async overviewData(config = null) {
    const resolved = config ?? await this.config();
    let botSnapshot = null;
    if (botGatewayConfig(this.env)) {
      try {
        let timer;
        try {
          botSnapshot = await Promise.race([
            this.dependencies.botOverview
              ? Promise.resolve(this.dependencies.botOverview())
              : this.env.AUTOMATION.getByName(BOT_NOTIFICATIONS_NAME).botOverview(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("bot overview timeout")), 1_500); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (botSnapshot) {
          botSnapshot = {
            boundCount: botSnapshot.boundCount ?? 0,
            byPlatform: botSnapshot.byPlatform ?? {},
            bindings: (botSnapshot.bindings ?? []).map(({ platform, boundAt, inFlight }) => ({ platform, boundAt, inFlight: Boolean(inFlight) })),
            days: botSnapshot.days && typeof botSnapshot.days === "object" ? botSnapshot.days : {},
          };
        }
      } catch {
        botSnapshot = { boundCount: 0, unavailable: true, bindings: [] };
      }
    }
    return overviewPayload(resolved, await this.status(), await this.state(), await this.storage.get("social"), this.now(), {
      botConfigured: Boolean(botGatewayConfig(this.env)),
      botSnapshot,
    });
  }

  async rpcOverview() {
    return this.overviewData();
  }

  async rpcSettings() {
    return this.settingsPayload();
  }

  async rpcLogs(options = {}) {
    const level = options?.level ?? "all";
    if (!["all", "info", "warn", "error"].includes(level)) fail("Invalid log level", 400);
    const limit = Math.max(1, Math.min(500, Number(options?.limit) || 100));
    const after = Math.max(0, Number(options?.after) || 0);
    const query = typeof options?.query === "string" ? options.query.slice(0, 200) : "";
    return { logs: await this.storage.queryLogs({ level, after, limit, query }) };
  }

  // Notification DO instances run outside `logged()` and use this narrow RPC to
  // mirror their entries into the primary `logs` table shown in Control.
  async rpcAppendLogs(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return { saved: 0 };
    if ((await this.guardSnapshot()).blocked) return { saved: 0 };
    const clean = entries.slice(0, 100).filter((entry) => entry && typeof entry === "object").map((entry) => {
      const fields = {};
      if (entry.fields && typeof entry.fields === "object" && !Array.isArray(entry.fields)) {
        for (const [key, value] of Object.entries(entry.fields).slice(0, 20)) {
          if (typeof value === "string") fields[key] = value.slice(0, 200);
          else if (value === null || typeof value === "number" || typeof value === "boolean") fields[key] = value;
        }
      }
      return {
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 40) : new Date(this.now()).toISOString(),
        level: ["info", "warn", "error"].includes(entry.level) ? entry.level : "info",
        message: String(entry.message ?? "").slice(0, 300),
        fields,
      };
    });
    if (!clean.length) return { saved: 0 };
    await this.storage.appendLogs(clean);
    return { saved: clean.length };
  }

  async rpcStatus() {
    return this.status();
  }

  wakeNotifications(date) {
    this.dependencies.notificationWake?.(date);
  }

  async notificationConfig(date, channel, { manual = false } = {}) {
    const guard = await this.guardSnapshot();
    if (guard.blocked) return null;
    if (manual) {
      const config = await this.config();
      return channel === "email" ? (emailConfigured(config) ? config : null) : config;
    }
    if ((await this.meta()).paused || utcDate(this.now()) !== date) return null;
    const config = await this.config();
    if (channel === "email") return config.notifications.emailEnabled && emailConfigured(config) ? config : null;
    return config.notifications.botEnabled ? config : null;
  }

  async prepareReport(date, config) {
    const day = await this.day(date);
    if (!day?.result || !isCompletedDay(day)) return null;
    if (day.achievements || day.achievementsCheckedAt || hasResultEmailReceipt(day) ||
        day.status === "delivery_unknown" || day.deliveryState === "unknown" || day.deliveryState === "sending") return day;
    if (this.achievementPreparation?.date === date) return this.achievementPreparation.promise;

    const promise = (async () => {
      const fetchSummary = this.dependencies.fetchAchievements ?? fetchAchievementsSummary;
      let achievements;
      try {
        achievements = await withNotificationTimeout(fetchSummary(config, { date, persistCookies: false }), 10_000);
      } catch (error) {
        log("info", "Achievement snapshot unavailable; continuing daily reports", { date, error: alertErrorSummary(error) });
      }
      if ((await this.guardSnapshot()).blocked) return null;
      return this.storage.updateDay(date, (current) => {
        if (!isCompletedDay(current) || current.result?.number !== day.result.number || current.achievementsCheckedAt) return;
        return { ...current, ...(achievements ? { achievements } : {}), achievementsCheckedAt: this.now().toISOString() };
      });
    })();
    this.achievementPreparation = { date, promise };
    try {
      return await promise;
    } finally {
      if (this.achievementPreparation?.promise === promise) this.achievementPreparation = null;
    }
  }

  async rpcBotReport(date, options = {}) {
    const manual = options?.manual === true;
    const config = await this.notificationConfig(date, "bot", { manual });
    if (!config) return null;
    const day = await this.prepareReport(date, config);
    if (!day || !await this.notificationConfig(date, "bot", { manual })) return null;
    const rolledAt = Date.parse(day.rolledAt);
    if (!Number.isFinite(rolledAt)) return null;
    const baseUrl = config.rngdle.baseUrl;
    return {
      rolledAt,
      ...buildBotReport(date, day.result, { achievements: day.achievements ?? null, baseUrl }),
    };
  }

  rpcEmailNotifications(date) {
    return this.logged(async () => {
      const config = await this.notificationConfig(date, "email");
      if (!config) return null;
      const day = await this.day(date);
      if (!day) return null;
      const deps = { ...this.dependencies, now: () => this.now() };
      if (!isCompletedDay(day)) {
        await sendDayAlert(config, this.storage, date, deps);
        return null;
      }

      if (!await this.prepareReport(date, config)) return null;
      const currentConfig = await this.notificationConfig(date, "email");
      if (!currentConfig) return null;
      const result = await deliverResultEmail(currentConfig, this.storage, date, deps);
      const alertConfig = await this.notificationConfig(date, "email");
      if (alertConfig) await sendDayAlert(alertConfig, this.storage, date, deps);
      return result.retryAt ?? null;
    });
  }

  async readWorkflowState(date) {
    assertDayDate(date);
    const guard = await this.guardSnapshot();
    if (guard.blocked) {
      const config = await this.config().catch(() => null);
      const stage = config ? determineWorkflowStage(await this.day(date), config.poem.enabled) : "rngdle";
      return this.pit.waitPlan(stage);
    }
    const meta = await this.meta();
    const config = await this.config();
    const day = await this.day(date);
    const now = this.now();
    const dayEnd = Date.parse(date) + 24 * 60 * 60 * 1000;
    let action = "execute";
    const stage = determineWorkflowStage(day, config.poem.enabled);
    let timeoutMs = 15 * 60_000;
    // Terminal or expired UTC dates must finish immediately regardless of
    // pause/auth state so a workflow instance for a past day never waits forever.
    if ((day && isTerminalDay(day)) || now.getTime() >= dayEnd || utcDate(now) !== date) { action = "finish"; }
    else if (meta.paused) { action = "wait"; }
    else if (meta.authenticated === false || day?.status === "auth_required") { action = "wait"; }
    else if (day?.inFlight && Number(day.inFlight.leaseUntil) > now.getTime()) { action = "wait"; timeoutMs = Math.max(1000, Math.min(15 * 60_000, Number(day.inFlight.leaseUntil) - now.getTime())); }
    else {
      const fromSchedule = Date.parse(`${date}T${config.schedule.time}:00Z`) - now.getTime();
      if (fromSchedule > 0) {
        action = "wait";
        timeoutMs = Math.min(15 * 60_000, fromSchedule);
      } else {
        const retryAt = Date.parse(workflowRetryAt(day) ?? "");
        if (Number.isFinite(retryAt) && retryAt > now.getTime()) {
          action = "wait";
          timeoutMs = Math.min(15 * 60_000, retryAt - now.getTime(), Math.max(1000, dayEnd - now.getTime()));
        }
      }
    }
    const poemAttempts = Math.min(5, Math.max(1, Number(config.llm?.maxAttempts) || 3));
    const modelTimeout = Number(config.llm?.timeoutMs) || 120_000;
    const stepTimeout = stage === "poem"
      ? Math.min(30 * 60_000, poemAttempts * 2 * modelTimeout + 5 * 60_000)
      : 5 * 60_000;
    return { action, stage, timeoutMs, stepTimeout };
  }

  async runWorkflowStageStep(date, stage, attemptKey) {
    assertDayDate(date);
    if (!["rngdle", "poem", "complete", "email"].includes(stage)) fail("Unknown workflow stage", 400);
    // Legacy memoized plans can still call the old email stage. It only wakes
    // the notification alarms and may finalize a ready core result.
    if (stage === "email") this.wakeNotifications(date);
    await this.executeDueWorkflow(date, { requireDue: true, attemptKey: String(attemptKey ?? ""), expectedStage: stage === "email" ? "complete" : stage });
    return this.readWorkflowState(date);
  }

  // Dedicated handler for the primary DO alarm and likes RPC. Never runs daily
  // workflow stages.
  async tickReturnLikes() {
    return this.exclusive(async () => {
      const guard = await this.guardSnapshot();
      if (guard.blocked) {
        await this.storage.deleteAlarm().catch(() => {});
        return { skipped: true, reason: guard.unavailable ? "pitr-guard-unavailable" : "pitr-guard-active" };
      }
      const meta = await this.meta();
      if (meta.paused || meta.authenticated === false) {
        await this.schedule();
        return { skipped: true };
      }
      let config;
      try {
        config = await this.config();
      } catch (error) {
        log("error", "Return-like alarm skipped due to invalid config", { error: errorSummary(error) });
        await this.storage.deleteAlarm();
        return { skipped: true };
      }
      try {
        if (config.likes?.enabled) await this.returnLikes(config, this.now());
      } finally {
        await this.schedule();
      }
      return { skipped: false };
    });
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const isAdminPath = url.pathname === "/__admin" || url.pathname.startsWith("/__admin/");
      // Durable Object fetch is reachable ONLY via the same-Worker binding from
      // src/worker.js, which already verified the Access RS256 JWT and stripped
      // any client-supplied x-rngdle-* headers before setting INTERNAL_HEADERS.
      if (isAdminPath) {
        if (request.headers.get(INTERNAL_HEADERS.kind) !== "admin") return json({ message: "Not found" }, 404);
        const action = url.pathname === "/__admin" ? "" : url.pathname.slice("/__admin/".length);
        if (action === "pitr" || action.startsWith("pitr/")) {
          return await this.exclusive(() => this.pitAdmin(request, action));
        }
        if (request.method === "POST" && (action === "pause" || action === "resume")) {
          return await this.handlePauseResume(action);
        }
        if (request.method === "GET" || action === "verify") return await this.admin(request, url, action);
        return await this.exclusive(() => this.admin(request, url, action));
      }
      // All /api/* and /preview/* requests were authenticated as a browser user
      // by src/worker.js; verify the server-set context here as defense in depth.
      this.authorizeApi(request, url);
      if (request.method === "GET" && url.pathname === "/api/status") return json(await this.status());
      // Fast short settings updates do not queue behind multi-minute poem runs.
      if (request.method === "PATCH" && url.pathname === "/api/settings") {
        return json(await this.updateSettings(await readJson(request)));
      }
      const run = () => this.api(request, url);
      if (request.method === "POST" && url.pathname === "/api/email/send") return await this.logged(run);
      return await (request.method === "GET" || request.method === "HEAD" ? run() : this.exclusive(run));
    } catch (error) {
      return json({ message: errorSummary(error), ...(error.code ? { code: error.code } : {}) }, error.statusCode ?? 400);
    } finally {
      if (request.body && !request.bodyUsed) await request.body.cancel();
    }
  }

  async handlePauseResume(action) {
    if (action === "resume") await this.assertGuardClear();
    const meta = await this.storage.updateMeta((current) => ({ ...current, paused: action === "pause" }));
    await this.schedule();
    await this.notifyWorkflowWake(action);
    if (action === "resume") {
      this.wakeNotifications(utcDate(this.now()));
      await this.ensureTodayWorkflow("resume");
    }
    await this.logged(async () => {
      log("info", meta.paused ? "Automation paused" : "Automation enabled");
    });
    return json({ paused: meta.paused, nextAlarm: await this.storage.getAlarm() });
  }

  authorizeApi(request, url) {
    if (request.headers.get(INTERNAL_HEADERS.kind) !== "browser") {
      fail("Control authentication required.", 401);
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) fail("Cross-origin Control requests are not allowed.", 403);
      const expectedCsrf = request.headers.get(INTERNAL_HEADERS.csrf);
      const suppliedCsrf = request.headers.get("x-csrf-token");
      if (!expectedCsrf || !suppliedCsrf || expectedCsrf !== suppliedCsrf) {
        fail("Invalid Control request token; reload the page to refresh your session and retry.", 403, "invalid_csrf");
      }
    }
  }

  async api(request, url) {
    if (!["GET", "HEAD"].includes(request.method)) await this.assertGuardClear();
    const route = `${request.method} ${url.pathname}`;
    const config = await this.config();
    switch (route) {
      case "GET /api/overview":
        return json(await this.overviewData(config));
      case "GET /api/settings":
        return json(await this.settingsPayload());
      case "PATCH /api/settings":
        return json(await this.updateSettings(await readJson(request)));
      case "GET /api/logs": {
        const level = url.searchParams.get("level") ?? "all";
        if (!["all", "info", "warn", "error"].includes(level)) fail("Invalid log level");
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 100));
        const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
        const query = url.searchParams.get("q") ?? "";
        return json({ logs: await this.storage.queryLogs({ level, after, limit, query }) });
      }
      case "GET /preview/email": {
        const type = url.searchParams.get("type") ?? "result";
        if (!["result", "authentication"].includes(type)) fail("Invalid email preview type");
        const selected = await this.selectedResult(url.searchParams.get("date"));
        const html = type === "authentication" ? buildAuthenticationRequiredMessage(config).html
          : selected ? buildRollMessage(config, selected.date, selected.day.result, { achievements: selected.day.achievements ?? null }).html : "<p>No roll result is available.</p>";
        return new Response(html, { status: type === "result" && !selected ? 404 : 200, headers: {
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        } });
      }
      case "POST /api/email/send": {
        const { type = "result", date = null } = await readJson(request);
        if (!["result", "authentication"].includes(type)) fail("Invalid email type");
        if (date !== null && (typeof date !== "string" || !DAY_DATE.test(date))) fail("Email date must use YYYY-MM-DD format");
        const selected = await this.selectedResult(date);
        if (type === "result" && !selected) fail("No roll result is available to send.", 404);
        if (!emailConfigured(config)) fail("Email delivery is not configured.", 503);
        await this.assertGuardClear();
        try {
          if (type === "authentication") {
            await withNotificationTimeout((this.dependencies.sendAuthentication ?? sendAuthenticationRequiredEmail)(config));
          } else {
            const result = await deliverResultEmail(config, this.storage, selected.date, {
              ...this.dependencies,
              now: () => this.now(),
              manual: true,
            });
            if (result.state === "busy") fail("A result email is already being sent.", 409);
            if (result.state !== "sent") {
              if (result.state === "retry") this.wakeNotifications(selected.date);
              throw new Error(result.error ?? "Delivery is unconfirmed");
            }
          }
          log("info", "Control email sent", { type, date: selected?.date ?? null });
          return json({ message: `${type === "result" ? "Result" : "Login required"} email sent.`, type, date: selected?.date ?? null });
        } catch (error) {
          log("error", "Control email send failed", { error: alertErrorSummary(error) });
          fail(`Email send failed: ${errorSummary(error)}`, error.statusCode ?? 502);
        }
        break;
      }
      case "POST /api/auth-link": {
        const { link } = await readJson(request);
        if (typeof link !== "string" || !link.startsWith("https://") || !isRngdleUrl(link, config.rngdle.baseUrl)) fail("Enter a valid HTTPS RNGdle magic-link URL.");
        await this.authenticateLink(config, link, "control");
        return json({ message: "RNGdle authentication verified." }, 202);
      }
      case "POST /api/achievements/refresh": {
        const body = await readJson(request);
        const requestedDate = body.date ?? null;
        if (requestedDate !== null && (typeof requestedDate !== "string" || !DAY_DATE.test(requestedDate))) {
          fail("Achievements date must use YYYY-MM-DD format");
        }
        const targetDate = requestedDate ?? newestDay(await this.state(), (day) => Boolean(day.result))?.date;
        const targetDay = targetDate ? await this.day(targetDate) : undefined;
        if (!targetDay?.result) fail("No roll result is available to attach achievements to.", 404);
        const expectedNumber = targetDay.result.number;
        const fetchSummary = this.dependencies.fetchAchievements ?? fetchAchievementsSummary;
        let summary;
        try {
          summary = await fetchSummary(config, { date: targetDate });
        } catch (error) {
          log("error", "Control achievements refresh failed", { error: errorSummary(error) });
          fail(`Achievements refresh failed: ${errorSummary(error)}`, 502);
        }
        // Write ONLY the achievement fields, and only if the roll is unchanged.
        const outcome = await this.storage.mutateDay(targetDate, (day) => {
          if (!day?.result || day.result.number !== expectedNumber) return { value: { written: false } };
          return {
            next: {
              ...day,
              achievements: summary,
              achievementsCheckedAt: summary.fetchedAt ?? this.now().toISOString(),
            },
            value: { written: true },
          };
        });
        if (!outcome.written) fail("Roll result changed while refreshing achievements; retry refresh.", 409);
        log("info", "Control achievements snapshot refreshed", { date: targetDate, newToday: summary.newlyUnlocked?.length ?? 0 });
        return json({ date: targetDate, achievements: summary });
      }
      default: return json({ message: "Not found" }, 404);
    }
  }

  async authenticateLink(config, link, source = "control") {
    await this.assertGuardClear();
    const follow = this.dependencies.followAuthenticationLink ?? followAuthenticationLink;
    await follow(await createRngdleSession(config), config, link);
    await this.storage.updateMeta((current) => ({ ...current, authenticated: true }));
    await this.storage.transactionSync((tx) => {
      const currentState = tx.get("state") ?? EMPTY_STATE();
      for (const [date, day] of Object.entries(currentState.days)) {
        if (day.status === "auth_required") {
          tx.updateDay(date, (current) => {
            const next = {
              ...current,
              status: current.result ? config.poem.enabled && !current.result.poem ? "poem_pending" : "success" : "pending",
              nextRngdleRetryAt: null,
              nextPoemRetryAt: null,
              nextEmailRetryAt: null,
              authenticationNotifiedAt: null,
            };
            for (const key of ["nextRngdleRetryAt", "nextPoemRetryAt", "nextEmailRetryAt"]) {
              if (next[key] === null) delete next[key];
            }
            return next;
          });
        }
      }
    });
    await this.schedule();
    this.wakeNotifications(utcDate(this.now()));
    await this.notifyWorkflowWake("authenticated");
    await this.ensureTodayWorkflow("authenticated");
    log("info", "RNGdle HTTP authentication completed", { source });
  }

  async processInboundEmail({ from, to, authResults = "", raw }) {
    return this.exclusive(async () => {
      const guard = await this.guardSnapshot();
      if (guard.blocked) {
        return { accepted: false, reason: "Automation is paused for PITR guard" };
      }
      let config;
      try {
        config = await this.config();
      } catch (error) {
        return { accepted: false, reason: errorSummary(error) };
      }
      const parsed = await parseInboundAuthEmail(raw, { from, to, authResults }, config);
      if (!parsed.ok) {
        log("error", "Rejected inbound auth email", { reason: parsed.reason });
        return { accepted: false, reason: parsed.reason };
      }
      const meta = await this.meta();
      if (meta.authenticated !== false) {
        const checkHome = this.dependencies.fetchHome ?? fetchHome;
        try {
          await checkHome(await createRngdleSession(config));
          log("info", "Skipped inbound auth email; existing RNGdle session is still valid");
          return { accepted: true, skipped: true };
        } catch (error) {
          if (!(error instanceof AuthenticationRequiredError)) {
            const message = errorSummary(error);
            log("error", "Inbound auth session check failed", { error: message });
            return { accepted: false, reason: message };
          }
          await this.storage.updateMeta((current) => ({ ...current, authenticated: false }));
          await this.storage.deleteAlarm();
        }
      }
      let lastError = null;
      for (const link of parsed.links) {
        try {
          await this.authenticateLink(config, link, "email");
          return { accepted: true };
        } catch (error) {
          lastError = errorSummary(error);
        }
      }
      log("error", "Inbound auth email verification failed", { error: lastError ?? "Unknown error" });
      return { accepted: false, reason: lastError ?? "Inbound auth verification failed" };
    });
  }

  async rpcLatestResultDate() {
    return (await this.selectedResult(null))?.date ?? null;
  }

  async selectedResult(date) {
    if (date) {
      const day = await this.day(date);
      return day?.result ? { date, day } : null;
    }
    return newestDay(await this.state(), (day) => Boolean(day.result));
  }

  async admin(request, url, action = url.pathname.slice("/__admin/".length)) {
    if (request.method === "GET" && action === "status") {
      const state = await this.state();
      const latest = newestDay(state);
      const pit = this.pit ? await this.pit.statusPayload() : null;
      const paused = pit?.guardActive || pit?.guardUnavailable ? true : Boolean((await this.meta()).paused);
      return json({ ...(await this.meta()), paused, days: Object.keys(state.days).length, latestDate: latest?.date ?? null,
        latestStatus: isCompletedDay(latest?.day) ? "success" : latest?.day.status ?? null,
        nextAlarm: await this.storage.getAlarm(), ...(pit ? { pitr: pit } : {}) });
    }
    if (request.method === "GET" && action === "export") {
      const { storage: _storage, ...config } = await this.config();
      const snapshot = await this.storage.readExport();
      return json({ version: 1, exportedAt: new Date().toISOString(), config,
        runtimeOverrides: sanitizeStoredOverrides(snapshot.runtimeOverridesRaw),
        state: snapshot.state, cookies: snapshot.cookies,
        social: snapshot.social,
        meta: snapshot.meta });
    }
    if (request.method !== "POST") return json({ message: "Not found" }, 404);
    if (action === "import") {
      await this.assertGuardClear();
      const data = await readJson(request, 2 * 1024 * 1024);
      if (data.version !== 1 || data.state?.version !== 1 || !data.state.days || Array.isArray(data.state.days) ||
          data.cookies?.version !== 1 || !data.cookies.cookies) fail("Unsupported backup format");
      if (data.social != null && !isReturnLikeState(data.social)) fail("Unsupported return-like state");
      let runtimeOverrides = {};
      try { runtimeOverrides = validateOverridesObject(data.runtimeOverrides); }
      catch (error) { fail(error.message); }
      try { await workerConfig(this.env, this.storage, runtimeOverrides); }
      catch (error) { fail(error.message); }
      const result = await this.storage.importIntoEmptyTarget(data, runtimeOverrides);
      log("info", "Backup imported", { days: result.days });
      return json(result);
    }
    if (action === "pause" || action === "resume") {
      return this.handlePauseResume(action);
    }
    if (action === "verify") {
      await this.assertGuardClear();
      const { type } = await readJson(request);
      const config = await this.config();
      if (type === "smtp" || type === "email-binding") {
        await verifyEmailBinding(config);
        return json({ email: true });
      }
      if (type === "rngdle") return this.exclusive(async () => {
        await this.assertGuardClear();
        try {
          const home = await (this.dependencies.fetchHome ?? fetchHome)(await createRngdleSession(config));
          await this.storage.updateMeta((current) => ({ ...current, authenticated: true }));
          return json({ authenticated: true, hasRolledToday: home.hasRolledToday, number: home.lastRoll?.number, hasPoem: Boolean(home.lastRoll?.poem) });
        } catch (error) {
          if (error.name === "AuthenticationRequiredError") {
            await this.storage.updateMeta((current) => ({ ...current, authenticated: false }));
            await this.storage.deleteAlarm();
          }
          throw error;
        }
      });
      if (type === "poem") return this.exclusive(async () => {
        await this.assertGuardClear();
        const bank = await inspectPoem(config);
        const generated = await generatePoem(config, bank);
        return json({ words: bank.wordBank.length, existingPoem: Boolean(bank.existingPoem), generated: Boolean(generated.text), model: generated.model });
      });
      if (type === "email") {
        const selected = await this.selectedResult();
        if (!selected) fail("No roll result is available", 404);
        if (!emailConfigured(config)) fail("Email delivery is not configured.", 503);
        await this.assertGuardClear();
        const info = await withNotificationTimeout(sendRollEmail(config, selected.date, selected.day.result, { achievements: selected.day.achievements ?? null }));
        return json({ sent: true, messageId: info.messageId });
      }
      fail("Unknown verification type");
    }
    return json({ message: "Not found" }, 404);
  }

  // PITR admin endpoints (`/__admin/pitr/*`), reachable ONLY from Worker after
  // Access Service Token verification (`INTERNAL_HEADERS.kind === "admin"`).
  async pitAdmin(request, action) {
    if (request.headers.get(INTERNAL_HEADERS.kind) !== "admin") {
      fail("PITR endpoints require an Access Service Token admin session", 403, "admin_required");
    }
    const pit = this.requirePit();
    const sub = action === "pitr" ? "" : action.slice("pitr/".length);

    if (sub === "bookmark") {
      if (request.method !== "GET") fail("Method not allowed for this PITR endpoint", 405, "method_not_allowed");
      return json(await pit.bookmarkPayload());
    }
    if (sub === "status") {
      if (request.method !== "GET") fail("Method not allowed for this PITR endpoint", 405, "method_not_allowed");
      return json(await pit.statusPayload());
    }
    if (request.method !== "POST") {
      fail("Method not allowed for this PITR endpoint", 405, "method_not_allowed");
    }

    if (sub === "restore" || sub === "undo") {
      const body = await readJson(request, 32 * 1024);
      const plan = parseRestoreRequest(body, { now: () => this.now(), forcedMode: sub === "undo" ? "undo" : "restore" });
      const result = await pit.performPlan(plan);
      return json(result, result.alreadyApplied ? 200 : 202);
    }
    if (sub === "clear-guard") {
      await readJson(request, 32 * 1024);
      return json(await pit.clearGuard());
    }
    fail("Unknown PITR endpoint", 404);
  }
}

export { defaultDayRecord };
