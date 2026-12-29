import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import configFn, { runtimeVars } from "../cloudflare.config.ts";

export const projectRoot = resolve(import.meta.dirname, "..");

export const REQUIRED_SECRET_BINDINGS = Object.freeze(["MAIL_FROM", "MAIL_TO", "RNGDLE_EMAIL"]);
export const OPTIONAL_SECRET_BINDINGS = Object.freeze(["INBOUND_AUTH_FROM", "INBOUND_AUTH_TO"]);
const ALLOWED_SECRET_FILE_KEYS = new Set([...REQUIRED_SECRET_BINDINGS, ...OPTIONAL_SECRET_BINDINGS]);

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertAllowedSecretMap(candidate) {
  if (!isPlainRecord(candidate)) {
    throw new Error("--secrets-file must contain a flat JSON object of string values or simple KEY=value lines");
  }
  const entries = Object.entries(candidate);
  if (entries.length === 0) {
    throw new Error("--secrets-file contains no secrets");
  }
  const clean = {};
  for (const [name, value] of entries) {
    if (!ALLOWED_SECRET_FILE_KEYS.has(name)) {
      throw new Error(
        `--secrets-file contains disallowed key "${name}"; allowed secret names: ${[...ALLOWED_SECRET_FILE_KEYS].sort().join(", ")}`,
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`--secrets-file entry "${name}" must be a non-empty string`);
    }
    clean[name] = value;
  }
  return clean;
}

/**
 * Parses ONLY unambiguous dotenv lines so the values we validate are exactly the
 * values uploaded to Cloudflare:
 * - blank lines and full-line `#` comments are ignored;
 * - every other line MUST match `KEY=VALUE` (optional `export ` prefix), never
 *   `KEY: value` (YAML/colon syntax that other dotenv parsers accept differently);
 * - VALUE may be:
 *   - bare characters limited to email-safe characters `[A-Za-z0-9@._+,:/=-]` (no
 *     `$` expansion, no `#` comment truncation, no whitespace ambiguity);
 *   - single-quoted `'...'` without quotes, `$`, or backslashes inside;
 *   - double-quoted `"..."` without quotes, `$`, or backslashes inside.
 * Because all 5 allowed keys are email addresses / comma-separated email lists,
 * this strict grammar covers 100% of valid values with zero parser/expand drift.
 */
export function parseSecretsFileContent(raw) {
  const text = String(raw).replace(/^\uFEFF/, "");
  // Try strict JSON first (cf tries JSON.parse before dotenv too).
  try {
    return assertAllowedSecretMap(JSON.parse(text));
  } catch (error) {
    // Only fall through to dotenv if JSON parsing itself failed (syntax error),
    // never when valid JSON failed key/value validation.
    if (!(error instanceof SyntaxError)) throw error;
  }

  const result = {};
  for (const rawLine of text.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!match) {
      throw new Error(`--secrets-file contains an unsupported line (only KEY=value, 'value', or "value" allowed): "${line.slice(0, 40)}..."`);
    }
    const [, name, rawValue] = match;
    if (!ALLOWED_SECRET_FILE_KEYS.has(name)) {
      throw new Error(`--secrets-file contains disallowed key "${name}"; allowed secret names: ${[...ALLOWED_SECRET_FILE_KEYS].sort().join(", ")}`);
    }
    let value;
    if (rawValue.startsWith("'") || rawValue.startsWith('"')) {
      const quote = rawValue[0];
      if (rawValue.length < 2 || !rawValue.endsWith(quote)) {
        throw new Error(`--secrets-file entry "${name}" has an unterminated quote`);
      }
      value = rawValue.slice(1, -1);
      if (value.includes(quote) || value.includes("$") || value.includes("\\")) {
        throw new Error(`--secrets-file entry "${name}" contains unsupported escape/variable characters inside quotes`);
      }
    } else {
      if (!/^[A-Za-z0-9@._+,:/=-]+$/.test(rawValue)) {
        throw new Error(`--secrets-file entry "${name}" contains unsupported bare characters; quote with single/double quotes or use email characters only`);
      }
      value = rawValue;
    }
    if (!value || value.trim() === "") {
      throw new Error(`--secrets-file entry "${name}" must be a non-empty string`);
    }
    result[name] = value;
  }
  return assertAllowedSecretMap(result);
}

/**
 * Validates `--secrets-file` and returns an opaque handle containing a private
 * 0600 JSON snapshot to pass to `cf deploy --secrets-file <json>`.
 *
 * Why a snapshot instead of forwarding the user's file: `cf`'s dotenv reader
 * uses dotenv + dotenv-expand which reads process.env and expands `$VAR`, and
 * accepts extra syntax such as `KEY: value`. Passing a plain JSON object file to
 * `cf` bypasses dotenv/dotenv-expand entirely (cf parses JSON with JSON.parse),
 * so shell environment variables can never override validated addresses.
 *
 * The caller MUST call `cleanup()` (also hooked to process `exit` as a safety net
 * when `process.exit()` is called on child failure).
 */
export function prepareSecretsFileSnapshot(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("--secrets-file requires a file path");
  }
  const absolute = resolve(filePath);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`--secrets-file not found or not a regular file: ${absolute}`);
  }
  const secrets = parseSecretsFileContent(readFileSync(absolute, "utf8"));
  const snapshotDir = mkdtempSync(join(tmpdir(), "rngdle-deploy-secrets-"));
  const jsonPath = join(snapshotDir, "secrets.json");
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { rmSync(snapshotDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  try {
    writeFileSync(jsonPath, JSON.stringify(secrets), { mode: 0o600 });
  } catch (error) {
    cleanup();
    throw error;
  }
  process.once("exit", cleanup);
  return { path: jsonPath, cleanup };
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

export function runDeploy(args = process.argv.slice(2), env = process.env) {
  const argv = args.filter((arg) => arg !== "--");
  const { values } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
      "secrets-file": { type: "string" },
    },
  });
  // Validate and snapshot BEFORE running cf build (fail fast, never spawn cf on bad input).
  const snapshot = values["secrets-file"] ? prepareSecretsFileSnapshot(values["secrets-file"]) : undefined;

  const run = (commandArgs) => {
    const result = spawnSync("pnpm", commandArgs, {
      cwd: projectRoot,
      env,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const error = new Error(`${commandArgs.join(" ")} exited with status ${result.status ?? 1}`);
      error.exitCode = result.status ?? 1;
      throw error;
    }
  };

  try {
    // Always rebuild from the committed cloudflare.config.ts and deploy the
    // Build Output just produced; never deploy a stale local build.
    run(["exec", "cf", "build"]);
    verifyBuildOutput();
    run([
      "exec", "cf", "deploy", "--prebuilt",
      ...(values["dry-run"] ? ["--dry-run"] : []),
      ...(snapshot ? ["--secrets-file", snapshot.path] : []),
    ]);
  } finally {
    snapshot?.cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    runDeploy();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error?.exitCode ?? 1);
  }
}
