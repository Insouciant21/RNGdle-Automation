import crypto from "node:crypto";
import { createControlAuth, isControlPasswordConfigured, parseCookies, sessionCookie, expiredSessionCookie } from "../control-auth.js";
import { overviewPayload, newestDay } from "../control-data.js";
import { buildAuthenticationRequiredMessage, buildRollMessage, sendAuthenticationRequiredEmail, sendRollEmail, verifyEmailBinding } from "../mail.js";
import { createRngdleSession, isRngdleUrl } from "../rngdle-http.js";
import { AuthenticationRequiredError, fetchHome, followAuthenticationLink } from "../rngdle.js";
import { inspectPoem } from "../poem-http.js";
import { fetchAchievementsSummary } from "../achievements.js";
import { generatePoem } from "../poem.js";
import { utcDate, isWorkflowDue, workflowRetryAt } from "../schedule.js";
import { errorSummary, log, withLogSink } from "../logger.js";
import { workerConfig } from "./config.js";
import { nextWake } from "./schedule.js";
import { createCloudStore } from "./store.js";
import { defaultDayRecord, determineWorkflowStage, notifyAuthenticationRequired, runWorkflowStep, isTerminalDay } from "./workflow.js";
import { createReturnLikeState, isReturnLikeState, processReturnLikes } from "../rngdle-likes.js";
import { parseInboundAuthEmail } from "../inbound-auth.js";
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
function fail(message, statusCode = 400) { throw Object.assign(new Error(message), { statusCode }); }

function assertDayDate(date) {
  if (typeof date !== "string" || !DAY_DATE.test(date)) fail("Date must use YYYY-MM-DD format", 400);
}

function reconcileRowForSettings(day, previousConfig, nextConfig, date, now) {
  if (!day) return day;
  const wrapper = { version: 1, days: { [date]: structuredClone(day) } };
  if (!reconcileDayStateForSettings(wrapper, previousConfig, nextConfig, date, now)) return day;
  const next = wrapper.days[date];
  // A stage transition (e.g. poem_pending -> email_pending when poems are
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

export class AutomationService {
  constructor(storage, env, dependencies = {}) {
    this.storage = createCloudStore(storage);
    this.env = env;
    this.dependencies = dependencies;
    this.pending = Promise.resolve();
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
  async meta() { return (await this.storage.get("meta")) ?? { paused: true }; }
  async state() { return this.storage.listDays(); }
  async day(date) { return (await this.storage.getDay(date)) ?? null; }
  async readOverrides(store = this.storage) { return sanitizeStoredOverrides(await store.get(SETTINGS_STORAGE_KEY)); }
  async baseConfig() { return workerConfig(this.env, this.storage); }
  async config() { return workerConfig(this.env, this.storage, await this.readOverrides()); }

  async settingsPayload() {
    const overrides = await this.readOverrides();
    const [baseConfig, config] = await Promise.all([
      workerConfig(this.env, this.storage),
      workerConfig(this.env, this.storage, overrides),
    ]);
    return settingsSnapshot(config, baseConfig, overrides);
  }

  // Short storage transaction; does NOT hold `exclusive` so Settings saves are
  // never blocked behind a multi-minute AI poem generation.
  async updateSettings(patch) {
    const currentOverrides = await this.readOverrides();
    const nextOverrides = applySettingsPatch(currentOverrides, patch);
    const previousConfig = await workerConfig(this.env, this.storage, currentOverrides);
    const nextConfig = await workerConfig(this.env, this.storage, nextOverrides);
    const now = this.now();
    const date = utcDate(now);

    await this.storage.transactionSync((tx) => {
      if (Object.keys(nextOverrides).length) tx.put(SETTINGS_STORAGE_KEY, nextOverrides);
      else tx.delete(SETTINGS_STORAGE_KEY);
      tx.updateDay(date, (currentDay) => reconcileRowForSettings(currentDay, previousConfig, nextConfig, date, now));
    });
    try {
      await this.schedule();
    } catch (error) {
      log("error", "Settings saved but scheduling failed", { error: errorSummary(error) });
      fail("Settings were saved, but re-arming the schedule failed. Save again to retry.", 503);
    }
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
    if (!isControlPasswordConfigured(this.env.CONTROL_PASSWORD)) {
      return { state: "idle", label: "Waiting for CONTROL_PASSWORD secret" };
    }
    if (meta.paused) return { state: "idle", label: "Automation paused" };
    return { state: "authenticated", label: "Authenticated" };
  }

  async schedule() {
    const meta = await this.meta();
    if (meta.paused || meta.authenticated === false) return this.storage.deleteAlarm();
    let config;
    try { config = await this.config(); }
    catch { return this.storage.deleteAlarm(); }
    const at = nextWake(config, await this.state(), this.now(), await this.storage.get("social"));
    await this.storage.setAlarm(at);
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
      await notifyAuthenticationRequired(config, this.storage, date, deps);
    }
    return result;
  }

  async tick() {
    return this.exclusive(async () => {
      const meta = await this.meta();
      if (meta.paused || meta.authenticated === false) { await this.schedule(); return; }
      const config = await this.config();
      const now = this.now();
      const date = utcDate(now);
      const day = await this.day(date);
      try {
        if (!isTerminalDay(day) && isWorkflowDue({ now, dayState: day ?? undefined, scheduleTime: config.schedule.time })) {
          // Arm recovery before I/O; an eviction must never erase the next wake.
          await this.storage.setAlarm(Date.now() + 10 * 60000);
          await this.executeDueWorkflowUnlocked(date, { requireDue: true });
        }
        // Re-read pause and likes settings AFTER any stage I/O so a mid-run pause
        // or likes-disable setting takes effect before starting return likes.
        const postMeta = await this.meta();
        if (!postMeta.paused && postMeta.authenticated !== false) {
          const freshConfig = await this.config();
          if (freshConfig.likes?.enabled) await this.returnLikes(freshConfig, this.now());
        }
      } finally { await this.schedule(); }
    });
  }

  // ---- RPC surface used by the same-Worker entry, SSR, and (in PR 6) Workflows ----

  async rpcOverview() {
    const config = await this.config();
    return overviewPayload(config, await this.status(), await this.state(), await this.storage.get("social"));
  }

  async rpcSettings() {
    return this.settingsPayload();
  }

  async rpcLogs(options = {}) {
    const level = options?.level ?? "all";
    if (!["all", "info", "error"].includes(level)) fail("Invalid log level", 400);
    const limit = Math.max(1, Math.min(500, Number(options?.limit) || 100));
    const after = Math.max(0, Number(options?.after) || 0);
    const query = typeof options?.query === "string" ? options.query.slice(0, 200) : "";
    return { logs: await this.storage.queryLogs({ level, after, limit, query }) };
  }

  async rpcStatus() {
    return this.status();
  }

  async rpcControlSession(cookieHeader) {
    const meta = await this.meta();
    if (!isControlPasswordConfigured(this.env.CONTROL_PASSWORD)) return { authenticated: false, configured: false };
    const request = new Request("https://localhost/api/auth/session", { headers: cookieHeader ? { cookie: cookieHeader } : {} });
    void meta;
    const response = await this.fetch(request);
    return response.ok ? response.json() : { authenticated: false, configured: true };
  }

  async readWorkflowState(date) {
    assertDayDate(date);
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
      : stage === "email" ? 5 * 60_000 : 5 * 60_000;
    return { action, stage, timeoutMs, stepTimeout };
  }

  async runWorkflowStageStep(date, stage, attemptKey) {
    assertDayDate(date);
    if (!["rngdle", "poem", "email"].includes(stage)) fail("Unknown workflow stage", 400);
    await this.executeDueWorkflow(date, { requireDue: true, attemptKey: String(attemptKey ?? ""), expectedStage: stage });
    return this.readWorkflowState(date);
  }

  async tickReturnLikes() {
    return this.exclusive(async () => {
      const meta = await this.meta();
      if (meta.paused || meta.authenticated === false) return { skipped: true };
      const config = await this.config();
      await this.returnLikes(config, this.now());
      await this.schedule();
      return { skipped: false };
    });
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/__admin/")) {
        const expected = this.env.ADMIN_TOKEN;
        const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (!expected || supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
          return json({ message: "Not found" }, 404);
        }
        // Pause/resume are short control-plane writes and stay responsive while
        // a long stage is running; status/export are read-only; other admin
        // operations (import, verify, manual mail) share the side-effect queue.
        const action = url.pathname.slice("/__admin/".length);
        if (request.method === "POST" && (action === "pause" || action === "resume")) {
          return await this.handlePauseResume(action);
        }
        if (request.method === "GET") return await this.admin(request, url);
        return await this.exclusive(() => this.admin(request, url));
      }
      if (request.method === "GET" && url.pathname === "/api/status") return json(await this.status());
      // Fast short settings updates do not queue behind multi-minute poem runs.
      if (request.method === "PATCH" && url.pathname === "/api/settings") {
        await this.authorizeApi(request, url);
        return json(await this.updateSettings(await readJson(request)));
      }
      const run = () => this.api(request, url);
      return await (request.method === "GET" || request.method === "HEAD" ? run() : this.exclusive(run));
    } catch (error) {
      return json({ message: errorSummary(error) }, error.statusCode ?? 400);
    } finally {
      if (request.body && !request.bodyUsed) await request.body.cancel();
    }
  }

  async handlePauseResume(action) {
    if (!isControlPasswordConfigured(this.env.CONTROL_PASSWORD) && action === "resume") {
      fail("Set CONTROL_PASSWORD as a Worker secret before enabling automation", 409);
    }
    const meta = await this.storage.updateMeta((current) => ({ ...current, paused: action === "pause" }));
    await this.schedule();
    await this.logged(async () => {
      log("info", meta.paused ? "Automation paused" : "Automation enabled");
    });
    return json({ paused: meta.paused, nextAlarm: await this.storage.getAlarm() });
  }

  async authorizeApi(request, url) {
    const configured = isControlPasswordConfigured(this.env.CONTROL_PASSWORD);
    if (!configured) fail("Set CONTROL_PASSWORD as a Worker secret (8–512 characters)", 503);
    const config = await this.config();
    const auth = await createControlAuth({ password: this.env.CONTROL_PASSWORD, storage: this.storage, sessionDays: config.control.sessionDays });
    const token = parseCookies(request).rngdle_control_session;
    const session = await auth.session(token);
    if (!session) fail("Control authentication required.", 401);
    if (!["GET", "HEAD"].includes(request.method)) {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) fail("Cross-origin Control requests are not allowed.", 403);
      if (request.headers.get("x-csrf-token") !== session.csrfToken) fail("Invalid Control request token.", 403);
    }
    return { session, config, auth, token };
  }

  async api(request, url) {
    const route = `${request.method} ${url.pathname}`;
    const publicRoute = ["GET /api/auth/session", "POST /api/auth/login"].includes(route);
    let auth, token, session, config;
    if (!publicRoute) {
      ({ auth, token, session, config } = await this.authorizeApi(request, url));
    } else {
      const configured = isControlPasswordConfigured(this.env.CONTROL_PASSWORD);
      if (!configured) {
        if (url.pathname === "/api/auth/session") return json({ authenticated: false, configured: false });
        fail("Set CONTROL_PASSWORD as a Worker secret (8–512 characters)", 503);
      }
      config = await this.config();
      if (!["GET", "HEAD"].includes(request.method)) {
        const origin = request.headers.get("origin");
        if (origin && origin !== url.origin) fail("Cross-origin Control requests are not allowed.", 403);
      }
      auth = await createControlAuth({ password: this.env.CONTROL_PASSWORD, storage: this.storage, sessionDays: config.control.sessionDays });
      token = parseCookies(request).rngdle_control_session;
      session = await auth.session(token);
    }
    switch (route) {
      case "GET /api/auth/session":
        return json(session ? { authenticated: true, configured: true, ...session } : { authenticated: false, configured: true });
      case "POST /api/auth/login": {
        const { password } = await readJson(request);
        try {
          const result = await auth.login(password, request.headers.get("cf-connecting-ip") ?? "local");
          return json({ authenticated: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt }, 200,
            { "Set-Cookie": sessionCookie(result.token, result.maxAgeSeconds) });
        } catch (error) { return json({ message: errorSummary(error) }, error.message.startsWith("Too many") ? 429 : 401); }
      }
      case "POST /api/auth/logout":
        await auth.logout(token);
        return json({ authenticated: false }, 200, { "Set-Cookie": expiredSessionCookie() });
      case "GET /api/overview":
        return json(overviewPayload(config, await this.status(), await this.state(), await this.storage.get("social")));
      case "GET /api/settings":
        return json(await this.settingsPayload());
      case "PATCH /api/settings":
        return json(await this.updateSettings(await readJson(request)));
      case "GET /api/logs": {
        const level = url.searchParams.get("level") ?? "all";
        if (!["all", "info", "error"].includes(level)) fail("Invalid log level");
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
        try {
          if (type === "authentication") {
            await (this.dependencies.sendAuthentication ?? sendAuthenticationRequiredEmail)(config);
          } else if (selected.day.status === "delivery_unknown") {
            // Operator explicitly requested a resend after reviewing an
            // uncertain delivery: route through the tracked forceEmail path so
            // emailSentAt / messageId / status reflect the outcome atomically.
            const result = await runWorkflowStep(config, this.storage, selected.date, {
              ...this.dependencies,
              now: () => this.now(),
              options: { requireDue: false, forceEmail: true },
            });
            if (result.status !== "success") {
              fail(`Email send failed: ${result.day?.lastError ?? "delivery still uncertain"}`, 502);
            }
            log("info", "Control manually verified resend completed", { date: selected.date });
            return json({ message: "Result email sent.", type, date: selected.date });
          } else {
            await (this.dependencies.sendRoll ?? sendRollEmail)(config, selected.date, selected.day.result, { achievements: selected.day.achievements ?? null });
          }
          log("info", "Control email sent", { type, date: selected?.date ?? null });
          return json({ message: `${type === "result" ? "Result" : "Login required"} email sent.`, type, date: selected?.date ?? null });
        } catch (error) { log("error", "Control email send failed", { error: errorSummary(error) }); fail(`Email send failed: ${errorSummary(error)}`, 502); }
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
              status: current.result ? config.poem.enabled && !current.result.poem ? "poem_pending" : "email_pending" : "pending",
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
    log("info", "RNGdle HTTP authentication completed", { source });
  }

  async processInboundEmail({ from, to, authResults = "", raw }) {
    return this.exclusive(async () => {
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

  async selectedResult(date) {
    if (date) {
      const day = await this.day(date);
      return day?.result ? { date, day } : null;
    }
    return newestDay(await this.state(), (day) => Boolean(day.result));
  }

  async admin(request, url) {
    const action = url.pathname.slice("/__admin/".length);
    if (request.method === "GET" && action === "status") {
      const state = await this.state();
      const latest = newestDay(state);
      return json({ ...await this.meta(), days: Object.keys(state.days).length, latestDate: latest?.date ?? null,
        latestStatus: latest?.day.status ?? null, nextAlarm: await this.storage.getAlarm(), configured: isControlPasswordConfigured(this.env.CONTROL_PASSWORD) });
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
      const { type } = await readJson(request);
      const config = await this.config();
      if (type === "smtp" || type === "email-binding") {
        await verifyEmailBinding(config);
        return json({ email: true });
      }
      if (type === "rngdle") {
        try {
          const home = await fetchHome(await createRngdleSession(config));
          await this.storage.updateMeta((current) => ({ ...current, authenticated: true }));
          return json({ authenticated: true, hasRolledToday: home.hasRolledToday, number: home.lastRoll?.number, hasPoem: Boolean(home.lastRoll?.poem) });
        } catch (error) {
          if (error.name === "AuthenticationRequiredError") await this.storage.updateMeta((current) => ({ ...current, authenticated: false }));
          throw error;
        }
      }
      if (type === "poem") {
        const bank = await inspectPoem(config);
        const generated = await generatePoem(config, bank);
        return json({ words: bank.wordBank.length, existingPoem: Boolean(bank.existingPoem), generated: Boolean(generated.text), model: generated.model });
      }
      if (type === "email") {
        const selected = await this.selectedResult();
        if (!selected) fail("No roll result is available", 404);
        const info = await sendRollEmail(config, selected.date, selected.day.result, { achievements: selected.day.achievements ?? null });
        return json({ sent: true, messageId: info.messageId });
      }
      fail("Unknown verification type");
    }
    return json({ message: "Not found" }, 404);
  }
}

export { defaultDayRecord };
