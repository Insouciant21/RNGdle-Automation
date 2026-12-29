import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import configFn, { runtimeVars } from "../cloudflare.config.ts";

export const projectRoot = resolve(import.meta.dirname, "..");

// Keep synchronous: runDeploy() calls verifyBuildOutput() without awaiting it,
// so an async validator would never abort a real deploy.
export function verifyBuildOutput(root = projectRoot) {
  const builtConfigPath = resolve(root, ".cloudflare/output/v1/workers/default/worker.config.json");
  if (!existsSync(builtConfigPath)) {
    throw new Error(`Build did not produce ${builtConfigPath}`);
  }
  const built = JSON.parse(readFileSync(builtConfigPath, "utf8"));
  const expectedConfig = configFn({ mode: "production", isPreview: false });
  if (!expectedConfig || typeof expectedConfig.then === "function" || !expectedConfig.worker) {
    throw new Error("cloudflare.config.ts must synchronously export a production worker configuration");
  }
  const expected = expectedConfig.worker;
  const env = built.env ?? {};
  const textVarsMatch = Object.entries(env).every(([name, binding]) =>
    binding?.type !== "text" ||
    (Object.hasOwn(runtimeVars, name) && binding.value === runtimeVars[name]),
  );
  if (
    built.name !== expected.name ||
    built.workersDev !== false ||
    built.previewUrls !== false ||
    built.unsafe !== undefined ||
    built.secrets !== undefined ||
    built.compatibilityDate !== expected.compatibilityDate ||
    !isDeepStrictEqual(built.compatibilityFlags, expected.compatibilityFlags) ||
    !isDeepStrictEqual(built.domains, expected.domains) ||
    !isDeepStrictEqual(built.triggers, expected.triggers) ||
    !isDeepStrictEqual(built.limits, expected.limits) ||
    !isDeepStrictEqual(built.observability, expected.observability) ||
    built.observability?.enabled !== true ||
    built.observability?.issues?.enabled !== true ||
    built.observability?.logs?.enabled !== true ||
    built.observability?.logs?.headSamplingRate !== 1 ||
    built.observability?.logs?.invocationLogs !== true ||
    built.observability?.logs?.persist !== true ||
    !isDeepStrictEqual(env, expected.env) ||
    !textVarsMatch ||
    env.EMAIL?.type !== "send-email" ||
    env.AUTOMATION?.type !== "durable-object" ||
    env.AI?.type !== "ai" ||
    env.ASSETS?.type !== "assets" ||
    Object.keys(env).some((name) => name.startsWith("ACCESS_LOCAL")) ||
    env.ACCESS_AUD?.type !== "text" ||
    env.ACCESS_AUD?.value !== runtimeVars.ACCESS_AUD ||
    env.ACCESS_ADMIN_AUD?.type !== "text" ||
    env.ACCESS_ADMIN_AUD?.value !== runtimeVars.ACCESS_ADMIN_AUD ||
    Object.values(env).some((binding) => binding?.type === "secret" || binding?.type === "secret_text") ||
    !isDeepStrictEqual(built.exports, expected.exports) ||
    built.exports?.Automation?.storage !== "sqlite"
  ) {
    throw new Error("Build output does not match the committed cloudflare.config.ts deployment settings");
  }
}

function runDeploy(args = process.argv.slice(2), env = process.env) {
  const argv = args.filter((arg) => arg !== "--");
  const { values } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
    },
  });

  const run = (commandArgs) => {
    const result = spawnSync("pnpm", commandArgs, {
      cwd: projectRoot,
      env,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  };

  // Always rebuild from the committed cloudflare.config.ts and deploy the
  // Build Output just produced; never deploy a stale local build.
  run(["exec", "cf", "build"]);
  verifyBuildOutput();
  run(["exec", "cf", "deploy", "--prebuilt", ...(values["dry-run"] ? ["--dry-run"] : [])]);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  runDeploy();
}
