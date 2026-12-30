/// <reference types="astro/client" />

type ControlSession =
  | {
      authenticated: true;
      csrfToken: string;
      expiresAt: string | null;
    };

declare namespace App {
  interface Locals {
    session: ControlSession | null;
  }
}

declare namespace Cloudflare {
  interface Env {
    AUTOMATION: DurableObjectNamespace<import("./worker.js").Automation>;
    DAILY_WORKFLOW?: Workflow;
    ACCESS_AUD?: string;
    ACCESS_ADMIN_AUD?: string;
    ACCESS_LOCAL_DEV_MODE?: string;
    ACCESS_LOCAL_JWKS_JSON?: string;
    CONTROL_PUBLIC_URL?: string;
    BOT_GATEWAY_URL?: string;
    BOT_GATEWAY_SIGNING_SECRET?: string;
    BOT_GATEWAY_API_TOKEN?: string;
  }
}
