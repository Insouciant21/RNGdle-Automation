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

test("CLI sends Access Service Token headers (0600 enforced) alongside legacy Bearer and keeps secrets out of output", async (context) => {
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

  // Proper 0600 file sends both Access headers and legacy Bearer during cutover.
  await fs.chmod(accessFile, 0o600);
  const ok = await run("status");
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, new RegExp(clientSecret));
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].headers["cf-access-client-id"], "test-client-id.access");
  assert.equal(mock.requests[0].headers["cf-access-client-secret"], clientSecret);
  assert.equal(mock.requests[0].headers.authorization, "Bearer legacy-admin-bearer-token");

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
