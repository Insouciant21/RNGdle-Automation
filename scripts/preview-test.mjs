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
let cleaned = false;

// Synchronous `exit` hook guarantees temp dir and private JWK are removed even
// when Vite's built-in SIGTERM/stdin handlers call process.exit() directly.
function removeTempArtifactsSync() {
  if (cleaned) return;
  cleaned = true;
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  try { rmSync(keyPathFile, { force: true }); } catch { /* ignore */ }
}
process.once("exit", removeTempArtifactsSync);

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await Promise.race([
      server?.close(),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  } finally {
    removeTempArtifactsSync();
    process.exit(code);
  }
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
} catch (error) {
  console.error(error);
  await shutdown(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.prependListener(signal, () => { void shutdown(0); });
}
