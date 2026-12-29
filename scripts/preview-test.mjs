import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cloudflare as cloudflarePlugin } from "@cloudflare/vite-plugin";
import { generateKeyPair, exportJWK } from "jose";
import { fixtureConfig } from "../test/helpers/cloud-fixture.js";
import { configToEnv } from "../src/cloud/config.js";

const projectRoot = path.resolve(import.meta.dirname, "..");

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-workers-test-"));
const resultsDir = path.join(projectRoot, "test-results");
const keyPathFile = path.join(resultsDir, ".e2e-key-path");
let server;

async function cleanup(code = 0) {
  try {
    await server?.close();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(keyPathFile, { force: true });
    process.exit(code);
  }
}

try {
  const sourceOutput = path.join(projectRoot, ".cloudflare/output");
  await fs.cp(sourceOutput, path.join(directory, ".cloudflare/output"), { recursive: true });

  const workerDir = path.join(directory, ".cloudflare/output/v1/workers/default");
  const configPath = path.join(workerDir, "worker.config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  // Generate a fresh RS256 keypair per E2E run. Private key stays outside the
  // repo (0600 temp file) and never enters the Worker environment.
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...await exportJWK(publicKey), kid: "e2e-key", alg: "RS256", use: "sig" };
  const privateJwk = { ...await exportJWK(privateKey), kid: "e2e-key", alg: "RS256" };
  await fs.rm(keyPathFile, { force: true });
  await fs.mkdir(resultsDir, { recursive: true });
  await fs.writeFile(path.join(directory, "e2e-private.jwk.json"), JSON.stringify(privateJwk), { mode: 0o600 });
  await fs.writeFile(keyPathFile, path.join(directory, "e2e-private.jwk.json"), { mode: 0o600 });

  const testVars = {
    ...configToEnv(fixtureConfig),
    CONTROL_PUBLIC_URL: "http://[::1]:4322",
    ACCESS_AUD: "e2e-browser-aud",
    ACCESS_ADMIN_AUD: "e2e-admin-aud",
    ACCESS_LOCAL_DEV_MODE: "1",
    ACCESS_LOCAL_JWKS_JSON: JSON.stringify({ keys: [publicJwk] }),
  };
  const env = { ...config.env };
  if (env.AUTOMATION) env.AUTOMATION = { ...env.AUTOMATION, worker: "rngdle-runtime-test" };
  for (const [key, value] of Object.entries(testVars)) {
    env[key] = { type: "text", value: String(value) };
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("ACCESS_LOCAL")) delete env[key];
  }
  // Re-assign explicit test values for local bindings after removing any built ones.
  for (const key of ["ACCESS_LOCAL_DEV_MODE", "ACCESS_LOCAL_JWKS_JSON"]) {
    env[key] = { type: "text", value: testVars[key] };
  }
  // Keep browser tests isolated from real model inference.
  delete env.AI;
  await fs.writeFile(configPath, JSON.stringify({
    ...config,
    name: "rngdle-runtime-test",
    domains: undefined,
    unsafe: undefined,
    env,
  }));

  // Resolve Vite from the Astro Cloudflare adapter so preview uses the same
  // Vite instance as the Cloudflare plugin without needing a direct dep.
  const require = createRequire(import.meta.url);
  const adapterPkg = require.resolve("@astrojs/cloudflare/package.json");
  const viteEntry = createRequire(adapterPkg).resolve("vite");
  const { preview } = await import(pathToFileURL(viteEntry).href);

  server = await preview({
    configFile: false,
    root: directory,
    envDir: false,
    mode: "production",
    appType: "custom",
    logLevel: "info",
    preview: { host: "::1", port: 4322, strictPort: true, open: false },
    plugins: [
      cloudflarePlugin({
        inspectorPort: false,
        remoteBindings: false,
        persistState: { path: path.join(directory, "state") },
        types: { generate: false, includeRuntime: false },
      }),
    ],
  });
} catch (error) {
  console.error(error);
  await cleanup(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { void cleanup(0); });
}
