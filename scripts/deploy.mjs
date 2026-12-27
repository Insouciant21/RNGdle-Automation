import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

export const projectRoot = resolve(import.meta.dirname, "..");

const expectedTextVars = {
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

export function verifyBuildOutput(root = projectRoot) {
  const builtConfigPath = resolve(root, ".cloudflare/output/v1/workers/default/worker.config.json");
  if (!existsSync(builtConfigPath)) {
    throw new Error(`Build did not produce ${builtConfigPath}`);
  }
  const built = JSON.parse(readFileSync(builtConfigPath, "utf8"));
  const env = built.env ?? {};
  const textVarsMatch =
    Object.entries(env)
      .filter(([, binding]) => binding.type === "text")
      .map(([name]) => name)
      .sort()
      .join("\0") === Object.keys(expectedTextVars).sort().join("\0") &&
    Object.entries(expectedTextVars).every(
      ([name, value]) => env[name]?.value === value,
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
