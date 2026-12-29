import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { handle } from "@astrojs/cloudflare/handler";
import { AutomationService } from "./cloud/service.js";
import { AccessAuthError, assertBrowserCsrf, buildInternalRequest, verifyAccessRequest } from "./access-auth.js";
import { runDailyWorkflowLoop } from "./cloud/workflow-loop.js";
import { ensureDailyWorkflowForDate, handleScheduledCron, wakeDailyWorkflow } from "./cloud/workflow-scheduler.js";
import { PITR_GUARD_DO_KEY, PITR_GUARD_NAME, PitCoordinator, createGuardDoBackend } from "./cloud/pitr.js";

const MAX_EMAIL_BYTES = 2 * 1024 * 1024;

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

export class DailyWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    return runDailyWorkflowLoop(event, step, () => this.env.AUTOMATION.getByName("primary"));
  }
}

export class Automation extends DurableObject {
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

    const workflowBinding = env?.DAILY_WORKFLOW;
    const hasFullDoContext = canIdentify && typeof namespace.getByName === "function" && typeof ctx?.blockConcurrencyWhile === "function";

    let pit = null;
    if (hasFullDoContext) {
      const guardBackend = createGuardDoBackend(namespace.getByName(PITR_GUARD_NAME));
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
    this.assertPrimary();
    await this.guardReady;
    return this.service.tickReturnLikes();
  }

  inboundEmail(payload) {
    this.assertPrimary();
    return Promise.resolve(this.guardReady).then(() => this.service.processInboundEmail(payload));
  }

  // Same-Worker RPC surface (typed via Cloudflare.Env in src/env.d.ts).
  // Called only by this Worker's middleware/handlers after Access verification.
  rpcStatus() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.rpcStatus()); }
  rpcOverview() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.rpcOverview()); }
  rpcSettings() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.rpcSettings()); }
  rpcLogs(options) { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.rpcLogs(options)); }
  readWorkflowState(date) { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.readWorkflowState(date)); }
  runWorkflowStageStep(date, stage, attemptKey) { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.runWorkflowStageStep(date, stage, attemptKey)); }
  tickReturnLikes() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.tickReturnLikes()); }
  workflowWatchdogSnapshot(date) { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.workflowWatchdogSnapshot(date)); }
  ensureLikesAlarm() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.ensureLikesAlarm()); }
  pitrGuardActive() { this.assertPrimary(); return Promise.resolve(this.guardReady).then(() => this.service.pitrGuardActive()); }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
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
