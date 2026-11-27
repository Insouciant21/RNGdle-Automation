import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { configPath, readConfig } from "../scripts/lib/deployment-config.mjs";

const rootConfig = JSON.parse(await fs.readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));

test("standard wrangler template keeps dashboard vars and omits routes", () => {
  assert.equal(rootConfig.keep_vars, true);
  assert.equal(rootConfig.vars, undefined);
  assert.equal(rootConfig.routes, undefined);
  assert.equal(rootConfig.env, undefined);
  assert.equal(rootConfig.workers_dev, false);
  assert.deepEqual(rootConfig.send_email, [{ name: "EMAIL" }]);
});

test("private file presence does not silently select production config", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-config-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "wrangler.production.jsonc"), "{}");
  assert.equal(configPath({}, root), path.join(root, "wrangler.jsonc"));
  assert.equal(configPath({ RNGDLE_CONFIG: "wrangler.production.jsonc" }, root), path.join(root, "wrangler.production.jsonc"));
  assert.equal(configPath({ CLOUDFLARE_WRANGLER_CONFIG: "wrangler.production.jsonc" }, root), path.join(root, "wrangler.production.jsonc"));
  assert.throws(() => readConfig(path.join(root, "missing.jsonc")), /ENOENT/);
});

test("CI JSON config is explicitly materialized and conflicting selectors fail", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-config-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { name: "ci-instance", keep_vars: true };
  const file = configPath({ RNGDLE_CONFIG_JSON: JSON.stringify(config) }, root);
  assert.deepEqual(readConfig(file), config);
  assert.throws(() => configPath({ RNGDLE_CONFIG: file, RNGDLE_CONFIG_JSON: "{}" }, root), /only one/);
});

test("deploy script always rebuilds with selected config before deploying and rejects mismatched build output", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-deploy-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin);
  await fs.mkdir(path.join(directory, "scripts/lib"), { recursive: true });
  await fs.copyFile(new URL("../scripts/deploy.mjs", import.meta.url), path.join(directory, "scripts/deploy.mjs"));
  await fs.copyFile(new URL("../scripts/lib/deployment-config.mjs", import.meta.url), path.join(directory, "scripts/lib/deployment-config.mjs"));
  await fs.writeFile(path.join(directory, "wrangler.jsonc"), JSON.stringify(rootConfig));
  const production = { ...rootConfig, workers_dev: false, routes: [{ pattern: "control.example.com", custom_domain: true }] };
  await fs.writeFile(path.join(directory, "wrangler.production.jsonc"), JSON.stringify(production));

  await fs.writeFile(path.join(bin, "pnpm"), `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const selected = process.env.RNGDLE_CONFIG;
fs.appendFileSync("commands.jsonl", JSON.stringify({ args, selected }) + "\\n");
if (args[0] === "run" && args[1] === "build") {
  if (process.env.FAIL_BUILD === "true") process.exit(17);
  fs.mkdirSync("dist/server", { recursive: true });
  const reported = process.env.MISMATCH_OUTPUT === "true" ? path.resolve("wrangler.jsonc") : selected;
  fs.writeFileSync("dist/server/wrangler.json", JSON.stringify({ ...JSON.parse(fs.readFileSync(selected, "utf8")), userConfigPath: reported }));
}
`, { mode: 0o755 });

  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const name of ["RNGDLE_CONFIG", "RNGDLE_CONFIG_JSON", "CLOUDFLARE_WRANGLER_CONFIG"]) delete env[name];
  const script = path.join(directory, "scripts/deploy.mjs");
  const run = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], { cwd: directory, env: { ...env, ...extra }, encoding: "utf8" });

  const success = run(["--config", "wrangler.production.jsonc", "--", "--dry-run"]);
  assert.equal(success.status, 0, success.stderr);
  const commands = (await fs.readFile(path.join(directory, "commands.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(commands.map((entry) => entry.args), [
    ["run", "build"],
    ["exec", "wrangler", "deploy", "--config", path.join(directory, "dist/server/wrangler.json"), "--dry-run"],
  ]);
  assert.equal(commands[0].selected, path.join(directory, "wrangler.production.jsonc"));

  assert.equal(run([], { FAIL_BUILD: "true" }).status, 17);
  const mismatch = run(["--config", "wrangler.production.jsonc"], { MISMATCH_OUTPUT: "true" });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /does not match the selected Wrangler config/);
});
