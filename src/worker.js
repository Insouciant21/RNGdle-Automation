import { DurableObject } from "cloudflare:workers";
import { handle } from "@astrojs/cloudflare/handler";
import { AutomationService } from "./cloud/service.js";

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

export class Automation extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.service = new AutomationService(ctx.storage, env);
  }
  fetch(request) { return this.service.fetch(request); }
  alarm() { return this.service.tick(); }
  tick() { return this.service.tick(); }
  inboundEmail(payload) { return this.service.processInboundEmail(payload); }

  // Same-Worker RPC surface (typed via Cloudflare.Env in src/env.d.ts).
  // Avoids HTTP loopback for SSR and gives Workflows narrow stage primitives.
  rpcControlSession(cookieHeader) { return this.service.rpcControlSession(cookieHeader); }
  rpcStatus() { return this.service.rpcStatus(); }
  rpcOverview() { return this.service.rpcOverview(); }
  rpcSettings() { return this.service.rpcSettings(); }
  rpcLogs(options) { return this.service.rpcLogs(options); }
  readWorkflowState(date) { return this.service.readWorkflowState(date); }
  runWorkflowStageStep(date, stage, attemptKey) { return this.service.runWorkflowStageStep(date, stage, attemptKey); }
  tickReturnLikes() { return this.service.tickReturnLikes(); }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/api/auth/login" && env.LOGIN_RATE_LIMITER) {
      const key = request.headers.get("cf-connecting-ip") ?? "local";
      const { success } = await env.LOGIN_RATE_LIMITER.limit({ key });
      if (!success) {
        return Response.json(
          { message: "Too many failed attempts. Try again in a minute." },
          { status: 429, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
        );
      }
    }
    if (pathname.startsWith("/api/") || pathname.startsWith("/preview/") || pathname.startsWith("/__admin/")) {
      if (request.body) {
        const maximum = pathname.endsWith("/import") ? 2 * 1024 * 1024 : 32768;
        const payload = await readBoundedStream(request.body, maximum);
        if (!payload) return Response.json({ message: "Request body is too large" }, { status: 413, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
        // Consume the incoming upload before the object can reject it. This also
        // avoids workerd reading a forwarded stream after an early 401/403.
        request = new Request(request, { body: payload });
      }
      return env.AUTOMATION.getByName("primary").fetch(request);
    }
    return handle(request, env, ctx);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(env.AUTOMATION.getByName("primary").tick());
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
