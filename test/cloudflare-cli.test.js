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
  assert.doesNotMatch(result.stdout, /unused-legacy-password|CONTROL_PASSWORD/);
  const read = async (file) => JSON.parse(await fs.readFile(path.join(directory, file), "utf8"));
  const config = await read("data/cloudflare-config.json");
  assert.equal(config.mail.from, "rngdle-automation@notify.moeblue.top");
  assert.deepEqual(config.mail.to, ["receiver@example.com"]);
  assert.equal(config.likes.pollMinutes, 60);
  assert.equal(config.storage, undefined);
  assert.deepEqual(Object.keys(config.control).sort(), ["publicUrl"]);
  assert.doesNotMatch(JSON.stringify(config), /replace-with-control-password/);
  assert.equal("CONTROL_PASSWORD" in await read("data/cloudflare-secrets.json"), false);
  const credentials = await read("credentials.json");
  assert.equal(credentials.origin, "https://control.example.com");
  assert.equal((await fs.stat(path.join(directory, "data/cloudflare-secrets.json"))).mode & 0o777, 0o600);

  const local = run("secrets", "--local");
  assert.equal(local.status, 0, local.stderr);
  const variables = parseEnv(await fs.readFile(path.join(directory, ".dev.vars"), "utf8"));
  assert.equal(variables.CONTROL_PUBLIC_URL, "https://control.example.com");
  assert.equal(variables.ADMIN_TOKEN, undefined);
  assert.equal(variables.CONFIG_JSON, undefined);
  assert.equal(variables.CONTROL_PASSWORD, undefined);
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
  assert.doesNotMatch(commands[0].join(" "), /CONTROL_PASSWORD|RNGDLE_EMAIL/);

  const uploaded = JSON.parse(await fs.readFile(path.join(directory, "uploaded.json"), "utf8"));
  assert.equal(uploaded.secrets.CONTROL_PASSWORD, undefined);
  assert.deepEqual(uploaded.secrets.RNGDLE_EMAIL, { type: "secret_text", text: "player@example.com" });
});


import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runCli(script, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], { ...options, timeout: 10_000 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) };
  }
}

async function startMockAdmin(context, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    await handler(req, res, requests.length);
  });
  await new Promise((resolve) => server.listen(0, "::1", resolve));
  context.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const origin = `http://[::1]:${server.address().port}`;
  return { origin, requests };
}

async function writePrivate(file, value, mode = 0o600) {
  await fs.writeFile(file, JSON.stringify(value), { mode });
  await fs.chmod(file, mode);
}

test("CLI authenticates with Access Service Token headers (0600 enforced), omits legacy Bearer by default, and keeps secrets out of output", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-access-cli-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "cloudflare-access-client.json");
  const adminFile = path.join(directory, "cloudflare-admin.json");
  const clientSecret = "synthetic-test-client-secret-placeholder";
  await writePrivate(accessFile, { clientId: "test-client-id.access", clientSecret });
  await writePrivate(adminFile, { origin: "https://unused.invalid", token: "legacy-admin-bearer-token" });

  const mock = await startMockAdmin(context, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ paused: false, configured: true }));
  });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ADMIN_CREDENTIALS: adminFile,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });

  // World/group-readable Access credentials file is refused before any request.
  await fs.chmod(accessFile, 0o644);
  const insecure = await run("status");
  assert.notEqual(insecure.status, 0);
  assert.match(insecure.stderr, /0600/);
  assert.doesNotMatch(insecure.stderr, new RegExp(clientSecret));
  assert.equal(mock.requests.length, 0);

  // Proper 0600 file sends Access headers without legacy Bearer after cutover.
  await fs.chmod(accessFile, 0o600);
  const ok = await run("status");
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, new RegExp(clientSecret));
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].headers["cf-access-client-id"], "test-client-id.access");
  assert.equal(mock.requests[0].headers["cf-access-client-secret"], clientSecret);
  assert.equal(mock.requests[0].headers.authorization, undefined);

  // --no-bearer omits the legacy Authorization header.
  const noBearer = await run("status", "--no-bearer");
  assert.equal(noBearer.status, 0, noBearer.stderr);
  assert.equal(mock.requests[1].headers.authorization, undefined);
  assert.equal(mock.requests[1].headers["cf-access-client-secret"], clientSecret);

  // Pure Service Token mode (no legacy admin token file at all) also works.
  const pureEnv = { PATH: process.env.PATH, ADMIN_CREDENTIALS: path.join(directory, "missing-admin.json"), ACCESS_CLIENT_CREDENTIALS: accessFile, ADMIN_ORIGIN: mock.origin };
  const pure = await runCli(script, ["status"], { cwd: directory, env: pureEnv });
  assert.equal(pure.status, 0, pure.stderr);
  assert.equal(mock.requests[2].headers.authorization, undefined);
  assert.equal(mock.requests[2].headers["cf-access-client-secret"], clientSecret);
});

test("CLI never follows redirects with credentials and handles HTML or non-JSON responses cleanly", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-access-redirect-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-access-secret" });
  const adminFile = path.join(directory, "admin.json");
  await writePrivate(adminFile, { origin: "https://unused.invalid", token: "synthetic-bearer-token" });

  let mode = "redirect";
  const mock = await startMockAdmin(context, (_req, res) => {
    if (mode === "redirect") {
      res.writeHead(302, { location: `${mock.origin}/landing`, "content-type": "text/html" });
      res.end("<html>redirecting</html>");
      return;
    }
    if (mode === "html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>Cloudflare Access login</body></html>");
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Not found" }));
  });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ADMIN_CREDENTIALS: adminFile,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });

  const redirected = await run("status");
  assert.notEqual(redirected.status, 0);
  assert.match(redirected.stderr, /redirect HTTP 302/);
  assert.doesNotMatch(redirected.stderr, /synthetic-access-secret|synthetic-bearer-token/);
  // Only the initial request reached the server; /landing was never requested.
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].url, "/__admin/status");

  mode = "html";
  const htmlResult = await run("status");
  assert.notEqual(htmlResult.status, 0);
  assert.match(htmlResult.stderr, /Expected JSON from admin endpoint, got text\/html/);
  assert.doesNotMatch(htmlResult.stderr, /Unexpected token|is not valid JSON/);
  assert.doesNotMatch(htmlResult.stderr, /synthetic-access-secret|synthetic-bearer-token/);

  mode = "json-401";
  const unauthorized = await run("backup", path.join(directory, "backup.json"));
  assert.notEqual(unauthorized.status, 0);
  assert.match(unauthorized.stderr, /Not found/);
  await assert.rejects(() => fs.stat(path.join(directory, "backup.json")));
});


test("CLI saves exports larger than 64 KiB (up to 2 MiB) while keeping error responses bounded", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-export-size-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-export-secret" });

  // Build a realistic export > 64 KiB.
  const bigDays = {};
  for (let i = 0; i < 45; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
    bigDays[date] = {
      status: "success",
      emailSentAt: `${date}T01:05:00Z`,
      result: { number: 100000 + i, earnedEp: 200, totalEp: 5000, badges: [{ id: "A", label: "Alpha badge", emoji: "✨", description: "Synthetic badge description text", score: 50 }], poem: "mountains rise above the quiet valley" },
      achievements: { totalAwards: 10, newlyUnlocked: [], poetry: { total: 10 } },
    };
  }
  const exportPayload = {
    version: 1,
    state: { version: 1, days: bigDays },
    cookies: { version: 1, cookies: { session: "synthetic-cookie-value" } },
    meta: { paused: false },
    filler: "x".repeat(80 * 1024),
  };
  const serialized = JSON.stringify(exportPayload);
  assert.ok(Buffer.byteLength(serialized) > 64 * 1024);

  const mock = await startMockAdmin(context, (_req, res, count) => {
    if (count === 1) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(serialized);
      return;
    }
    // Error response larger than 64 KiB is rejected.
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "boom", detail: "y".repeat(100 * 1024) }));
  });
  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: path.join(directory, "absent-admin.json"), ACCESS_CLIENT_CREDENTIALS: accessFile, ADMIN_ORIGIN: mock.origin };

  const backup = await runCli(script, ["backup", path.join(directory, "out.json")], { cwd: directory, env });
  assert.equal(backup.status, 0, backup.stderr);
  const saved = JSON.parse(await fs.readFile(path.join(directory, "out.json"), "utf8"));
  assert.equal(Object.keys(saved.state.days).length, 45);
  assert.equal((await fs.stat(path.join(directory, "out.json"))).mode & 0o777, 0o600);

  const tooBigError = await runCli(script, ["status"], { cwd: directory, env });
  assert.notEqual(tooBigError.status, 0);
  assert.match(tooBigError.stderr, /unexpectedly large response/);
});

test("CLI never leaks sentinel clientSecret on malformed JSON or control characters", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-secret-redaction-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sentinel = "SENTINEL_SECRET_DO_NOT_PRINT_987654321";
  const accessFile = path.join(directory, "access.json");
  const adminFile = path.join(directory, "admin.json");
  await writePrivate(adminFile, { origin: "https://unused.invalid", token: "synthetic-bearer" });

  const mock = await startMockAdmin(context, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: adminFile, ACCESS_CLIENT_CREDENTIALS: accessFile, ADMIN_ORIGIN: mock.origin };

  // Case 1: malformed one-line JSON containing sentinel trailing comma.
  await fs.writeFile(accessFile, `{"clientId":"cid.access","clientSecret":"${sentinel}",}\n`, { mode: 0o600 });
  await fs.chmod(accessFile, 0o600);
  const badJson = await runCli(script, ["status"], { cwd: directory, env });
  assert.notEqual(badJson.status, 0);
  assert.doesNotMatch(badJson.stdout + badJson.stderr, new RegExp(sentinel));
  assert.match(badJson.stderr, /must be valid JSON/);

  // Case 2: embedded newline inside clientSecret (Headers.append would echo value).
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: `line1\n${sentinel}` }, 0o600);
  const badHeader = await runCli(script, ["status"], { cwd: directory, env });
  assert.notEqual(badHeader.status, 0);
  assert.doesNotMatch(badHeader.stdout + badHeader.stderr, new RegExp(sentinel));

  // Case 3: 0700 permissions are rejected.
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: sentinel }, 0o700);
  const badMode = await runCli(script, ["status"], { cwd: directory, env });
  assert.notEqual(badMode.status, 0);
  assert.match(badMode.stderr, /0600/);
  assert.equal(mock.requests.length, 0);
});

test("--no-bearer works in any argument position for import and verify", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-flag-order-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-client-secret" });
  const adminFile = path.join(directory, "admin.json");
  await writePrivate(adminFile, { origin: "https://unused.invalid", token: "synthetic-legacy-bearer" });
  const backupFile = path.join(directory, "backup.json");
  await writePrivate(backupFile, { version: 1 });

  const mock = await startMockAdmin(context, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: adminFile, ACCESS_CLIENT_CREDENTIALS: accessFile, ADMIN_ORIGIN: mock.origin };

  const imp = await runCli(script, ["import", "--no-bearer", backupFile], { cwd: directory, env });
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(mock.requests[0].url, "/__admin/import");
  assert.equal(mock.requests[0].headers.authorization, undefined);
  assert.equal(mock.requests[0].body, JSON.stringify({ version: 1 }));

  const ver = await runCli(script, ["verify", "--no-bearer", "email-binding"], { cwd: directory, env });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(mock.requests[1].body, JSON.stringify({ type: "email-binding" }));
});

test("P1 regression: secrets with an explicit config/backup file never overwrites its emails with local .dev.vars values", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-secrets-source-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin);
  // Local .dev.vars has developer emails that must NOT clobber backup emails.
  await fs.writeFile(path.join(directory, ".dev.vars"), [
    "RNGDLE_EMAIL=player@example.com",
    "MAIL_TO=receiver@example.com",
    "INBOUND_AUTH_TO=dev@sample.invalid",
    "CONTROL_PUBLIC_URL=http://localhost:4321",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "pnpm"), `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const fileIndex = args.indexOf("--file");
if (args.includes("bulk-edit") && fileIndex !== -1) {
  fs.writeFileSync("uploaded.json", fs.readFileSync(args[fileIndex + 1], "utf8"));
  process.stdout.write(JSON.stringify({ ok: true }));
}
`, { mode: 0o755 });

  // Backup/config uses distinct production addresses.
  const backup = {
    version: 1,
    config: {
      control: { publicUrl: "https://rngdle.moeblue.top" },
      rngdle: { email: "account@sample.invalid" },
      mail: { from: "sender@sample.invalid", to: ["reports@sample.invalid"] },
      inboundAuth: { to: "inbound@sample.invalid", from: null },
      schedule: { retryMinutes: 10 },
    },
    state: { version: 1, days: {} },
  };
  const backupPath = path.join(directory, "production-backup.json");
  await writePrivate(backupPath, backup);

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    ADMIN_CREDENTIALS: path.join(directory, "credentials.json"),
    CLOUDFLARE_WORKER_NAME: "custom-worker",
  };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, env, encoding: "utf8" });

  const res = run("secrets", backupPath);
  assert.equal(res.status, 0, res.stderr);
  const uploaded = JSON.parse(await fs.readFile(path.join(directory, "uploaded.json"), "utf8")).secrets;
  assert.deepEqual(uploaded.RNGDLE_EMAIL, { type: "secret_text", text: "account@sample.invalid" });
  assert.deepEqual(uploaded.MAIL_FROM, { type: "secret_text", text: "sender@sample.invalid" });
  assert.deepEqual(uploaded.MAIL_TO, { type: "secret_text", text: "reports@sample.invalid" });
  assert.deepEqual(uploaded.INBOUND_AUTH_TO, { type: "secret_text", text: "inbound@sample.invalid" });

  // Opt-in merge (--merge-local-vars) explicitly allows local overrides.
  const merged = run("secrets", backupPath, "--merge-local-vars");
  assert.equal(merged.status, 0, merged.stderr);
  const mergedSecrets = JSON.parse(await fs.readFile(path.join(directory, "uploaded.json"), "utf8")).secrets;
  assert.equal(mergedSecrets.RNGDLE_EMAIL.text, "player@example.com");
});

test("P3 regression: origin creates credentials file from scratch; --bearer works in any position", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-origin-flag-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const credentialsFile = path.join(directory, "nested", "admin.json");
  const env = { PATH: process.env.PATH, ADMIN_CREDENTIALS: credentialsFile };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, env, encoding: "utf8" });

  const origin = run("origin", "https://rngdle.moeblue.top");
  assert.equal(origin.status, 0, origin.stderr);
  assert.equal(JSON.parse(await fs.readFile(credentialsFile, "utf8")).origin, "https://rngdle.moeblue.top");

  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-secret-123" });
  const backupFile = path.join(directory, "sample.json");
  await writePrivate(backupFile, { version: 1 });

  const mock = await startMockAdmin(context, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const mockEnv = { ...env, ACCESS_CLIENT_CREDENTIALS: accessFile, ADMIN_ORIGIN: mock.origin };
  const imp = await runCli(script, ["import", "--bearer", backupFile], { cwd: directory, env: mockEnv });
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(mock.requests[0].url, "/__admin/import");
  assert.equal(mock.requests[0].headers.authorization, undefined);

  const ver = await runCli(script, ["verify", "--bearer", "email-binding"], { cwd: directory, env: mockEnv });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(mock.requests[1].body, JSON.stringify({ type: "email-binding" }));
});

test("CLI PITR commands build exact requests, enforce confirmation, and poll status after abort connection reset", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-pitr-cli-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-pitr-secret" });

  let restoreMode = "network-abort-then-poll"; // also: text500-abort-then-poll, explicit-409, never-completes
  const VALID_BM = "00000001-00000002-a1b2c3d4e5f6a7b8c9d0e1f2";
  const mock = await startMockAdmin(context, (req, res) => {
    const lastReq = mock.requests[mock.requests.length - 1];
    const url = new URL(lastReq.url, "http://localhost");
    const parsedBody = lastReq.body ? JSON.parse(lastReq.body) : {};

    if (url.pathname === "/__admin/pitr/bookmark" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bookmark: VALID_BM, objectId: "obj123" }));
      return;
    }
    if (url.pathname === "/__admin/pitr/status" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      if (restoreMode === "network-abort-then-poll" || restoreMode === "text500-abort-then-poll") {
        // First 2 status polls: still running/not yet restarted; third poll: restored_paused!
        res.end(JSON.stringify(mock._pollCount++ < 2
          ? { operationId: mock._expectedOpId, phase: "armed", paused: true, guardActive: true, guardUnavailable: false }
          : { operationId: mock._expectedOpId, phase: "restored_paused", paused: true, guardActive: true, guardUnavailable: false }));
        return;
      }
      if (restoreMode === "never-completes") {
        res.end(JSON.stringify({ operationId: mock._expectedOpId, phase: "armed", paused: true, guardActive: true, guardUnavailable: false }));
        return;
      }
      res.end(JSON.stringify({ operationId: null, phase: null, paused: false, guardActive: false }));
      return;
    }
    if (url.pathname === "/__admin/pitr/clear-guard" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cleared: true, guard: null, paused: true }));
      return;
    }
    if (url.pathname === "/__admin/pitr/undo" || url.pathname === "/__admin/pitr/restore") {
      mock._expectedOpId = parsedBody.operationId;
      mock._pollCount = 0;
      if (restoreMode === "explicit-409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "A PITR guard is already active", code: "pitr_guard_active" }));
        return;
      }
      if (restoreMode === "network-abort-then-poll" || restoreMode === "never-completes") {
        // Simulate DO session abort resetting socket before HTTP response
        req.socket.destroy();
        return;
      }
      if (restoreMode === "text500-abort-then-poll") {
        // Exact response format produced by local workerd on ctx.abort()
        res.writeHead(500, { "content-type": "text/plain;charset=UTF-8" });
        res.end("Error: PITR restore requested");
        return;
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, operationId: parsedBody.operationId }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
    PITR_POLL_INTERVAL_MS: "20",
    PITR_POLL_ATTEMPTS: "8",
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });

  // pitr-bookmark
  const bm = await run("pitr-bookmark");
  assert.equal(bm.status, 0, bm.stderr);
  assert.equal(JSON.parse(bm.stdout).bookmark, VALID_BM);

  // pitr-restore via positional bookmark + explicit operationId -> network abort -> polls status -> confirmed success
  const restoreOk = await run("pitr-restore", VALID_BM, "--operation-id", "op_cli_restore_01");
  assert.equal(restoreOk.status, 0, restoreOk.stderr);
  assert.doesNotMatch(restoreOk.stdout + restoreOk.stderr, /synthetic-pitr-secret/);
  assert.equal(JSON.parse(restoreOk.stdout).confirmed, true);
  assert.equal(JSON.parse(restoreOk.stdout).status.phase, "restored_paused");

  const postReq = mock.requests.find((r) => r.url === "/__admin/pitr/restore");
  assert.ok(postReq);
  assert.equal(postReq.method, "POST");
  assert.deepEqual(JSON.parse(postReq.body), { confirm: "RESTORE", operationId: "op_cli_restore_01", bookmark: VALID_BM });
  assert.equal(postReq.headers["cf-access-client-secret"], "synthetic-pitr-secret");

  // Explicit 409 must NOT poll and must fail non-zero quickly
  restoreMode = "explicit-409";
  const reqBefore = mock.requests.length;
  const conflict = await run("pitr-restore", "--timestamp", "2026-10-18T01:00:00Z", "--operation-id", "op_cli_conflict_1");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /already active/);
  assert.doesNotMatch(conflict.stderr, /synthetic-pitr-secret/);
  const afterConflictReqs = mock.requests.slice(reqBefore);
  assert.equal(afterConflictReqs.length, 1, "explicit 409 must not trigger any pitr-status polling");
  assert.deepEqual(JSON.parse(afterConflictReqs[0].body), {
    confirm: "RESTORE", operationId: "op_cli_conflict_1", timestamp: "2026-10-18T01:00:00Z",
  });

  // Never completes -> bounded poll then non-zero error (never false success)
  restoreMode = "never-completes";
  const timeoutPoll = await run("pitr-undo", "--operation-id", "op_cli_undo_never1", "--poll-attempts", "3");
  assert.notEqual(timeoutPoll.status, 0);
  assert.match(timeoutPoll.stderr, /Did not observe phase "restored_paused"/);

  // pitr-undo success after socket reset + poll
  restoreMode = "network-abort-then-poll";
  const undoOk = await run("pitr-undo", "--operation-id", "op_cli_undo_ok_01");
  assert.equal(undoOk.status, 0, undoOk.stderr);
  assert.equal(JSON.parse(undoOk.stdout).confirmed, true);
  const undoPost = mock.requests.filter((r) => r.url === "/__admin/pitr/undo").at(-1);
  assert.deepEqual(JSON.parse(undoPost.body), { confirm: "RESTORE", operationId: "op_cli_undo_ok_01" });

  // text/plain HTTP 500 from workerd ctx.abort() -> polls status and confirms success
  restoreMode = "text500-abort-then-poll";
  const text500 = await run("pitr-restore", VALID_BM, "--operation-id", "op_cli_text500_ab");
  assert.equal(text500.status, 0, text500.stderr);
  assert.equal(JSON.parse(text500.stdout).confirmed, true);

  // pitr-status & pitr-clear-guard
  const statusOut = await run("pitr-status");
  assert.equal(statusOut.status, 0, statusOut.stderr);
  const clearOut = await run("pitr-clear-guard");
  assert.equal(clearOut.status, 0, clearOut.stderr);
  assert.equal(JSON.parse(clearOut.stdout).cleared, true);
  assert.ok(mock.requests.some((r) => r.url === "/__admin/pitr/clear-guard" && r.method === "POST"));
});

test("CLI P2 #5: partial-body 5xx socket disconnect triggers status polling; oversized body and explicit 5xx codes do NOT", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-pitr-stream-cli-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-pitr-stream-secret" });

  const VALID_BM = "00000001-00000002-a1b2c3d4e5f6a7b8c9d0e1f2";
  let mode = "partial-body-disconnect";
  let expectedOpId = null;
  let pollCount = 0;
  const statusRequests = () => mock.requests.filter((r) => r.url === "/__admin/pitr/status");

  const mock = await startMockAdmin(context, (req, res) => {
    const lastReq = mock.requests[mock.requests.length - 1];
    const url = new URL(lastReq.url, "http://localhost");
    if (url.pathname === "/__admin/pitr/status" && req.method === "GET") {
      pollCount++;
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "partial-body-disconnect") {
        // Also exercise startup-convergence retry shape: armed for first 2 polls, then restored_paused
        const phase = pollCount < 3 ? "armed" : "restored_paused";
        res.end(JSON.stringify({ operationId: expectedOpId, phase, paused: true, guardActive: true, guardUnavailable: false }));
      } else if (mode === "stuck-preparing") {
        res.end(JSON.stringify({ operationId: expectedOpId, phase: "preparing", uncertain: true, paused: true, guardActive: true, guardUnavailable: false }));
      } else {
        res.end(JSON.stringify({ operationId: null, phase: null, paused: false, guardActive: false }));
      }
      return;
    }
    if (url.pathname === "/__admin/pitr/restore" && req.method === "POST") {
      const parsed = JSON.parse(lastReq.body);
      expectedOpId = parsed.operationId;
      pollCount = 0;
      if (mode === "partial-body-disconnect") {
        // Server sends HTTP 500 + partial JSON body, then destroys socket before completing body
        res.writeHead(500, { "content-type": "application/json" });
        res.write('{"message":"PITR restore re');
        res.flushHeaders?.();
        setTimeout(() => req.socket.destroy(), 25);
        return;
      }
      if (mode === "oversized-body") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "x".repeat(80 * 1024) })); // > 64 KiB error body limit
        return;
      }
      if (mode === "structured-5xx") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Restore was registered on storage, but persisting undoBookmark failed", code: "pitr_guard_persist_failed" }));
        return;
      }
      if (mode === "stuck-preparing") {
        req.socket.destroy();
        return;
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
    PITR_POLL_INTERVAL_MS: "10",
    PITR_POLL_ATTEMPTS: "10",
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });

  // 1. Partial-body 500 then socket close -> polls and confirms restored_paused
  const partial = await run("pitr-restore", VALID_BM, "--operation-id", "op_partial_body_500");
  assert.equal(partial.status, 0, `stdout=${partial.stdout}\nstderr=${partial.stderr}`);
  assert.equal(JSON.parse(partial.stdout).confirmed, true);
  assert.equal(pollCount, 3, "polled until third status returned restored_paused");

  // 2. Oversized (>64 KiB) response body -> non-zero exit, ZERO status polls
  mode = "oversized-body";
  const beforeOversizedPolls = statusRequests().length;
  const oversized = await run("pitr-restore", VALID_BM, "--operation-id", "op_oversized_body1");
  assert.notEqual(oversized.status, 0);
  assert.match(oversized.stderr, /unexpectedly large response/);
  assert.equal(statusRequests().length - beforeOversizedPolls, 0, "size-limit error must NOT trigger polling");

  // 3. Structured 503 with `code` -> explicit rejection, ZERO status polls
  mode = "structured-5xx";
  const before5xxPolls = statusRequests().length;
  const structured5xx = await run("pitr-restore", VALID_BM, "--operation-id", "op_struct_5xx_persist");
  assert.notEqual(structured5xx.status, 0);
  assert.match(structured5xx.stderr, /persisting undoBookmark failed/);
  assert.equal(statusRequests().length - before5xxPolls, 0, "structured 5xx with code must NOT trigger polling");

  // 4. Uncertain connection drop where guard stays `preparing` (uncertain) -> NEVER confirms restored_paused
  mode = "stuck-preparing";
  const stuck = await run("pitr-restore", VALID_BM, "--operation-id", "op_stuck_preparing", "--poll-attempts", "4");
  assert.notEqual(stuck.status, 0);
  assert.match(stuck.stderr, /Did not observe phase "restored_paused"/);
});

test("CLI P2 #6: restore requires exactly one target and undo rejects target arguments locally with ZERO HTTP requests", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-pitr-args-cli-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-pitr-args-secret" });

  const mock = await startMockAdmin(context, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });
  const BM1 = "00000001-00000002-a1b2c3d4e5f6a7b8c9d0e1f2";
  const BM2 = "00000003-00000004-f6e5d4c3b2a1908070605040";

  const invalidInvocations = [
    ["pitr-restore", BM1, "--timestamp", "2026-10-18T01:00:00Z"],
    ["pitr-restore", "--bookmark", BM1, "--timestamp", "2026-10-18T01:00:00Z"],
    ["pitr-restore", BM1, BM2],
    ["pitr-restore", BM1, "--bookmark", BM1],
    ["pitr-restore"], // zero targets
    ["pitr-restore", "--bookmark", BM1, "--timestamp"], // missing value
    ["pitr-restore", BM1, "--bookmark", BM2, "--bookmark", BM1], // duplicate flag
    ["pitr-undo", BM1],
    ["pitr-undo", "--bookmark", BM1],
    ["pitr-undo", "--timestamp", "2026-10-18T01:00:00Z"],
    ["pitr-undo", "--unknown-flag", "x"],
  ];

  for (const invocation of invalidInvocations) {
    const res = await run(...invocation);
    assert.notEqual(res.status, 0, `Expected failure for ${invocation.join(" ")}`);
    assert.equal(mock.requests.length, 0, `Expected ZERO HTTP requests for ${invocation.join(" ")} (sent ${JSON.stringify(mock.requests)})`);
  }
});

test("Round 2 CLI regressions: partial-body 4xx never polls, and mismatched mode / guardUnavailable:true never confirm", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-pitr-r2-cli-test-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accessFile = path.join(directory, "access.json");
  await writePrivate(accessFile, { clientId: "cid.access", clientSecret: "synthetic-r2-cli-secret" });

  const VALID_BM = "00000001-00000002-a1b2c3d4e5f6a7b8c9d0e1f2";
  const SHARED_OP_ID = "op_prior_restore_1";
  let mode = "partial-409-then-old-restore-state";
  let pollCount = 0;

  const mock = await startMockAdmin(context, (req, res) => {
    const lastReq = mock.requests[mock.requests.length - 1];
    const url = new URL(lastReq.url, "http://localhost");
    if (url.pathname === "/__admin/pitr/status" && req.method === "GET") {
      pollCount++;
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "partial-409-then-old-restore-state" || mode === "mode-mismatch") {
        // Guard holds the PREVIOUS completed restore under the SAME operationId!
        res.end(JSON.stringify({
          operationId: SHARED_OP_ID,
          phase: "restored_paused",
          paused: true,
          guardActive: true,
          guardUnavailable: false,
          record: { operationId: SHARED_OP_ID, mode: "restore", phase: "restored_paused" },
        }));
      } else if (mode === "convergence-write-fails-then-succeeds") {
        // First status poll reports not-yet-converged `armed` + guardUnavailable:true, second reports persisted `restored_paused`
        res.end(JSON.stringify(pollCount < 2
          ? { operationId: expectedOpId, phase: "armed", paused: true, guardActive: true, guardUnavailable: true, record: { operationId: expectedOpId, mode: "restore", phase: "armed" } }
          : { operationId: expectedOpId, phase: "restored_paused", paused: true, guardActive: true, guardUnavailable: false, record: { operationId: expectedOpId, mode: "restore", phase: "restored_paused" } }));
      }
      return;
    }
    if (url.pathname === "/__admin/pitr/undo" && req.method === "POST") {
      if (mode === "mode-mismatch") {
        req.socket.destroy();
        return;
      }
      if (mode === "partial-409-then-old-restore-state") {
        // Server route returns real 409 pitr_operation_conflict, but socket drops after partial body
        res.writeHead(409, { "content-type": "application/json" });
        res.write('{"message":"operationId op_prior_restore_1 was already used for a rest');
        res.flushHeaders?.();
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
    }
    if (url.pathname === "/__admin/pitr/restore" && req.method === "POST") {
      const parsed = JSON.parse(lastReq.body);
      expectedOpId = parsed.operationId;
      res.writeHead(500, { "content-type": "text/plain;charset=UTF-8" });
      res.end("Error: PITR restore requested");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  let expectedOpId = null;

  const script = fileURLToPath(new URL("../scripts/cloudflare.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    ACCESS_CLIENT_CREDENTIALS: accessFile,
    ADMIN_ORIGIN: mock.origin,
    PITR_POLL_INTERVAL_MS: "10",
    PITR_POLL_ATTEMPTS: "6",
  };
  const run = (...args) => runCli(script, args, { cwd: directory, env });

  // 1. Partial-body 409 -> explicit rejection: non-zero exit, ZERO status polls (never confused with prior restore)
  const r1 = await run("pitr-undo", "--operation-id", SHARED_OP_ID);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /HTTP 409/);
  assert.equal(pollCount, 0, "4xx partial-body disconnect must NOT poll pitr/status");
  assert.doesNotMatch(r1.stdout, /"confirmed": true/);

  // 2. Force polling via socket reset on undo; status returns a restored_paused record with mode:"restore"
  //    and the same operationId -> must NEVER confirm undo (polls all bounded attempts and exits non-zero).
  mode = "mode-mismatch";
  pollCount = 0;
  const r2 = await run("pitr-undo", "--operation-id", SHARED_OP_ID, "--poll-attempts", "4");
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /Did not observe phase "restored_paused"/);
  assert.equal(pollCount, 4, "polled all bounded attempts and never accepted mode:'restore' for undo");
  assert.doesNotMatch(r2.stdout, /"confirmed": true/);

  // 3. Verify restore (matching mode) in convergence-write-fails-then-succeeds scenario:
  mode = "convergence-write-fails-then-succeeds";
  pollCount = 0;
  const r3 = await run("pitr-restore", VALID_BM, "--operation-id", "op_cli_conv_retry1");
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(JSON.parse(r3.stdout).confirmed, true);
  assert.equal(pollCount, 2, "CLI did NOT confirm on first poll when guardUnavailable was true / phase armed; confirmed on second poll after convergence write succeeded");
});
