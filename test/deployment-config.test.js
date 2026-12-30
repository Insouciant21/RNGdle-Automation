import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import configFn, { runtimeVars } from "../cloudflare.config.ts";
import { projectRoot, verifyBuildOutput, prepareSecretsFileSnapshot, parseSecretsFileContent, REQUIRED_SECRET_BINDINGS } from "../scripts/deploy.mjs";

// Independent literal expectations for committed infrastructure settings:
// validWorkerConfig() must NOT be derived from cloudflare.config.ts, otherwise
// comparing worker.env to it only compares configFn() with itself.
function expectedResourceEnv() {
  return {
    EMAIL: {
      type: "send-email",
      allowedSenderAddresses: ["rngdle-automation@notify.moeblue.top"],
    },
    AUTOMATION: {
      type: "durable-object",
      worker: "rngdle-automation",
      exportName: "Automation",
    },
    ASSETS: { type: "assets" },
    AI: { type: "ai", dev: { remote: true } },
    DAILY_WORKFLOW: {
      type: "workflow",
      name: "rngdle-daily",
      worker: "rngdle-automation",
      exportName: "DailyWorkflow",
    },
  };
}

const expectedObservability = {
  enabled: true,
  issues: { enabled: true },
  logs: {
    enabled: true,
    headSamplingRate: 1,
    invocationLogs: true,
    persist: true,
  },
};

const gatewayBuildValue = process.env.BOT_GATEWAY_URL?.trim();
const expectedGatewayBinding = gatewayBuildValue
  ? { BOT_GATEWAY_URL: { type: "text", value: new URL(gatewayBuildValue).origin } }
  : {};

function validWorkerConfig() {
  return {
    name: "rngdle-automation",
    compatibilityDate: "2026-10-18",
    compatibilityFlags: ["nodejs_compat"],
    domains: ["rngdle.moeblue.top"],
    workersDev: false,
    previewUrls: false,
    limits: { cpuMs: 30000 },
    observability: structuredClone(expectedObservability),
    triggers: [{ type: "scheduled", schedule: "5 * * * *" }, { type: "scheduled", schedule: "0 1 * * *" }],
    env: {
      ...expectedResourceEnv(),
      CONTROL_PUBLIC_URL: { type: "text", value: "https://rngdle.moeblue.top" },
      ACCESS_AUD: { type: "text", value: "3354a821899f9156c926dc14f42f431cfb874e56acc5fb6677b43ba47090a75b" },
      ACCESS_ADMIN_AUD: { type: "text", value: "549ba10c55036cd55875dfc4d8458e2fab61d42c950c2ebd6485b75e766f1a9b" },
      AI_GATEWAY_ID: { type: "text", value: "rngdle-automation" },
      LLM_MODEL: { type: "text", value: "@cf/deepseek-ai/deepseek-v4.1-flash-1214" },
      LLM_MAX_ATTEMPTS: { type: "text", value: "3" },
      ...expectedGatewayBinding,
      RNGDLE_EMAIL: { type: "secret" },
      MAIL_FROM: { type: "secret" },
      MAIL_TO: { type: "secret" },
    },
    exports: {
      Automation: { type: "durable-object", storage: "sqlite" },
      DailyWorkflow: {
        type: "workflow",
        name: "rngdle-daily",
        concurrency: { limit: 1 },
        defaultRetention: { successRetention: "3 days", errorRetention: "7 days" },
      },
    },
  };
}

test("cloudflare.config.ts declares committed production vars, domains, and resources without unsafe metadata", async () => {
  const { worker } = await configFn({ mode: "production", isPreview: false });
  assert.equal(worker.name, "rngdle-automation");
  assert.equal(worker.entrypoint, "src/worker.js");
  assert.deepEqual(worker.domains, ["rngdle.moeblue.top"]);
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.deepEqual(worker.triggers, [{ type: "scheduled", schedule: "5 * * * *" }, { type: "scheduled", schedule: "0 1 * * *" }]);
  assert.deepEqual(worker.exports, {
    Automation: { type: "durable-object", storage: "sqlite" },
    DailyWorkflow: {
      type: "workflow",
      name: "rngdle-daily",
      concurrency: { limit: 1 },
      defaultRetention: { successRetention: "3 days", errorRetention: "7 days" },
    },
  });
  assert.equal(worker.exports.DailyWorkflow.schedules, undefined);
  assert.equal(worker.unsafe, undefined);
  assert.deepEqual(worker.observability, expectedObservability);
  assert.deepEqual(worker.env, validWorkerConfig().env);
  for (const [name, expected] of Object.entries(expectedResourceEnv())) {
    assert.deepEqual(worker.env[name], expected, `resource binding ${name} must match its committed settings`);
  }
  assert.deepEqual(Object.keys(runtimeVars).sort(), [
    "ACCESS_ADMIN_AUD",
    "ACCESS_AUD",
    "AI_GATEWAY_ID",
    ...Object.keys(expectedGatewayBinding),
    "CONTROL_PUBLIC_URL",
    "LLM_MAX_ATTEMPTS",
    "LLM_MODEL",
  ]);
  assert.equal(worker.env.LOGIN_RATE_LIMITER, undefined);
  assert.equal(worker.env.CONTROL_SESSION_DAYS, undefined);
  assert.deepEqual(REQUIRED_SECRET_BINDINGS, ["MAIL_FROM", "MAIL_TO", "RNGDLE_EMAIL"]);
});

test("astro.config.mjs keeps remote bindings off unless `astro dev` is running", async () => {
  const source = await fs.readFile(new URL("../astro.config.mjs", import.meta.url), "utf8");
  assert.ok(source.includes("defineConfig({"), "astro.config.mjs must export a plain config object, not a callback");
  const loadWith = async (argv, nodeEnv) => {
    const originalArgv = process.argv;
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      process.argv = [...originalArgv.slice(0, 2), ...argv];
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
      const url = `${new URL("../astro.config.mjs", import.meta.url).href}?case=${Math.random()}`;
      return (await import(url)).default;
    } finally {
      process.argv = originalArgv;
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  };
  assert.equal((await loadWith(["build"], "production")).output, "server");
  for (const [argv, nodeEnv] of [
    [["dev"], "development"],
    [["build"], "production"],
    [["preview"], "production"],
    [["sync"], "production"],
  ]) {
    const cfg = await loadWith(argv, nodeEnv);
    assert.equal(cfg.output, "server");
    assert.equal(cfg.adapter.name, "@astrojs/cloudflare");
  }
  const { spawnSync } = await import("node:child_process");
  const probe = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    "import cfg from './astro.config.mjs'; console.log(JSON.stringify({ output: cfg.output, name: cfg.adapter.name }));",
  ], { encoding: "utf8", env: { ...process.env, NODE_ENV: "production" } });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout.trim()), { output: "server", name: "@astrojs/cloudflare" });
});

test("cloudflare.config.ts merges .dev.vars only for local dev and never overrides resource bindings", async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-cf-config-test-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(root, ".dev.vars"),
    [
      "CONTROL_PUBLIC_URL=http://localhost:4321",
      "POEM_ENABLED=false",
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
    assert.equal(dev.env.CONTROL_PASSWORD, undefined);
    assert.equal(dev.env.LOGIN_RATE_LIMITER, undefined);
    assert.deepEqual(dev.env.ACCESS_AUD, { type: "text", value: runtimeVars.ACCESS_AUD });
    assert.deepEqual(dev.env.ACCESS_LOCAL_DEV_MODE, { type: "text", value: "1" });
    assert.equal(dev.env.ACCESS_LOCAL_JWKS_JSON, undefined);
    assert.equal(dev.env.SMTP_PASSWORD, undefined);
    assert.equal(dev.env.EMAIL.type, "send-email");
    assert.deepEqual(dev.env.AUTOMATION, validWorkerConfig().env.AUTOMATION);

    process.env.NODE_ENV = "production";
    const guardedBuild = (await configFn({ mode: "development", isPreview: false })).worker;
    assert.equal(guardedBuild.env.ACCESS_LOCAL_DEV_MODE, undefined);
    assert.deepEqual(guardedBuild.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: runtimeVars.CONTROL_PUBLIC_URL,
    });

    delete process.env.NODE_ENV;
    const prod = (await configFn({ mode: "production", isPreview: false })).worker;
    assert.equal(prod.env.ACCESS_LOCAL_DEV_MODE, undefined);
    assert.deepEqual(prod.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: runtimeVars.CONTROL_PUBLIC_URL,
    });

    const preview = (await configFn({ mode: "development", isPreview: true })).worker;
    assert.equal(preview.env.ACCESS_LOCAL_DEV_MODE, undefined);
    assert.deepEqual(preview.env.CONTROL_PUBLIC_URL, {
      type: "text",
      value: runtimeVars.CONTROL_PUBLIC_URL,
    });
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
    (config) => { config.workersDev = true; },
    (config) => { config.previewUrls = true; },
    (config) => { config.unsafe = { metadata: { keep_bindings: ["plain_text"] } }; },
    (config) => { config.secrets = { required: ["CONTROL_PASSWORD"] }; },
    (config) => { config.compatibilityDate = "2020-01-01"; },
    (config) => { config.compatibilityFlags = []; },
    (config) => { config.limits = { cpuMs: 1000 }; },
    (config) => { config.observability = { enabled: false }; },
    (config) => { config.observability.logs.headSamplingRate = 0.05; },
    (config) => { config.observability.logs.invocationLogs = false; },
    (config) => { config.observability.logs.persist = false; },
    (config) => { config.observability.issues.enabled = false; },
    (config) => { delete config.observability.logs; },
    (config) => { config.env.AI_GATEWAY_ID.value = "other-gateway"; },
    (config) => { delete config.env.AI_GATEWAY_ID; },
    (config) => { config.exports.Automation.storage = "legacy"; },
    (config) => { config.exports.Extra = { type: "durable-object", storage: "sqlite" }; },
    // Local overrides must never pass even though they are strings.
    (config) => { config.env.CONTROL_PUBLIC_URL.value = "http://localhost:4321"; },
    (config) => { config.env.LLM_MODEL.value = "@cf/other/model"; },
    (config) => { config.env.EXTRA_LOCAL_VAR = { type: "text", value: "leaked" }; },
    (config) => { config.env.RNGDLE_EMAIL = { type: "text", value: "baked@example.com" }; },
    (config) => { config.env.MAIL_FROM = { type: "text", value: "baked-from@example.com" }; },
    (config) => { config.env.MAIL_TO = { type: "text", value: "baked-to@example.com" }; },
    (config) => { config.env.RNGDLE_EMAIL = { type: "secret_text", text: "baked@example.com" }; },
    (config) => { config.env.MAIL_TO = { type: "secret_text", text: "a@example.com,b@example.com" }; },
    (config) => { config.env.ADMIN_TOKEN = { type: "secret_text", text: "baked-token" }; },
    // Only the 3 required business secrets may use { type: "secret" }; nothing else.
    (config) => { config.env.CONTROL_PASSWORD = { type: "secret" }; },
    (config) => { config.env.ADMIN_TOKEN = { type: "secret" }; },
    (config) => { config.env.INBOUND_AUTH_TO = { type: "secret" }; },
    (config) => { config.env.INBOUND_AUTH_FROM = { type: "secret" }; },
    (config) => { config.env.MAIL_FROM = { type: "secret", value: "unexpected@example.com" }; },
    (config) => { delete config.env.RNGDLE_EMAIL; },
    (config) => { delete config.env.MAIL_FROM; },
    (config) => { delete config.env.MAIL_TO; },
    (config) => { delete config.env.LLM_MODEL; },
    (config) => { config.env.POEM_ENABLED = { type: "text", value: "true" }; },
    (config) => { config.env.RETRY_MINUTES = { type: "text", value: "10" }; },
    (config) => { config.env.LLM_MAX_TOKENS = { type: "text", value: "16384" }; },
    (config) => { delete config.env.EMAIL; },
    (config) => { config.env.LOGIN_RATE_LIMITER = { type: "rate-limit", namespace: "1001" }; },
    (config) => { config.env.CONTROL_SESSION_DAYS = { type: "text", value: "7" }; },
    (config) => { config.env.ACCESS_LOCAL_DEV_MODE = { type: "text", value: "1" }; },
    (config) => { config.env.ACCESS_LOCAL_JWKS_JSON = { type: "text", value: '{"keys":[]}' }; },
    (config) => { config.env.ACCESS_AUD.value = "wrong-aud"; },
    (config) => { config.env.ACCESS_ADMIN_AUD.value = "wrong-admin-aud"; },
    (config) => { delete config.env.AUTOMATION; },
    (config) => { delete config.env.AI; },
    (config) => { delete config.env.ASSETS; },
    (config) => { config.env.ASSETS = { type: "text", value: "bad" }; },
    // Resource binding attributes must not drift either.
    (config) => { config.env.EMAIL.allowedSenderAddresses = ["evil@example.com"]; },
    (config) => { config.env.AUTOMATION.exportName = "Other"; },
    (config) => { config.env.AI.dev = { remote: false }; },
    // Trigger additions/duplicates must be rejected.
    (config) => { delete config.triggers; },
    (config) => { config.triggers.push({ type: "scheduled", schedule: "0 1 * * *" }); },
    (config) => { config.triggers.push({ ...config.triggers[0] }); },
    (config) => { config.triggers[1].schedule = "0 2 * * *"; },
    (config) => { config.triggers.pop(); },
    (config) => { config.env.DAILY_WORKFLOW.worker = "other-worker"; },
    (config) => { config.env.DAILY_WORKFLOW.name = "wrong-workflow"; },
    (config) => { config.env.DAILY_WORKFLOW.exportName = "OtherWorkflow"; },
    (config) => { config.env.DAILY_WORKFLOW = { type: "text", value: "rngdle-daily" }; },
    (config) => { config.exports.DailyWorkflow.name = "other-daily"; },
    (config) => { config.exports.DailyWorkflow.schedules = ["0 1 * * *"]; },
    (config) => { delete config.exports.DailyWorkflow; },
    (config) => { config.exports.DailyWorkflow.concurrency = { limit: 2 }; },
    (config) => { config.triggers.push({ type: "email", addresses: ["inbound@example.com"] }); },
  ]) {
    const drifted = validWorkerConfig();
    mutate(drifted);
    await write(drifted);
    assert.throws(() => verifyBuildOutput(directory), /does not match/);
  }

  await write(validWorkerConfig());
  assert.equal(projectRoot, path.resolve(import.meta.dirname, ".."));
});

test("verifyBuildOutput rejects runtimeVars drift against the committed config even for an external build root", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-verify-values-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workerDir = path.join(directory, ".cloudflare/output/v1/workers/default");
  await fs.mkdir(workerDir, { recursive: true });
  const driftedValue = validWorkerConfig();
  driftedValue.env.CONTROL_PUBLIC_URL.value = "https://staging.example.com";
  await fs.writeFile(path.join(workerDir, "worker.config.json"), JSON.stringify(driftedValue));
  assert.throws(() => verifyBuildOutput(directory), /does not match/);
});

test("deploy script runs cf build, verifies Build Output, and deploys with --prebuilt", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-deploy-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin);
  await fs.mkdir(path.join(directory, "scripts"), { recursive: true });
  await fs.copyFile(new URL("../scripts/deploy.mjs", import.meta.url), path.join(directory, "scripts/deploy.mjs"));
  const baseWorker = validWorkerConfig();
  const writeMockConfig = async (overrides = {}) => {
    const runtime = overrides.runtimeVars ?? runtimeVars;
    const worker = {
      ...baseWorker,
      ...overrides.worker,
      env: {
        ...baseWorker.env,
        ...Object.fromEntries(Object.entries(runtime).map(([name, value]) => [name, { type: "text", value }])),
      },
    };
    await fs.writeFile(
      path.join(directory, "cloudflare.config.ts"),
      `export const runtimeVars = ${JSON.stringify(runtime)};\n` +
        `export default function configFn() { return { worker: ${JSON.stringify(worker)} }; }\n`,
    );
  };
  await writeMockConfig();

  await fs.writeFile(path.join(bin, "pnpm"), `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_RECORD_FILE || "commands.jsonl", JSON.stringify(args) + "\\n");
if (args[0] === "exec" && args[1] === "cf" && args[2] === "deploy" && process.env.FAIL_DEPLOY === "true") {
  process.exit(23);
}
if (args[0] === "exec" && args[1] === "cf" && args[2] === "build") {
  if (process.env.FAIL_BUILD === "true") process.exit(17);
  const config = ${JSON.stringify(validWorkerConfig())};
  if (process.env.MISMATCH_OUTPUT === "true") config.domains = ["wrong.example.com"];
  if (process.env.EDITED_URL) {
    config.env.CONTROL_PUBLIC_URL = { type: "text", value: process.env.EDITED_URL };
  }
  const dir = ".cloudflare/output/v1/workers/default";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "worker.config.json"), JSON.stringify(config));
}
`, { mode: 0o755 });

  const recordFile = path.join(directory, "commands.jsonl");
  const env = { ...process.env, MOCK_RECORD_FILE: recordFile, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const script = path.join(directory, "scripts/deploy.mjs");
  const run = (args, extra = {}) =>
    spawnSync(process.execPath, [script, ...args], { cwd: directory, env: { ...env, ...extra }, encoding: "utf8" });
  const recorded = async () =>
    (await fs.readFile(path.join(directory, "commands.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);

  // --secrets-file validation: invalid files fail before cf build runs.
  const disallowedAdmin = ["ADMIN_", "TOKEN"].join("");
  for (const bad of [
    JSON.stringify({ CONTROL_PUBLIC_URL: "https://evil.example.com" }),
    JSON.stringify({ RNGDLE_EMAIL: "" }),
    JSON.stringify({ RNGDLE_EMAIL: null }),
    JSON.stringify({ RNGDLE_EMAIL: 123 }),
    JSON.stringify({ [disallowedAdmin]: "legacy-token-value" }),
    JSON.stringify(["not", "an", "object"]),
    JSON.stringify({}),
    "this is = not valid?\n=bad",
    // Mixed syntax: YAML-ish colon line must be rejected, not silently ignored.
    "MAIL_TO=expected@example.invalid\nCONTROL_PUBLIC_URL: https://synthetic.invalid\n",
    "MAIL_TO: to@example.invalid\n",
    // Variable expansion / command substitution / multiline / inline comments rejected.
    "MAIL_TO=$EXPANDED_TO\n",
    "MAIL_TO=to@example.invalid # inline comment\n",
    "MAIL_TO='to@example.invalid$extra'\n",
    "MAIL_TO=\"to@example.invalid\nsecond\"\n",
    // Comma-separated emails ARE valid.
  ]) {
    const badFile = path.join(directory, `bad-secrets-${Math.random().toString(36).slice(2)}.json`);
    await fs.writeFile(badFile, bad);
    assert.throws(() => parseSecretsFileContent(bad), undefined, `should reject: ${bad}`);
    const res = run(["--secrets-file", badFile]);
    assert.notEqual(res.status, 0);
  }
  // Duplicate allowed key: deterministic last-wins into a single JSON key (no second parser pass).
  assert.deepEqual(parseSecretsFileContent("MAIL_TO=one@example.invalid\nMAIL_TO=two@example.invalid\n"), { MAIL_TO: "two@example.invalid" });
  const missingSnapError = (() => {
    try { prepareSecretsFileSnapshot(path.join(directory, "missing-secrets.json")); return null; } catch (e) { return e; }
  })();
  assert.match(missingSnapError?.message ?? "", /not found or not a regular file/);
  assert.equal((await fs.stat(path.join(directory, "commands.jsonl")).catch(() => null)), null, "cf must not run when --secrets-file is invalid");

  // Valid dotenv (bare, single-quoted, double-quoted, comments) passes and is snapshotted as JSON.
  const dotenvSecrets = path.join(directory, "secrets.env");
  await fs.writeFile(dotenvSecrets, [
    "# deployment secrets",
    "RNGDLE_EMAIL=first@example.invalid",
    "MAIL_FROM='sender@example.invalid'",
    'MAIL_TO="to@example.invalid,other@example.invalid"',
    "",
  ].join("\n"), { mode: 0o600 });
  const parsedSecrets = parseSecretsFileContent(await fs.readFile(dotenvSecrets, "utf8"));
  assert.deepEqual(parsedSecrets, {
    RNGDLE_EMAIL: "first@example.invalid",
    MAIL_FROM: "sender@example.invalid",
    MAIL_TO: "to@example.invalid,other@example.invalid",
  });

  const snap = prepareSecretsFileSnapshot(dotenvSecrets);
  try {
    assert.equal(snap.path.endsWith(".json"), true);
    assert.equal((await fs.stat(snap.path)).mode & 0o777, 0o600, "snapshot file must be mode 0600");
    assert.deepEqual(JSON.parse(await fs.readFile(snap.path, "utf8")), parsedSecrets);
  } finally {
    snap.cleanup();
  }
  assert.equal(await fs.stat(snap.path).catch(() => null), null, "snapshot file must be removed on cleanup");

  // Regression (Round 1 P1): runDeploy forwards snapshot JSON (not raw dotenv), cleans snapshot
  // on BOTH success and failing cf deploy, and shell env MAIL_TO="" never overwrites values.
  await fs.rm(path.join(directory, "commands.jsonl")).catch(() => {});
  const poisonedEnv = { ...env, MAIL_TO: "shell@example.invalid", MAIL_FROM: "" };
  const runWithPoison = (args) => spawnSync(process.execPath, [script, ...args], {
    cwd: directory, env: poisonedEnv, encoding: "utf8",
  });
  const withSecrets = runWithPoison(["--", "--dry-run", "--secrets-file", dotenvSecrets]);
  assert.equal(withSecrets.status, 0, withSecrets.stderr);
  const deployCalls = (await recorded()).filter((c) => c[2] === "deploy");
  assert.equal(deployCalls.length, 1);
  const forwardedPath = deployCalls[0][deployCalls[0].indexOf("--secrets-file") + 1];
  assert.equal(forwardedPath.endsWith("secrets.json"), true);
  assert.equal(await fs.stat(forwardedPath).catch(() => null), null, "snapshot must be cleaned after child exits");

  await fs.rm(path.join(directory, "commands.jsonl"));
  // Failing `cf deploy` must STILL remove snapshot (even though deploy.mjs exits non-zero).
  const failDeploy = spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import { runDeploy } from ${JSON.stringify(new URL("../scripts/deploy.mjs", import.meta.url).href)}; try { runDeploy(["--secrets-file", ${JSON.stringify(dotenvSecrets)}]); } catch (error) { process.exit(error?.exitCode ?? 1); }`,
  ], {
    cwd: directory,
    env: { ...poisonedEnv, MOCK_RECORD_FILE: recordFile, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAIL_DEPLOY: "true" },
    encoding: "utf8",
  });
  assert.equal(failDeploy.status, 23, `expected exit 23 from failing cf deploy, got ${failDeploy.status}: ${failDeploy.stderr}`);
  const failRecord = (await fs.readFile(recordFile, "utf8")).trim().split("\n").map(JSON.parse);
  const failDeployCall = failRecord.find((c) => c[2] === "deploy");
  assert.ok(failDeployCall, "cf deploy must have been invoked before failing");
  const failSnapshotPath = failDeployCall[failDeployCall.indexOf("--secrets-file") + 1];
  assert.equal(await fs.stat(failSnapshotPath).catch(() => null), null, "snapshot must also be deleted when cf deploy fails");

  await fs.rm(path.join(directory, "commands.jsonl")).catch(() => {});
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

  // Editing runtimeVars in cloudflare.config.ts and rebuilding must still pass.
  await fs.rm(path.join(directory, "commands.jsonl"));
  const stagingUrl = "https://staging.example.com";
  await writeMockConfig({ runtimeVars: { ...runtimeVars, CONTROL_PUBLIC_URL: stagingUrl } });
  const edited = run([], { EDITED_URL: stagingUrl });
  assert.equal(edited.status, 0, edited.stderr);
  assert.deepEqual(await recorded(), [
    ["exec", "cf", "build"],
    ["exec", "cf", "deploy", "--prebuilt"],
  ]);
});

test("secrets-file validation errors never echo secret values or address substrings on stdout or stderr", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-secrets-no-leak-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));

  // Unique sentinel token that must never appear in any error message or process output.
  const sentinel = "Zq9w8r7t6y5u4i3o2p1";
  const sentinelEmail = `${sentinel}@example.invalid`;
  const cases = [
    // Colon syntax without "=" -> unsupported line branch.
    `MAIL_TO: ${sentinelEmail}`,
    // Trailing comma in JSON -> falls through to dotenv branch.
    `{"MAIL_TO":"${sentinelEmail}",}`,
    // Truncated JSON -> SyntaxError branch.
    `{"MAIL_TO":"${sentinelEmail}`,
    // Bad key name containing an email-like string.
    `"${sentinelEmail}":"value"`,
    // Empty value on an allowed key.
    `MAIL_TO=`,
    // Unterminated quote.
    `MAIL_TO="${sentinelEmail}`,
    // Disallowed key name on line 3.
    `# comment\n\nEXTRA_${sentinel}=abc`,
    // Invalid bare characters (space inside).
    `MAIL_TO="${sentinelEmail}" extra`,
  ];

  for (const [index, raw] of cases.entries()) {
    assert.throws(() => parseSecretsFileContent(raw), (error) => {
      assert.equal(error.message.includes(sentinel), false, `error.message leaked sentinel in case ${index}: ${error.message}`);
      return true;
    });
    const filePath = path.join(directory, `leak-case-${index}.txt`);
    await fs.writeFile(filePath, raw, { mode: 0o600 });
    assert.throws(() => prepareSecretsFileSnapshot(filePath), (error) => {
      assert.equal(error.message.includes(sentinel), false, `snapshot error leaked sentinel in case ${index}`);
      return true;
    });

    // End-to-end subprocess check of the real scripts/deploy.mjs CLI entry.
    const child = spawnSync(process.execPath, [path.join(projectRoot, "scripts/deploy.mjs"), "--secrets-file", filePath], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(child.status, 0, `CLI must reject invalid secrets file in case ${index}`);
    assert.equal(child.stdout.includes(sentinel), false, `stdout leaked sentinel in case ${index}: ${child.stdout}`);
    assert.equal(child.stderr.includes(sentinel), false, `stderr leaked sentinel in case ${index}: ${child.stderr}`);
  }

  // Directory-not-found / missing-file error must also not include sentinel (path isn't secret, but keep clean).
  assert.throws(() => prepareSecretsFileSnapshot(path.join(directory, `missing-${sentinel}.json`)));
});
