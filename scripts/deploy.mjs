import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runtimeVars } from "../cloudflare.config.ts";

export const projectRoot = resolve(import.meta.dirname, "..");

export function verifyBuildOutput(root = projectRoot) {
  const builtConfigPath = resolve(root, ".cloudflare/output/v1/workers/default/worker.config.json");
  if (!existsSync(builtConfigPath)) {
    throw new Error(`Build did not produce ${builtConfigPath}`);
  }
  const built = JSON.parse(readFileSync(builtConfigPath, "utf8"));
  const env = built.env ?? {};
  const expectedEnvKeys = new Set([
    "EMAIL", "LOGIN_RATE_LIMITER", "AUTOMATION", "ASSETS", "AI",
    ...Object.keys(runtimeVars),
  ]);
  const textVarsMatch =
    Object.keys(env).every((name) => expectedEnvKeys.has(name)) &&
    Object.entries(env)
      .filter(([, binding]) => binding.type === "text")
      .map(([name]) => name)
      .sort()
      .join("\0") === Object.keys(runtimeVars).sort().join("\0") &&
    Object.keys(runtimeVars).every(
      (name) => typeof env[name]?.value === "string",
    );
  if (
    built.name !== "rngdle-automation" ||
    JSON.stringify(built.domains) !== JSON.stringify(["rngdle.moeblue.top"]) ||
    built.workersDev !== false ||
    built.previewUrls !== false ||
    JSON.stringify(built.triggers) !== JSON.stringify([{ type: "scheduled", schedule: "5 * * * *" }]) ||
    env.EMAIL?.type !== "send-email" ||
    env.LOGIN_RATE_LIMITER?.type !== "rate-limit" ||
    env.AUTOMATION?.type !== "durable-object" ||
    env.AI?.type !== "ai" ||
    env.ASSETS?.type !== "assets" ||
    !textVarsMatch ||
    built.exports?.Automation?.storage !== "sqlite" ||
    built.unsafe !== undefined
  ) {
    throw new Error("Build output does not match the committed cloudflare.config.ts deployment settings");
  }
}

export function runDeploy(args = process.argv.slice(2), env = process.env) {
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
