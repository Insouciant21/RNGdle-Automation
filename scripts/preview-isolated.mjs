import fs from "node:fs/promises";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { prepareIsolatedWorkerConfig, startIsolatedVitePreview, projectRoot } from "./lib/preview-runtime.mjs";

// Manual preview runs on an isolated copy of the production build output in a
// temp directory, with its own Durable Object SQLite namespace and storage path.
// Never touches production Durable Object state, remote Workers AI, or real email
// delivery. Only explicitly allowlisted keys from local `.dev.vars` may supply
// placeholder addresses; `process.env` secrets and `.env` are never read.
const LOCAL_DEV_VARS_ALLOWLIST = [
  "RNGDLE_EMAIL",
  "MAIL_FROM",
  "MAIL_TO",
  "INBOUND_AUTH_TO",
  "INBOUND_AUTH_FROM",
  "POEM_ENABLED",
  "EMAIL_NOTIFICATIONS_ENABLED",
  "BOT_NOTIFICATIONS_ENABLED",
  "RETURN_LIKES_ENABLED",
];

const PLACEHOLDER_EMAILS = {
  RNGDLE_EMAIL: "preview-account@example.invalid",
  MAIL_FROM: "preview-sender@example.invalid",
  MAIL_TO: "preview-recipient@example.invalid",
};

async function readAllowlistedDevVars(devVarsPath) {
  let raw;
  try {
    raw = await fs.readFile(devVarsPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
  const parsed = parseEnv(raw);
  const allowed = {};
  for (const name of LOCAL_DEV_VARS_ALLOWLIST) {
    const value = parsed[name];
    if (typeof value === "string" && value.trim() !== "") allowed[name] = value.trim();
  }
  return allowed;
}

const { values: cliOptions } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: { "dev-vars": { type: "string" } },
});
const devVarsPath = cliOptions["dev-vars"] ? path.resolve(cliOptions["dev-vars"]) : path.join(projectRoot, ".dev.vars");

const port = Number(process.env.PREVIEW_PORT ?? process.env.PORT ?? 4321);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error(`Invalid preview port: ${port}`);
}
const publicUrl = `http://[::1]:${port}`;
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-preview-isolated-"));
let server;
let shuttingDown = false;

// Synchronous `exit` hook guarantees temp dir removal even if an internal
// library (or uncaught path) calls process.exit() directly.
// Deliberately unconditional (rmSync with force is idempotent): if a signal
// arrives mid-startup and an in-flight fs.cp recreates files after our first
// synchronous delete, the process `exit` hook removes them once more.
function removeTempDirectorySync() {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch { /* best-effort on abrupt kill */ }
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  // Delete config/state synchronously FIRST so no .dev.vars-derived values
  // remain on disk even if server.close() hangs; also hook process exit.
  removeTempDirectorySync();
  try {
    await Promise.race([
      server?.close(),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  } finally {
    process.exit(code);
  }
}

// Register signal handlers IMMEDIATELY after mkdtemp, BEFORE any `await` of
// file copies or Vite startup, and keep them prepended ahead of Vite's own handlers.
process.once("exit", removeTempDirectorySync);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.prependListener(signal, () => { void shutdown(0); });
}
process.on("uncaughtException", (error) => {
  console.error(error);
  void shutdown(1);
});

try {
  const devVars = await readAllowlistedDevVars(devVarsPath);
  const extraTextEnv = {
    ...PLACEHOLDER_EMAILS,
    // Defaults keep local preview from attempting model calls or social writes.
    POEM_ENABLED: "false",
    RETURN_LIKES_ENABLED: "false",
    ...devVars,
    CONTROL_PUBLIC_URL: publicUrl,
    // Loopback-only local dev convenience (same rule as `astro dev`):
    // isLocalAccessTestMode still requires loopback request host + matching origin.
    ACCESS_LOCAL_DEV_MODE: "1",
    ACCESS_AUD: "local-preview-aud",
    ACCESS_ADMIN_AUD: "local-preview-admin-aud",
  };
  await prepareIsolatedWorkerConfig({
    directory,
    workerName: "rngdle-isolated-preview",
    extraTextEnv,
    keepAi: false,
  });

  server = await startIsolatedVitePreview({ directory, port, strictPort: true });
  console.log(`\n[isolated preview] Serving on ${publicUrl} (IPv6 loopback only; open this exact URL)`);
  console.log("[isolated preview] State is temporary and isolated (not production). AI binding disabled; send_email stays local.");
  console.log(`[isolated preview] Temp directory: ${directory} (deleted on exit)`);
  if (shuttingDown) { removeTempDirectorySync(); process.exit(0); }
} catch (error) {
  console.error(error);
  await shutdown(1);
}
