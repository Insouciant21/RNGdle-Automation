/// <reference types="astro/client" />

type ControlSession =
  | {
      authenticated: true;
      configured: true;
      csrfToken: string;
      expiresAt: string | null;
    }
  | {
      authenticated: false;
      configured: boolean;
      csrfToken: null;
      expiresAt: null;
    };

declare namespace App {
  interface Locals {
    session: ControlSession | null;
  }
}

declare namespace Cloudflare {
  interface Env {
    AUTOMATION: DurableObjectNamespace<import("./worker.js").Automation>;
    CONTROL_PASSWORD?: string;
    ADMIN_TOKEN?: string;
    CONTROL_PUBLIC_URL?: string;
    CONTROL_SESSION_DAYS?: string;
  }
}
