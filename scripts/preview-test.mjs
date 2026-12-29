import fs from "node:fs/promises";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPair, exportJWK } from "jose";
import { fixtureConfig } from "../test/helpers/cloud-fixture.js";
import { configToEnv } from "../src/cloud/config.js";
import { prepareIsolatedWorkerConfig, startIsolatedVitePreview, projectRoot } from "./lib/preview-runtime.mjs";

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-workers-test-"));
const resultsDir = path.join(projectRoot, "test-results");
const keyPathFile = path.join(resultsDir, ".e2e-key-path");
let server;
let shuttingDown = false;

// Synchronous `exit` hook guarantees temp dir and private JWK are removed even
// when Vite's built-in SIGTERM/stdin handlers call process.exit() directly.
// Unconditional (idempotent): covers mid-startup fs.cp / writeFile completion
// racing with an early signal; `exit` hook sweeps one final time on process.exit.
function removeTempArtifactsSync() {
  try { rmSync(keyPathFile, { force: true }); } catch { /* ignore */ }
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
}
process.once("exit", removeTempArtifactsSync);

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  // Remove private key and config synchronously BEFORE awaiting server.close().
  removeTempArtifactsSync();
  try {
    await Promise.race([
      server?.close(),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  } finally {
    process.exit(code);
  }
}

// Register signal handlers BEFORE any awaits so early startup signals also clean up.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.prependListener(signal, () => { void shutdown(0); });
}

try {
  // Generate a fresh RS256 keypair per E2E run. Private key stays outside the
  // repo (0600 temp file) and never enters the Worker environment.
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...await exportJWK(publicKey), kid: "e2e-key", alg: "RS256", use: "sig" };
  const privateJwk = { ...await exportJWK(privateKey), kid: "e2e-key", alg: "RS256" };
  await fs.rm(keyPathFile, { force: true });
  await fs.mkdir(resultsDir, { recursive: true });
  await fs.writeFile(path.join(directory, "e2e-private.jwk.json"), JSON.stringify(privateJwk), { mode: 0o600 });
  await fs.writeFile(keyPathFile, path.join(directory, "e2e-private.jwk.json"), { mode: 0o600 });

  // prepareIsolatedWorkerConfig strips { type: "secret" } placeholders first;
  // testVars then supplies synthetic fixture values (never process.env secrets).
  const testVars = {
    ...configToEnv(fixtureConfig),
    CONTROL_PUBLIC_URL: "http://[::1]:4322",
    ACCESS_AUD: "e2e-browser-aud",
    ACCESS_ADMIN_AUD: "e2e-admin-aud",
    ACCESS_LOCAL_DEV_MODE: "1",
    ACCESS_LOCAL_JWKS_JSON: JSON.stringify({ keys: [publicJwk] }),
  };
  await prepareIsolatedWorkerConfig({
    directory,
    workerName: "rngdle-runtime-test",
    extraTextEnv: testVars,
    keepAi: false,
  });

  server = await startIsolatedVitePreview({ directory, port: 4322, strictPort: true });
  if (shuttingDown) { removeTempArtifactsSync(); process.exit(0); }
} catch (error) {
  console.error(error);
  await shutdown(1);
}
