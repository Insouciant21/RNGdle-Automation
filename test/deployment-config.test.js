import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import configFn from "../cloudflare.config.ts";
import { projectRoot, verifyBuildOutput } from "../scripts/deploy.mjs";

const expectedTextVars = {
  CONTROL_PUBLIC_URL: "https://rngdle.moeblue.top",
  CONTROL_SESSION_DAYS: "7",
  RETRY_MINUTES: "10",
  EMAIL_RETRY_MINUTES: "1",
  POEM_ENABLED: "true",
  POEM_RETRY_MINUTES: "10",
  LLM_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  LLM_MAX_TOKENS: "16384",
  LLM_MAX_ATTEMPTS: "3",
  LLM_THINKING: "max",
  RETURN_LIKES_ENABLED: "true",
  RETURN_LIKES_POLL_MINUTES: "60",
  RETURN_LIKES_MAX_PER_DAY: "10",
  RETURN_LIKES_LOOKBACK_DAYS: "7",
};

function validWorkerConfig() {
  return {
    name: "rngdle-automation",
    domains: ["rngdle.moeblue.top"],
    workersDev: false,
    previewUrls: false,
    triggers: [{ type: "scheduled", schedule: "5 * * * *" }],
    env: {
      EMAIL: {
        type: "send-email",
        allowedSenderAddresses: ["rngdle-automation@notify.moeblue.top"],
      },
      LOGIN_RATE_LIMITER: {
        type: "rate-limit",
        namespace: "1001",
        simple: { limit: 10, period: 60 },
      },
      AUTOMATION: {
        type: "durable-object",
        worker: "rngdle-automation",
        exportName: "Automation",
      },
      ASSETS: { type: "assets" },
      AI: { type: "ai", dev: { remote: true } },
      ...Object.fromEntries(
        Object.entries(expectedTextVars).map(([name, value]) => [name, { type: "text", value }]),
      ),
    },
    exports: { Automation: { type: "durable-object", storage: "sqlite" } },
  };
}

test("cloudflare.config.ts declares committed production vars, domains, and resources without unsafe metadata", async () => {
  const { worker } = await configFn({ mode: "production", isPreview: false });
  assert.equal(worker.name, "rngdle-automation");
  assert.equal(worker.entrypoint, "src/worker.js");
  assert.deepEqual(worker.domains, ["rngdle.moeblue.top"]);
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.deepEqual(worker.triggers, [{ type: "scheduled", schedule: "5 * * * *" }]);
  assert.deepEqual(worker.exports, { Automation: { type: "durable-object", storage: "sqlite" } });
  assert.equal(worker.unsafe, undefined);
  assert.deepEqual(worker.env, validWorkerConfig().env);
});

test("cloudflare.config.ts merges .dev.vars only for local dev and never overrides resource bindings", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-cf-config-test-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(root, ".dev.vars"),
    [
      "CONTROL_PUBLIC_URL=http://localhost:4321",
      "POEM_ENABLED=false",
      "CONTROL_PASSWORD=local-password",
      "EMAIL=should-not-override",
      "AUTOMATION=should-not-override",
    ].join("\n") + "\n",
  );
  await fs.writeFile(
    path.join(root, ".env"),
    "CONTROL_PUBLIC_URL=http://bad.example.com\nSMTP_PASSWORD=should-never-appear\n",
  );

  const previousCwd = process.cwd();
  const previousNodeEnv = process.env.NODE_ENV;
  context.after(() => {
    process.chdir(previousCwd);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });

  process.chdir(root);
  try {
    process.env.NODE_ENV = "development";
    const dev = (await configFn({ mode: "development", isPreview: false })).worker;
    assert.deepEqual(dev.env.CONTROL_PUBLIC_URL, { type: "text", value: "http://localhost:4321" });
    assert.deepEqual(dev.env.POEM_ENABLED, { type: "text", value: "false" });
    assert.deepEqual(dev.env.CONTROL_PASSWORD, { type: "text", value: "local-password" });
    assert.equal(dev.env.SMTP_PASSWORD, undefined);
    assert.equal(dev.env.EMAIL.type, "send-email");
    assert.deepEqual(dev.env.AUTOMATION, validWorkerConfig().env.AUTOMATION);

    process.env.NODE_ENV = "production";
    const guardedBuild = (await configFn({ mode: "development", isPreview: false })).worker;
    assert.deepEqual(guardedBuild.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: expectedTextVars.CONTROL_PUBLIC_URL,
    });
    assert.equal(guardedBuild.env.CONTROL_PASSWORD, undefined);

    delete process.env.NODE_ENV;
    const prod = (await configFn({ mode: "production", isPreview: false })).worker;
    assert.deepEqual(prod.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: expectedTextVars.CONTROL_PUBLIC_URL,
    });
    assert.equal(prod.env.CONTROL_PASSWORD, undefined);

    const preview = (await configFn({ mode: "development", isPreview: true })).worker;
    assert.deepEqual(preview.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: expectedTextVars.CONTROL_PUBLIC_URL,
    });
    assert.equal(preview.env.CONTROL_PASSWORD, undefined);
  } finally {
    process.chdir(previousCwd);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("verifyBuildOutput accepts the committed configuration and rejects drift or unsafe metadata", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-verify-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workerDir = path.join(directory, ".cloudflare/output/v1/workers/default");
  const configPath = path.join(workerDir, "worker.config.json");
  const write = async (value) => {
    await fs.mkdir(workerDir, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(value));
  };

  assert.throws(() => verifyBuildOutput(directory), /Build did not produce/);

  await write(validWorkerConfig());
  assert.doesNotThrow(() => verifyBuildOutput(directory));

  for (const mutate of [
    (config) => { config.domains = ["wrong.example.com"]; },
    (config) => { config.unsafe = { metadata: { keep_bindings: ["plain_text"] } }; },
    (config) => { config.env.CONTROL_PUBLIC_URL.value = "http://localhost:4321"; },
    (config) => { config.env.EXTRA_LOCAL_VAR = { type: "text", value: "leaked" }; },
    (config) => { config.env.RNGDLE_EMAIL = { type: "text", value: "baked@example.com" }; },
    (config) => { delete config.env.AI; },
    (config) => { delete config.triggers; },
  ]) {
    const drifted = validWorkerConfig();
    mutate(drifted);
    await write(drifted);
    assert.throws(() => verifyBuildOutput(directory), /does not match/);
  }

  await write(validWorkerConfig());
  assert.equal(projectRoot, path.resolve(import.meta.dirname, ".."));
});

test("deploy script runs cf build, verifies Build Output, and deploys with --prebuilt", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-deploy-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin);
  await fs.mkdir(path.join(directory, "scripts"), { recursive: true });
  await fs.copyFile(new URL("../scripts/deploy.mjs", import.meta.url), path.join(directory, "scripts/deploy.mjs"));

  await fs.writeFile(path.join(bin, "pnpm"), `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync("commands.jsonl", JSON.stringify(args) + "\\n");
if (args[0] === "exec" && args[1] === "cf" && args[2] === "build") {
  if (process.env.FAIL_BUILD === "true") process.exit(17);
  const config = ${JSON.stringify(validWorkerConfig())};
  if (process.env.MISMATCH_OUTPUT === "true") config.domains = ["wrong.example.com"];
  const dir = ".cloudflare/output/v1/workers/default";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "worker.config.json"), JSON.stringify(config));
}
`, { mode: 0o755 });

  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const script = path.join(directory, "scripts/deploy.mjs");
  const run = (args, extra = {}) =>
    spawnSync(process.execPath, [script, ...args], { cwd: directory, env: { ...env, ...extra }, encoding: "utf8" });
  const recorded = async () =>
    (await fs.readFile(path.join(directory, "commands.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);

  const success = run(["--", "--dry-run"]);
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(await recorded(), [
    ["exec", "cf", "build"],
    ["exec", "cf", "deploy", "--prebuilt", "--dry-run"],
  ]);

  await fs.rm(path.join(directory, "commands.jsonl"));
  const prodRun = run([]);
  assert.equal(prodRun.status, 0, prodRun.stderr);
  assert.deepEqual(await recorded(), [
    ["exec", "cf", "build"],
    ["exec", "cf", "deploy", "--prebuilt"],
  ]);

  await fs.rm(path.join(directory, "commands.jsonl"));
  assert.equal(run([], { FAIL_BUILD: "true" }).status, 17);
  assert.deepEqual(await recorded(), [["exec", "cf", "build"]]);

  await fs.rm(path.join(directory, "commands.jsonl"));
  const mismatch = run([], { MISMATCH_OUTPUT: "true" });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /does not match the committed cloudflare\.config\.ts/);
  assert.deepEqual(await recorded(), [["exec", "cf", "build"]]);
});
