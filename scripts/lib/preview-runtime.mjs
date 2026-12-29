import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cloudflare as cloudflarePlugin } from "@cloudflare/vite-plugin";

export const projectRoot = path.resolve(import.meta.dirname, "../..");

/**
 * Copies the built `.cloudflare/output` into an isolated temporary directory and
 * sanitizes `worker.config.json` so local preview NEVER:
 * - inherits `{ type: "secret" }` deploy placeholders or secret_text values;
 * - keeps production `domains`, `unsafe`, or `ACCESS_LOCAL_*` overrides;
 * - points its `AUTOMATION` DO binding at a different script's namespace;
 * - keeps the `AI` binding (remote Workers AI) unless explicitly requested.
 *
 * Callers inject local-only `text` bindings explicitly via `extraTextEnv`.
 */
export async function prepareIsolatedWorkerConfig({
  directory,
  workerName,
  sourceRoot = projectRoot,
  extraTextEnv = {},
  keepAi = false,
}) {
  const sourceOutput = path.join(sourceRoot, ".cloudflare/output");
  try {
    await fs.access(path.join(sourceOutput, "v1/workers/default/worker.config.json"));
  } catch {
    throw new Error("Built worker config not found under .cloudflare/output; run `pnpm run build` first.");
  }
  await fs.cp(sourceOutput, path.join(directory, ".cloudflare/output"), { recursive: true });

  const workerDir = path.join(directory, ".cloudflare/output/v1/workers/default");
  const configPath = path.join(workerDir, "worker.config.json");
  const original = JSON.parse(await fs.readFile(configPath, "utf8"));
  const env = {};

  for (const [name, binding] of Object.entries(original.env ?? {})) {
    if (binding?.type === "secret" || binding?.type === "secret_text") continue;
    if (name.startsWith("ACCESS_LOCAL")) continue;
    env[name] = binding && typeof binding === "object" ? structuredClone(binding) : binding;
  }
  if (env.AUTOMATION?.type === "durable-object") {
    env.AUTOMATION = { ...env.AUTOMATION, worker: workerName };
  }
  if (env.DAILY_WORKFLOW?.type === "workflow") {
    env.DAILY_WORKFLOW = { ...env.DAILY_WORKFLOW, worker: workerName };
  }
  if (!keepAi) delete env.AI;

  for (const [name, value] of Object.entries(extraTextEnv)) {
    if (value === undefined || value === null) continue;
    env[name] = { type: "text", value: String(value) };
  }

  const sanitized = {
    ...original,
    name: workerName,
    domains: undefined,
    unsafe: undefined,
    // Ensure Vite's preview mode always treats this worker as having a user
    // module bundle (partial manifest scanned from bundle/ by build-output-utils),
    // never falling back to an assets-only worker if a prior tool omitted manifest.
    manifest: original.manifest ?? { type: "partial", mainModule: "entry.mjs", modules: {} },
    env,
  };
  await fs.writeFile(configPath, JSON.stringify(sanitized, null, 2));
  return { configPath, config: sanitized };
}

export async function startIsolatedVitePreview({
  directory,
  port,
  persistSubdir = "state",
  strictPort = true,
}) {
  // Resolve Vite from the Astro Cloudflare adapter so preview uses the same
  // Vite instance as the Cloudflare plugin without needing a direct dep.
  const require = createRequire(import.meta.url);
  const adapterPkg = require.resolve("@astrojs/cloudflare/package.json", { paths: [projectRoot] });
  const viteEntry = createRequire(adapterPkg).resolve("vite");
  const { preview } = await import(pathToFileURL(viteEntry).href);

  return preview({
    configFile: false,
    root: directory,
    // Critical: never load .env / .env.local / .env.production from any directory.
    envDir: false,
    mode: "production",
    appType: "custom",
    logLevel: "info",
    preview: { host: "::1", port, strictPort, open: false },
    plugins: [
      cloudflarePlugin({
        inspectorPort: false,
        remoteBindings: false,
        persistState: { path: path.join(directory, persistSubdir) },
        types: { generate: false, includeRuntime: false },
      }),
    ],
  });
}
