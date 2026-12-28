import crypto from "node:crypto";
import { createControlAuth, isControlPasswordConfigured, parseCookies, sessionCookie, expiredSessionCookie } from "../control-auth.js";
import { overviewPayload, newestDay } from "../control-data.js";
import { buildAuthenticationRequiredMessage, buildRollMessage, sendAuthenticationRequiredEmail, sendRollEmail, verifyEmailBinding } from "../mail.js";
import { createRngdleSession, isRngdleUrl } from "../rngdle-http.js";
import { AuthenticationRequiredError, fetchHome, followAuthenticationLink } from "../rngdle.js";
import { inspectPoem } from "../poem-http.js";
import { fetchAchievementsSummary } from "../achievements.js";
import { generatePoem } from "../poem.js";
import { utcDate, isWorkflowDue } from "../schedule.js";
import { errorSummary, log, withLogSink } from "../logger.js";
import { workerConfig } from "./config.js";
import { nextWake } from "./schedule.js";
import { createCloudStore } from "./store.js";
import { advanceWorkflow } from "./workflow.js";
import { createReturnLikeState, isReturnLikeState, processReturnLikes } from "../rngdle-likes.js";
import { parseInboundAuthEmail } from "../inbound-auth.js";
import {
  SETTINGS_STORAGE_KEY,
  RUNTIME_SETTING_SPECS,
  sanitizeStoredOverrides,
  validateOverridesObject,
  applySettingsPatch,
  settingsSnapshot,
  reconcileDayStateForSettings,
} from "../runtime-settings.js";

const EMPTY_STATE = () => ({ version: 1, days: {} });
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
function fail(message, statusCode = 400) { throw Object.assign(new Error(message), { statusCode }); }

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

  async meta() { return await this.storage.get("meta") ?? { paused: true }; }
  async state() { return await this.storage.get("state") ?? EMPTY_STATE(); }
  async readOverrides(store = this.storage) { return sanitizeStoredOverrides(await store.get(SETTINGS_STORAGE_KEY)); }
  async baseConfig() { return workerConfig(this.env, this.storage); }
  async config() { return workerConfig(this.env, this.storage, await this.readOverrides()); }
  async hasConfig() { try { await this.config(); return true; } catch { return false; } }

  async settingsPayload() {
    const overrides = await this.readOverrides();
    const baseConfig = await this.baseConfig();
    const config = await workerConfig(this.env, this.storage, overrides);
    return settingsSnapshot(config, baseConfig, overrides);
  }

  async updateSettings(patch) {
    const currentOverrides = await this.readOverrides();
    const nextOverrides = applySettingsPatch(currentOverrides, patch);
    // Validate the candidate configuration before persisting anything so an
    // invalid combination can never lock the Control console.
    const previousConfig = await this.config();
    const nextConfig = await workerConfig(this.env, this.storage, nextOverrides);
    const now = this.dependencies.now?.() ?? new Date();
    const date = utcDate(now);

    await this.storage.transaction(async (tx) => {
      if (Object.keys(nextOverrides).length) await tx.put(SETTINGS_STORAGE_KEY, nextOverrides);
      else await tx.delete(SETTINGS_STORAGE_KEY);
      const state = await tx.get("state");
      if (state && reconcileDayStateForSettings(state, previousConfig, nextConfig, date, now)) {
        await tx.put("state", state);
      }
    });
    try {
      await this.schedule();
    } catch (error) {
      log("error", "Settings saved but scheduling failed", { error: errorSummary(error) });
      fail("Settings were saved, but re-arming the schedule failed. Save again to retry.", 503);
    }
    log("info", "Control runtime settings updated", {
      updated: Object.keys(patch).filter((key) => nextOverrides[key] !== undefined),
      reset: Object.keys(patch).filter((key) => nextOverrides[key] === undefined),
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
    if (meta.paused || meta.authenticated === false || !(await this.hasConfig())) return this.storage.deleteAlarm();
    const at = nextWake(await this.config(), await this.state(), this.dependencies.now?.() ?? new Date(), await this.storage.get("social"));
    await this.storage.setAlarm(at);
  }

  async returnLikes(config, now = new Date()) {
    if (!config.likes?.enabled) return null;
    const current = await this.storage.get("social");
    const lastChecked = Date.parse(current?.lastCheckedAt);
    const interval = (config.likes.pollMinutes ?? 60) * 60_000;
    if (Number.isFinite(lastChecked) && lastChecked + interval > now.getTime()) return null;
    const social = current ?? createReturnLikeState(now);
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

  async tick() {
    return this.exclusive(async () => {
      const meta = await this.meta();
      if (meta.paused || meta.authenticated === false) return;
      const config = await this.config();
      const now = this.dependencies.now?.() ?? new Date();
      const date = utcDate(now);
      const state = await this.state();
      try {
        if (isWorkflowDue({ now, dayState: state.days[date], scheduleTime: config.schedule.time })) {
          // Arm recovery before I/O; an eviction must never erase the next wake.
          await this.storage.setAlarm(Date.now() + 10 * 60000);
          await advanceWorkflow(config, state, date, this.dependencies);
          if (state.days[date]?.status === "auth_required") {
            meta.authenticated = false;
            await this.storage.put("meta", meta);
          }
        }
        if (meta.authenticated !== false) await this.returnLikes(config, now);
      } finally { await this.schedule(); }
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
        return await this.exclusive(() => this.admin(request, url));
      }
      if (request.method === "GET" && url.pathname === "/api/status") return json(await this.status());
      const run = () => this.api(request, url);
      return await (request.method === "GET" || request.method === "HEAD" ? run() : this.exclusive(run));
    } catch (error) {
      return json({ message: errorSummary(error) }, error.statusCode ?? 400);
    } finally {
      if (request.body && !request.bodyUsed) await request.body.cancel();
    }
  }

  async api(request, url) {
    const configured = isControlPasswordConfigured(this.env.CONTROL_PASSWORD);
    if (!configured) {
      if (url.pathname === "/api/auth/session") return json({ authenticated: false, configured: false });
      fail("Set CONTROL_PASSWORD as a Worker secret (8–512 characters)", 503);
    }
    const config = await this.config();
    const auth = await createControlAuth({ password: this.env.CONTROL_PASSWORD, storage: this.storage, sessionDays: config.control.sessionDays });
    const token = parseCookies(request).rngdle_control_session;
    const session = await auth.session(token);
    const route = `${request.method} ${url.pathname}`;
    const publicRoute = ["GET /api/auth/session", "POST /api/auth/login"].includes(route);
    if (!publicRoute && !session) fail("Control authentication required.", 401);
    if (!["GET", "HEAD"].includes(request.method)) {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) fail("Cross-origin Control requests are not allowed.", 403);
      if (!publicRoute && request.headers.get("x-csrf-token") !== session.csrfToken) fail("Invalid Control request token.", 403);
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
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        } });
      }
      case "POST /api/email/send": {
        const { type = "result", date = null } = await readJson(request);
        if (!["result", "authentication"].includes(type)) fail("Invalid email type");
        if (date !== null && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))) fail("Email date must use YYYY-MM-DD format");
        const selected = await this.selectedResult(date);
        if (type === "result" && !selected) fail("No roll result is available to send.", 404);
        try {
          if (type === "authentication") await (this.dependencies.sendAuthentication ?? sendAuthenticationRequiredEmail)(config);
          else await (this.dependencies.sendRoll ?? sendRollEmail)(config, selected.date, selected.day.result, { achievements: selected.day.achievements ?? null });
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
        if (requestedDate !== null && (typeof requestedDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate))) {
          fail("Achievements date must use YYYY-MM-DD format");
        }
        const state = await this.state();
        const selected = requestedDate
          ? (state.days[requestedDate]?.result ? { date: requestedDate, day: state.days[requestedDate] } : null)
          : newestDay(state, (day) => Boolean(day.result));
        if (!selected) fail("No roll result is available to attach achievements to.", 404);
        const fetchSummary = this.dependencies.fetchAchievements ?? fetchAchievementsSummary;
        let summary;
        try {
          summary = await fetchSummary(config, { date: selected.date });
        } catch (error) {
          if (error instanceof AuthenticationRequiredError) {
            const meta = await this.meta();
            meta.authenticated = false;
            await this.storage.put("meta", meta);
          }
          log("error", "Control achievements refresh failed", { error: errorSummary(error) });
          fail(`Achievements refresh failed: ${errorSummary(error)}`, 502);
        }
        state.days[selected.date].achievements = summary;
        state.days[selected.date].achievementsCheckedAt = summary.fetchedAt ?? new Date().toISOString();
        await this.storage.put("state", state);
        log("info", "Control achievements snapshot refreshed", { date: selected.date, newToday: summary.newlyUnlocked?.length ?? 0 });
        return json({ date: selected.date, achievements: summary });
      }
      default: return json({ message: "Not found" }, 404);
    }
  }

  async authenticateLink(config, link, source = "control") {
    const follow = this.dependencies.followAuthenticationLink ?? followAuthenticationLink;
    await follow(await createRngdleSession(config), config, link);
    const meta = await this.meta();
    meta.authenticated = true;
    await this.storage.put("meta", meta);
    const state = await this.state();
    for (const day of Object.values(state.days)) {
      if (day.status === "auth_required") {
        day.status = day.result ? config.poem.enabled && !day.result.poem ? "poem_pending" : "email_pending" : "pending";
        day.nextRetryAt = null;
        day.authenticationNotifiedAt = null;
      }
    }
    await this.storage.put("state", state);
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
          meta.authenticated = false;
          await this.storage.put("meta", meta);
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
    const state = await this.state();
    return date ? state.days[date]?.result ? { date, day: state.days[date] } : null : newestDay(state, (day) => Boolean(day.result));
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
      return json({ version: 1, exportedAt: new Date().toISOString(), config,
        runtimeOverrides: await this.readOverrides(),
        state: await this.state(), cookies: await this.storage.get("cookies"),
        social: await this.storage.get("social") ?? null,
        meta: await this.meta() });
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
      // Validate that restored overrides produce a valid runtime configuration
      // together with this environment's Secrets and deployment settings.
      try { await workerConfig(this.env, this.storage, runtimeOverrides); }
      catch (error) { fail(error.message); }
      await this.storage.transaction(async (transaction) => {
        if ((await transaction.get("meta"))?.importedAt || await transaction.get("state") ||
            Object.keys(sanitizeStoredOverrides(await transaction.get(SETTINGS_STORAGE_KEY))).length) {
          fail("Import requires an empty target", 409);
        }
        await transaction.put("state", data.state);
        await transaction.put("cookies", data.cookies);
        if (data.social != null) await transaction.put("social", data.social);
        if (Object.keys(runtimeOverrides).length) await transaction.put(SETTINGS_STORAGE_KEY, runtimeOverrides);
        await transaction.delete("auth");
        await transaction.put("meta", { paused: true, importedAt: new Date().toISOString(), authenticated: null });
      });
      log("info", "Backup imported", { days: Object.keys(data.state.days).length });
      return json({ imported: true, days: Object.keys(data.state.days).length });
    }
    if (action === "pause" || action === "resume") {
      const meta = await this.meta();
      if (action === "resume" && !isControlPasswordConfigured(this.env.CONTROL_PASSWORD)) {
        fail("Set CONTROL_PASSWORD as a Worker secret before enabling automation", 409);
      }
      meta.paused = action === "pause";
      await this.storage.put("meta", meta);
      await this.schedule();
      log("info", meta.paused ? "Automation paused" : "Automation enabled");
      return json({ paused: meta.paused, nextAlarm: await this.storage.getAlarm() });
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
          const meta = await this.meta(); meta.authenticated = true; await this.storage.put("meta", meta);
          return json({ authenticated: true, hasRolledToday: home.hasRolledToday, number: home.lastRoll?.number, hasPoem: Boolean(home.lastRoll?.poem) });
        } catch (error) {
          if (error.name === "AuthenticationRequiredError") { const meta = await this.meta(); meta.authenticated = false; await this.storage.put("meta", meta); }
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
