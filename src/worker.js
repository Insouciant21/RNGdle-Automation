import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { handle } from "@astrojs/cloudflare/handler";
import { AutomationService } from "./cloud/service.js";
import { AccessAuthError, assertBrowserCsrf, buildInternalRequest, verifyAccessRequest } from "./access-auth.js";
import { runDailyWorkflowLoop } from "./cloud/workflow-loop.js";
import { ensureDailyWorkflowForDate, handleScheduledCron, wakeDailyWorkflow } from "./cloud/workflow-scheduler.js";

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
    const workflowBinding = env?.DAILY_WORKFLOW;
    this.service = new AutomationService(ctx.storage, env, {
      workflowWake: (date, reason) => wakeDailyWorkflow(workflowBinding, date, reason),
      workflowEnsure: (date, _reason, opts) => ensureDailyWorkflowForDate(workflowBinding, date, { restartFailed: true, restartComplete: opts?.restartComplete === true }),
    });
  }
  fetch(request) { return this.service.fetch(request); }
  // DO alarms are dedicated exclusively to return-likes. Daily workflow stages
  // are driven by DailyWorkflow instances via readWorkflowState /
  // runWorkflowStageStep RPCs below.
  alarm() { return this.service.tickReturnLikes(); }
  inboundEmail(payload) { return this.service.processInboundEmail(payload); }

  // Same-Worker RPC surface (typed via Cloudflare.Env in src/env.d.ts).
  // Called only by this Worker's middleware/handlers after Access verification.
  rpcStatus() { return this.service.rpcStatus(); }
  rpcOverview() { return this.service.rpcOverview(); }
  rpcSettings() { return this.service.rpcSettings(); }
  rpcLogs(options) { return this.service.rpcLogs(options); }
  readWorkflowState(date) { return this.service.readWorkflowState(date); }
  runWorkflowStageStep(date, stage, attemptKey) { return this.service.runWorkflowStageStep(date, stage, attemptKey); }
  tickReturnLikes() { return this.service.tickReturnLikes(); }
  workflowWatchdogSnapshot(date) { return this.service.workflowWatchdogSnapshot(date); }
  ensureLikesAlarm() { return this.service.ensureLikesAlarm(); }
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
