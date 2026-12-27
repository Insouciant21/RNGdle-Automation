import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cloudflare as cloudflarePlugin } from "@cloudflare/vite-plugin";
import { fixtureConfig } from "../test/helpers/cloud-fixture.js";
import { configToEnv } from "../src/cloud/config.js";

const projectRoot = path.resolve(import.meta.dirname, "..");

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-workers-test-"));
let server;

async function cleanup(code = 0) {
  try {
    await server?.close();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    process.exit(code);
  }
}

try {
  const sourceOutput = path.join(projectRoot, ".cloudflare/output");
  await fs.cp(sourceOutput, path.join(directory, ".cloudflare/output"), { recursive: true });

  const workerDir = path.join(directory, ".cloudflare/output/v1/workers/default");
  const configPath = path.join(workerDir, "worker.config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  const testVars = {
    ...configToEnv(fixtureConfig),
    CONTROL_PASSWORD: "control-test-password",
    ADMIN_TOKEN: "e2e-admin-token",
    CONTROL_PUBLIC_URL: "http://[::1]:4322",
  };
  const env = { ...config.env };
  if (env.AUTOMATION) env.AUTOMATION = { ...env.AUTOMATION, worker: "rngdle-runtime-test" };
  for (const [key, value] of Object.entries(testVars)) {
    env[key] = { type: "text", value: String(value) };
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
