import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("Worker initialization uses .dev.vars, keeps credentials private, and ignores .env", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-init-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.copyFile(new URL("../.dev.vars.example", import.meta.url), path.join(directory, ".dev.vars"));
  await fs.writeFile(path.join(directory, ".env"), "SMTP_PASSWORD=unused-legacy-password\n");
  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: path.join(directory, "credentials.json") };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, env, encoding: "utf8" });
  const result = run("init", "https://control.example.com");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /unused-legacy-password|replace-with-control-password/);
  const read = async (file) => JSON.parse(await fs.readFile(path.join(directory, file), "utf8"));
  const config = await read("data/cloudflare-config.json");
  assert.equal(config.mail.from, "rngdle-automation@notify.moeblue.top");
  assert.deepEqual(config.mail.to, ["receiver@example.com"]);
  assert.equal(config.likes.pollMinutes, 60);
  assert.equal(config.storage, undefined);
  assert.deepEqual(Object.keys(config.control).sort(), ["publicUrl", "sessionDays"]);
  assert.doesNotMatch(JSON.stringify(config), /replace-with-control-password/);
  assert.equal((await read("data/cloudflare-secrets.json")).CONTROL_PASSWORD, "replace-with-control-password");
  const credentials = await read("credentials.json");
  assert.equal(credentials.origin, "https://control.example.com");
  assert.equal(credentials.token, "replace-with-a-random-32-byte-hex-string");
  assert.equal((await fs.stat(path.join(directory, "data/cloudflare-secrets.json"))).mode & 0o777, 0o600);

  const local = run("secrets", "--local");
  assert.equal(local.status, 0, local.stderr);
  const variables = parseEnv(await fs.readFile(path.join(directory, ".dev.vars"), "utf8"));
  assert.equal(variables.CONTROL_PUBLIC_URL, "https://control.example.com");
  assert.equal(variables.ADMIN_TOKEN, credentials.token);
  assert.equal(variables.CONFIG_JSON, undefined);
  assert.equal(variables.CONTROL_PASSWORD, "replace-with-control-password");
});

test("Remote secrets upload invokes cf workers secrets bulk-edit via private file, never argv", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-secrets-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin);
  await fs.copyFile(new URL("../.dev.vars.example", import.meta.url), path.join(directory, ".dev.vars"));
  await fs.writeFile(path.join(bin, "pnpm"), `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync("commands.jsonl", JSON.stringify(args) + "\\n");
const fileIndex = args.indexOf("--file");
if (args.includes("bulk-edit") && fileIndex !== -1) {
  fs.writeFileSync("uploaded.json", fs.readFileSync(args[fileIndex + 1], "utf8"));
  process.stdout.write(JSON.stringify({ ok: true }));
}
`, { mode: 0o755 });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    ADMIN_CREDENTIALS: path.join(directory, "credentials.json"),
    CLOUDFLARE_WORKER_NAME: "custom-worker",
  };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, env, encoding: "utf8" });
  const init = run("init", "https://control.example.com");
  assert.equal(init.status, 0, init.stderr);

  const upload = run("secrets");
  assert.equal(upload.status, 0, upload.stderr);
  assert.match(upload.stdout, /custom-worker/);

  const commands = (await fs.readFile(path.join(directory, "commands.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(0, 6), ["exec", "cf", "workers", "secrets", "bulk-edit", "--worker"]);
  assert.equal(commands[0][6], "custom-worker");
  assert.doesNotMatch(commands[0].join(" "), /replace-with-control-password/);

  const uploaded = JSON.parse(await fs.readFile(path.join(directory, "uploaded.json"), "utf8"));
  assert.deepEqual(uploaded.secrets.CONTROL_PASSWORD, { type: "secret_text", text: "replace-with-control-password" });
  assert.deepEqual(uploaded.secrets.RNGDLE_EMAIL, { type: "secret_text", text: "player@example.com" });
});

test("Legacy backups exported via secrets --local drop retired model and thinking values", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-legacy-secrets-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.copyFile(new URL("../.dev.vars.example", import.meta.url), path.join(directory, ".dev.vars"));

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: path.join(directory, "credentials.json") };
  const init = spawnSync(process.execPath, [script, "init", "https://control.example.com"], { cwd: directory, env, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  const legacyBackup = JSON.parse(await fs.readFile(path.join(directory, "data/cloudflare-config.json"), "utf8"));
  legacyBackup.llm = { model: "deepseek-flash", thinking: "enabled" };
  await fs.writeFile(path.join(directory, "legacy-backup.json"), JSON.stringify(legacyBackup));

  const exported = spawnSync(process.execPath, [script, "secrets", "legacy-backup.json", "--local"], { cwd: directory, env, encoding: "utf8" });
  assert.equal(exported.status, 0, exported.stderr);
  const variables = parseEnv(await fs.readFile(path.join(directory, ".dev.vars"), "utf8"));
  assert.equal(variables.LLM_MODEL, undefined);
  assert.equal(variables.LLM_THINKING, undefined);

  const { workerConfig } = await import("../src/cloud/config.js");
  const config = await workerConfig(variables);
  assert.equal(config.llm.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.equal(config.llm.thinking, "max");
});
