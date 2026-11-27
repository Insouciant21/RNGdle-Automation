import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Explicit selection only: merely having a private file must not change builds.
// Workers Builds can supply a private config as an encrypted build variable if needed.
export function configPath(env = process.env, root = projectRoot) {
  const explicit = env.RNGDLE_CONFIG || env.CLOUDFLARE_WRANGLER_CONFIG;
  if (explicit && env.RNGDLE_CONFIG_JSON) {
    throw new Error("Set only one of RNGDLE_CONFIG and RNGDLE_CONFIG_JSON");
  }
  if (env.RNGDLE_CONFIG_JSON) {
    const target = resolve(root, "wrangler.production.jsonc");
    const config = JSON.parse(env.RNGDLE_CONFIG_JSON);
    writeFileSync(target, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    return target;
  }
  return resolve(root, explicit || "wrangler.jsonc");
}

export function readConfig(file = configPath()) {
  // Keep configs JSON-compatible so CLI tools and build secrets share a format.
  return JSON.parse(readFileSync(file, "utf8"));
}
