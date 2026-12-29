import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual, parseArgs, parseEnv } from "node:util";
import configFn, { runtimeVars } from "../cloudflare.config.ts";

export const projectRoot = resolve(import.meta.dirname, "..");

export const REQUIRED_SECRET_BINDINGS = Object.freeze(["MAIL_FROM", "MAIL_TO", "RNGDLE_EMAIL"]);
export const OPTIONAL_SECRET_BINDINGS = Object.freeze(["INBOUND_AUTH_FROM", "INBOUND_AUTH_TO"]);
const ALLOWED_SECRET_FILE_KEYS = new Set([...REQUIRED_SECRET_BINDINGS, ...OPTIONAL_SECRET_BINDINGS]);

/**
 * Validates `--secrets-file` before invoking `cf deploy`:
 * - file must exist, be a regular file, and not be group/world-readable (warn not required, but owner-only recommended);
 * - accepts flat JSON `{ "NAME": "value" }` or dotenv `NAME=value` (same formats `cf` parses);
 * - rejects empty/non-object JSON, arrays, non-string or empty values, unknown binding names
 *   (especially plain vars like CONTROL_PUBLIC_URL or nonexistent credentials).
 */
export function validateSecretsFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("--secrets-file requires a file path");
  }
  const absolute = resolve(filePath);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`--secrets-file not found or not a regular file: ${absolute}`);
  }
  const raw = readFileSync(absolute, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = parseEnv(raw);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--secrets-file must contain a flat JSON object or KEY=value lines: ${absolute}`);
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error(`--secrets-file contains no secrets: ${absolute}`);
  }
  for (const [name, value] of entries) {
    if (!ALLOWED_SECRET_FILE_KEYS.has(name)) {
      throw new Error(
        `--secrets-file contains disallowed key "${name}"; allowed secret names: ${[...ALLOWED_SECRET_FILE_KEYS].sort().join(", ")}`,
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`--secrets-file entry "${name}" must be a non-empty string`);
    }
  }
  return absolute;
}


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
    !REQUIRED_SECRET_BINDINGS.every((name) => isDeepStrictEqual(env[name], { type: "secret" })) ||
    Object.entries(env).some(([name, binding]) =>
      binding?.type === "secret_text" ||
      (binding?.type === "secret" && !REQUIRED_SECRET_BINDINGS.includes(name)) ||
      (binding && "value" in binding && binding.type === "secret"),
    ) ||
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
      "secrets-file": { type: "string" },
    },
  });
  const secretsFile = values["secrets-file"] ? validateSecretsFile(values["secrets-file"]) : undefined;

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
  run([
    "exec", "cf", "deploy", "--prebuilt",
    ...(values["dry-run"] ? ["--dry-run"] : []),
    ...(secretsFile ? ["--secrets-file", secretsFile] : []),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  runDeploy();
}
