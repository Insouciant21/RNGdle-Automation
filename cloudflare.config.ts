import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

function readBotGatewayUrl() {
  const value = process.env.BOT_GATEWAY_URL?.trim();
  if (!value) return {};
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.href === url.origin + "/") return { BOT_GATEWAY_URL: url.origin };
  } catch {
    // Keep misconfigured credential material out of build logs.
  }
  throw new Error("BOT_GATEWAY_URL must be an HTTPS origin");
}

export const runtimeVars = {
  CONTROL_PUBLIC_URL: "https://rngdle.moeblue.top",
  ACCESS_AUD: "3354a821899f9156c926dc14f42f431cfb874e56acc5fb6677b43ba47090a75b",
  ACCESS_ADMIN_AUD: "549ba10c55036cd55875dfc4d8458e2fab61d42c950c2ebd6485b75e766f1a9b",
  LLM_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  LLM_MAX_ATTEMPTS: "3",
  AI_GATEWAY_ID: "rngdle-automation",
  ...readBotGatewayUrl(),
};

function readLocalDevVars() {
  try {
    return parseEnv(readFileSync(resolve(process.cwd(), ".dev.vars"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw error;
  }
}

export default defineConfig(({ mode, isPreview }) => {
  const env = {
    EMAIL: bindings.sendEmail({
      allowedSenderAddresses: ["rngdle-automation@notify.moeblue.top"],
    }),
    AUTOMATION: bindings.durableObject({
      worker: "rngdle-automation",
      exportName: "Automation",
    }),
    ASSETS: bindings.assets(),
    AI: bindings.ai({ dev: { remote: true } }),
    DAILY_WORKFLOW: bindings.workflow({
      worker: "rngdle-automation",
      name: "rngdle-daily",
      exportName: "DailyWorkflow",
    }),
    RNGDLE_EMAIL: bindings.secret(),
    MAIL_FROM: bindings.secret(),
    MAIL_TO: bindings.secret(),
    ...Object.fromEntries(
      Object.entries(runtimeVars).map(([name, value]) => [name, bindings.text(value)]),
    ),
  };

  // Only `astro dev` merges .dev.vars. `cf build` without --mode also passes
  // mode "development", so require NODE_ENV !== "production" as well.
  if (!isPreview && mode === "development" && process.env.NODE_ENV !== "production") {
    // Enables loopback-only local dev login / local test JWKS in `astro dev`.
    // verifyBuildOutput rejects any ACCESS_LOCAL_* binding in deployable builds.
    (env as Record<string, unknown>).ACCESS_LOCAL_DEV_MODE = bindings.text("1");
    const resourceBindings = new Set(["EMAIL", "AUTOMATION", "ASSETS", "AI"]);
    for (const [name, value] of Object.entries(readLocalDevVars())) {
      if (resourceBindings.has(name) || typeof value !== "string") continue;
      (env as Record<string, unknown>)[name] = bindings.text(value);
    }
  }

  return {
    worker: {
      name: "rngdle-automation",
      compatibilityDate: "2026-10-18",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "src/worker.js",
      domains: ["rngdle.moeblue.top"],
      workersDev: false,
      previewUrls: false,
      observability: {
        enabled: true,
        issues: { enabled: true },
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: true,
          persist: true,
        },
      },
      limits: { cpuMs: 30000 },
      triggers: [
        triggers.scheduled({ schedule: "5 * * * *" }),
        triggers.scheduled({ schedule: "0 1 * * *" }),
      ],
      env,
      exports: {
        Automation: exports.durableObject({ storage: "sqlite" }),
        DailyWorkflow: exports.workflow({
          name: "rngdle-daily",
          concurrency: { limit: 1 },
          defaultRetention: {
            successRetention: "3 days",
            errorRetention: "7 days",
          },
        }),
      },
    },
  };
});
