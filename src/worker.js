import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { handle } from "@astrojs/cloudflare/handler";
import { AutomationService } from "./cloud/service.js";
import { AccessAuthError, assertBrowserCsrf, buildInternalRequest, verifyAccessRequest } from "./access-auth.js";
import { runDailyWorkflowLoop } from "./cloud/workflow-loop.js";
import { ensureDailyWorkflowForDate, handleScheduledCron, wakeDailyWorkflow, WATCHDOG_CRON } from "./cloud/workflow-scheduler.js";
import { PITR_GUARD_DO_KEY, PITR_GUARD_NAME, PitCoordinator, createGuardDoBackend } from "./cloud/pitr.js";
import {
  BOT_GATEWAY_PATH, BOT_NOTIFICATIONS_NAME, BOT_SEND_PATH, BOT_SETTINGS_PATH, MAX_BOT_EVENT_BYTES,
  BotNotifications, botGatewayConfig, handleBotGateway,
} from "./cloud/bot-notifications.js";
import { EMAIL_NOTIFICATIONS_NAME } from "./cloud/email-notifications.js";
import { alertErrorSummary, captureLog, log } from "./logger.js";
import { utcDate } from "./schedule.js";

const MAX_EMAIL_BYTES = 2 * 1024 * 1024;
const privateJson = (value, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

async function readBoundedStream(stream, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream ?? []) {
    size += chunk.byteLength;
    if (size > maximum) return null;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function authErrorResponse(error) {
  const status = error instanceof AccessAuthError ? error.status : 503;
  return Response.json(
    {
      message: error instanceof AccessAuthError ? error.message : "Authentication service unavailable",
      ...(error instanceof AccessAuthError ? { code: error.code } : { code: "auth_unavailable" }),
    },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
  );
}

function botStub(env) {
  return env.AUTOMATION.getByName(BOT_NOTIFICATIONS_NAME);
}

function wakeNotificationAlarms(env, ctx, date) {
  const names = [];
  if (env.EMAIL && env.MAIL_FROM && env.MAIL_TO) names.push(EMAIL_NOTIFICATIONS_NAME);
  if (botGatewayConfig(env)) names.push(BOT_NOTIFICATIONS_NAME);
  for (const name of names) {
    ctx.waitUntil(Promise.resolve().then(() => env.AUTOMATION.getByName(name).wakeNotifications(date)).catch(() => {
      log("error", "Unable to schedule notification delivery", { date, channel: name });
    }));
  }
}

async function botSettings(request, pathname, env) {
  const enabled = Boolean(botGatewayConfig(env));
  if (pathname === BOT_SEND_PATH) {
    if (request.method !== "POST") return privateJson({ message: "Not found" }, 404);
    if (!enabled) return privateJson({ message: "Bot notifications are not configured" }, 503);
    let payload = {};
    try { payload = await request.json(); } catch { return privateJson({ message: "Invalid JSON body" }, 400); }
    const date = payload?.date;
    if (date !== undefined && date !== null && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      return privateJson({ message: "Bot date must use YYYY-MM-DD format" }, 400);
    }
    const targetDate = date || await env.AUTOMATION.getByName("primary").rpcLatestResultDate();
    if (!targetDate) return privateJson({ message: "No roll result is available to send." }, 404);
    return botStub(env).botSendNow(targetDate).then((result) => {
      const status = result.state === "busy" ? 409 : result.state === "invalid_date" ? 400 : result.state === "unavailable" ? 409 : 200;
      return privateJson({ ...result, date: targetDate }, status);
    });
  }
  const atRoot = pathname === BOT_SETTINGS_PATH;
  if (atRoot && request.method === "GET") {
    const settings = enabled ? await botStub(env).botSettings() : { bindings: [], codeExpiresAt: null };
    return privateJson({ enabled, ...settings });
  }
  if (!enabled) return privateJson({ message: "Bot notifications are not configured" }, 503);
  if (atRoot && request.method === "POST") return privateJson(await botStub(env).botIssueCode(), 201);
  const bindingId = pathname.slice(BOT_SETTINGS_PATH.length + 1);
  if (request.method === "DELETE" && /^[0-9a-f]{64}$/.test(bindingId)) {
    const settings = await botStub(env).botRevoke(bindingId);
    return privateJson({ ok: true, enabled, ...settings });
  }
  return privateJson({ message: "Not found" }, 404);
}

export class DailyWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    return runDailyWorkflowLoop(event, step, () => this.env.AUTOMATION.getByName("primary"));
  }
}

export class Automation extends DurableObject {
  #notifications = null;
  #emailAlarm = false;

  constructor(ctx, env) {
    super(ctx, env);
    const namespace = env?.AUTOMATION;
    const canIdentify = typeof ctx?.id?.equals === "function" && typeof namespace?.idFromName === "function";
    const isGuard = canIdentify && ctx.id.equals(namespace.idFromName(PITR_GUARD_NAME));
    this.isPitGuard = isGuard;

    if (isGuard) {
      // Guard DO instance (`idFromName("pitr-guard")`): NEVER instantiate
      // AutomationService (no business tables, no settings, no alarms, no cron
      // work). It exposes ONLY narrow key-value guard record RPCs below, and
      // lives in its own SQLite database untouched by restoring "primary".
      this.service = null;
      this.pit = null;
      this.guardReady = Promise.resolve();
      return;
    }

    if (canIdentify && ctx.id.equals(namespace.idFromName(BOT_NOTIFICATIONS_NAME))) {
      // This isolated database owns opt-ins and send receipts across primary restores.
      this.#notifications = new BotNotifications(ctx.storage);
      return;
    }
    if (canIdentify && ctx.id.equals(namespace.idFromName(EMAIL_NOTIFICATIONS_NAME))) {
      this.#emailAlarm = true;
      return;
    }

    const workflowBinding = env?.DAILY_WORKFLOW;
    const hasFullDoContext = canIdentify && typeof namespace.getByName === "function" && typeof ctx?.blockConcurrencyWhile === "function";

    let pit = null;
    if (hasFullDoContext) {
      const guardBackend = createGuardDoBackend(() => namespace.getByName(PITR_GUARD_NAME));
      pit = new PitCoordinator({
        rawStorage: ctx.storage,
        serviceStorage: null, // wired after service construction below
        guardBackend,
        objectId: ctx.id.toString(),
        abortFn: (reason, options) => ctx.abort(reason, options),
      });
    }

    this.pit = pit;
    this.service = new AutomationService(ctx.storage, env, {
      ...(pit ? { pit } : {}),
      workflowWake: (date, reason) => wakeDailyWorkflow(workflowBinding, date, reason),
      workflowEnsure: (date, _reason, opts) => ensureDailyWorkflowForDate(workflowBinding, date, { restartFailed: true, restartComplete: opts?.restartComplete === true }),
      notificationWake: (date) => wakeNotificationAlarms(env, ctx, date),
    });
    if (pit) pit.serviceStorage = this.service.storage;

    this.guardReady = hasFullDoContext
      ? Promise.resolve(ctx.blockConcurrencyWhile(() => this.pit.startup())).catch(() => { if (this.pit) this.pit.guardUnavailable = true; })
      : Promise.resolve();
  }

  // --- Guard DO narrow internal RPC surface (only called by primary DO on same Worker) ---
  async pitrGuardRead() {
    if (!this.isPitGuard) throw new Error("pitrGuardRead is only served by the pitr-guard DO instance");
    return (await this.ctx.storage.get(PITR_GUARD_DO_KEY)) ?? null;
  }
  async pitrGuardWrite(record) {
    if (!this.isPitGuard) throw new Error("pitrGuardWrite is only served by the pitr-guard DO instance");
    if (!record || typeof record !== "object" || typeof record.operationId !== "string") {
      throw new Error("Invalid PITR guard record");
    }
    await this.ctx.storage.put(PITR_GUARD_DO_KEY, structuredClone(record));
    return record;
  }
  async pitrGuardClear() {
    if (!this.isPitGuard) throw new Error("pitrGuardClear is only served by the pitr-guard DO instance");
    await this.ctx.storage.delete(PITR_GUARD_DO_KEY);
    return { cleared: true };
  }

  assertPrimary() {
    if (this.#notifications || this.#emailAlarm) throw new Error("Notification instances only serve notification RPCs");
    if (this.isPitGuard) {
      const error = new Error("pitr-guard instance only serves internal guard record RPCs");
      error.statusCode = 403;
      throw error;
    }
  }

  async fetch(request) {
    this.assertPrimary();
    await this.guardReady;
    return this.service.fetch(request);
  }

  async alarm() {
    if (this.#notifications || this.#emailAlarm) {
      const date = utcDate(new Date());
      const at = this.#emailAlarm
        ? await this.env.AUTOMATION.getByName("primary").rpcEmailNotifications(date)
        : await this.botPublish(date);
      if (Number.isFinite(at)) await this.#armNotification(date, at);
      return;
    }
    this.assertPrimary();
    await this.guardReady;
    return this.service.tickReturnLikes();
  }

  async inboundEmail(payload) {
    this.assertPrimary();
    await this.guardReady;
    return this.service.processInboundEmail(payload);
  }

  // Same-Worker RPC surface (typed via Cloudflare.Env in src/env.d.ts).
  // Called only by this Worker's middleware/handlers after Access verification.
  async #forPrimary(fn) { this.assertPrimary(); await this.guardReady; return fn(this.service); }
  rpcStatus() { return this.#forPrimary((s) => s.rpcStatus()); }
  rpcOverview() { return this.#forPrimary((s) => s.rpcOverview()); }
  rpcSettings() { return this.#forPrimary((s) => s.rpcSettings()); }
  rpcLogs(options) { return this.#forPrimary((s) => s.rpcLogs(options)); }
  rpcAppendLogs(entries) { return this.#forPrimary((s) => s.rpcAppendLogs(entries)); }
  readWorkflowState(date) { return this.#forPrimary((s) => s.readWorkflowState(date)); }
  runWorkflowStageStep(date, stage, attemptKey) { return this.#forPrimary((s) => s.runWorkflowStageStep(date, stage, attemptKey)); }
  tickReturnLikes() { return this.#forPrimary((s) => s.tickReturnLikes()); }
  workflowWatchdogSnapshot(date) { return this.#forPrimary((s) => s.workflowWatchdogSnapshot(date)); }
  ensureLikesAlarm() { return this.#forPrimary((s) => s.ensureLikesAlarm()); }
  pitrGuardActive() { return this.#forPrimary((s) => s.pitrGuardActive()); }
  rpcBotReport(date, options) { return this.#forPrimary((s) => s.rpcBotReport(date, options)); }
  rpcLatestResultDate() { return this.#forPrimary((s) => s.rpcLatestResultDate()); }
  rpcEmailNotifications(date) { return this.#forPrimary((s) => s.rpcEmailNotifications(date)); }

  wakeNotifications(date) {
    if (!this.#notifications && !this.#emailAlarm) throw new Error("Notification RPC requires a notification instance");
    return this.#armNotification(date, Date.now() + 1000);
  }

  async #armNotification(date, at) {
    const now = Date.now();
    const next = Math.max(now + 1000, at);
    if (utcDate(new Date(now)) !== date || next >= Date.parse(date) + 86_400_000) return;
    // An alarm finishing a retry must preserve an earlier settings/cron wake,
    // including one that became due while this handler was running.
    await this.ctx.storage.transaction(async (tx) => {
      const current = await tx.getAlarm();
      if (current === null || current > next) await tx.setAlarm(next);
    });
  }

  #botStore() {
    if (!this.#notifications) throw new Error("Notification RPC requires the bot-notifications instance");
    return this.#notifications;
  }
  botSettings() { return this.#botStore().settings(); }
  botIssueCode() {
    const store = this.#botStore();
    return { ...store.issueCode(), bindings: store.bindings() };
  }
  botRevoke(id) {
    const store = this.#botStore();
    store.revoke(id);
    return store.settings();
  }
  botCommand(message) { return this.#botStore().command(message); }
  botOverview() { return this.#botStore().overviewSnapshot(); }
  async botSendNow(date) {
    const store = this.#botStore();
    const config = botGatewayConfig(this.env);
    if (!config) return { state: "unavailable", sent: 0, failed: 0, snapshot: store.overviewSnapshot() };
    const entries = [];
    let flushed = 0;
    const flushLogs = async () => {
      if (entries.length === flushed) return;
      const pending = entries.slice(flushed);
      flushed = entries.length;
      try {
        await this.env.AUTOMATION.getByName("primary").rpcAppendLogs(pending);
      } catch (error) {
        flushed -= pending.length;
        log("warn", "Unable to persist Bot notification logs to primary store", { error: alertErrorSummary(error) });
      }
    };
    try {
      const result = await captureLog(entries, () => store.publishManual(
        config,
        date,
        () => this.env.AUTOMATION.getByName("primary").rpcBotReport(date, { manual: true }),
        { onProgress: flushLogs },
      ));
      return { ...result, snapshot: store.overviewSnapshot() };
    } finally {
      await flushLogs();
    }
  }

  async botPublish(date) {
    const store = this.#botStore();
    const config = botGatewayConfig(this.env);
    if (!config) return;
    const entries = [];
    let flushed = 0;
    const flushLogs = async () => {
      if (entries.length === flushed) return;
      const pending = entries.slice(flushed);
      flushed = entries.length;
      try {
        await this.env.AUTOMATION.getByName("primary").rpcAppendLogs(pending);
      } catch (error) {
        flushed -= pending.length;
        log("warn", "Unable to persist Bot notification logs to primary store", { error: alertErrorSummary(error) });
      }
    };
    try {
      return await captureLog(entries, () => store.publish(
        config,
        date,
        () => this.env.AUTOMATION.getByName("primary").rpcBotReport(date),
        { onProgress: flushLogs },
      ));
    } finally {
      await flushLogs();
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // The exact gateway path authenticates the original body with its own
    // HMAC. All other /api/* routes continue through Access and browser CSRF.
    if (pathname === BOT_GATEWAY_PATH) {
      const config = botGatewayConfig(env);
      if (!config) return privateJson({ message: "Not found" }, 404);
      if (request.method !== "POST") return privateJson({ message: "Method not allowed" }, 405);
      const raw = await readBoundedStream(request.body, MAX_BOT_EVENT_BYTES);
      if (!raw) return privateJson({ message: "Request body is too large" }, 413);
      return handleBotGateway(request.headers, raw, config.signingSecret, (command) => botStub(env).botCommand(command));
    }
    const isAdminPath = pathname === "/__admin" || pathname.startsWith("/__admin/");
    const isApiPath = pathname.startsWith("/api/") || pathname.startsWith("/preview/");

    if (isAdminPath || isApiPath) {
      let session;
      try {
        if (isAdminPath) {
          session = await verifyAccessRequest(request, env, "admin");
        } else {
          session = await verifyAccessRequest(request, env, "browser");
          assertBrowserCsrf(request, session);
        }
      } catch (error) {
        return authErrorResponse(error);
      }

      if (pathname === BOT_SETTINGS_PATH || pathname.startsWith(BOT_SETTINGS_PATH + "/") || pathname === BOT_SEND_PATH) {
        return botSettings(request, pathname, env);
      }
      let body;
      if (request.body) {
        const maximum = pathname.endsWith("/import") ? 2 * 1024 * 1024 : 32768;
        const payload = await readBoundedStream(request.body, maximum);
        if (!payload) {
          return Response.json(
            { message: "Request body is too large" },
            { status: 413, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
          );
        }
        body = payload;
      }
      // Consume the incoming upload before forwarding so workerd never reads a
      // forwarded stream after an early response; also strip untrusted headers.
      return env.AUTOMATION.getByName("primary").fetch(buildInternalRequest(request, body, session));
    }
    // Non-API SSR and static assets go through Astro middleware, which validates
    // the browser Access JWT for non-prerendered routes. Remove client-supplied
    // internal identity headers so they cannot leak into Astro rendering.
    if (request.headers.get("x-rngdle-access-kind")) {
      const cleanHeaders = new Headers(request.headers);
      for (const name of [...cleanHeaders.keys()]) if (name.startsWith("x-rngdle-")) cleanHeaders.delete(name);
      request = new Request(request, { headers: cleanHeaders });
    }
    return handle(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(handleScheduledCron(controller?.cron, env, new Date()));
    if (controller?.cron === WATCHDOG_CRON) wakeNotificationAlarms(env, ctx, utcDate(new Date()));
  },

  async email(message, env, _ctx) {
    if (typeof message.rawSize === "number" && message.rawSize > MAX_EMAIL_BYTES) {
      message.setReject("Inbound email exceeds maximum allowed size");
      return;
    }
    const raw = await readBoundedStream(message.raw, MAX_EMAIL_BYTES);
    if (!raw) {
      message.setReject("Inbound email exceeds maximum allowed size");
      return;
    }
    const result = await env.AUTOMATION.getByName("primary").inboundEmail({
      from: message.from,
      to: message.to,
      authResults: message.headers.get("authentication-results") ?? "",
      raw: new Uint8Array(raw),
    });
    if (!result?.accepted) {
      message.setReject(result?.reason ?? "Inbound email rejected");
    }
  },
};
