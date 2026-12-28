import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export const runtimeVars = {
  CONTROL_PUBLIC_URL: "https://rngdle.moeblue.top",
  CONTROL_SESSION_DAYS: "7",
  RETRY_MINUTES: "10",
  EMAIL_RETRY_MINUTES: "1",
  POEM_ENABLED: "true",
  POEM_RETRY_MINUTES: "10",
  LLM_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  LLM_MAX_TOKENS: "16384",
  LLM_MAX_ATTEMPTS: "3",
  LLM_THINKING: "max",
  RETURN_LIKES_ENABLED: "true",
  RETURN_LIKES_POLL_MINUTES: "60",
  RETURN_LIKES_MAX_PER_DAY: "10",
  RETURN_LIKES_LOOKBACK_DAYS: "7",
};

function readLocalDevVars() {
  try {
    return parseEnv(readFileSync(resolve(process.cwd(), ".dev.vars"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

export default defineConfig(({ mode, isPreview }) => {
  const env = {
    EMAIL: bindings.sendEmail({
      allowedSenderAddresses: ["rngdle-automation@notify.moeblue.top"],
    }),
    LOGIN_RATE_LIMITER: bindings.rateLimit({
      namespace: "1001",
      simple: { limit: 10, period: 60 },
    }),
    AUTOMATION: bindings.durableObject({
      worker: "rngdle-automation",
      exportName: "Automation",
    }),
    ASSETS: bindings.assets(),
    AI: bindings.ai({ dev: { remote: true } }),
    ...Object.fromEntries(
      Object.entries(runtimeVars).map(([name, value]) => [name, bindings.text(value)]),
    ),
  };

  // Only `astro dev` merges .dev.vars. `cf build` without --mode also passes
  // mode "development", so require NODE_ENV !== "production" as well.
  if (!isPreview && mode === "development" && process.env.NODE_ENV !== "production") {
    const resourceBindings = new Set(["EMAIL", "LOGIN_RATE_LIMITER", "AUTOMATION", "ASSETS", "AI"]);
    for (const [name, value] of Object.entries(readLocalDevVars())) {
      if (resourceBindings.has(name)) continue;
      env[name] = bindings.text(value);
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
      observability: { enabled: true },
      limits: { cpuMs: 30000 },
      triggers: [triggers.scheduled({ schedule: "5 * * * *" })],
      env,
      exports: {
        Automation: exports.durableObject({ storage: "sqlite" }),
      },
    },
  };
});
