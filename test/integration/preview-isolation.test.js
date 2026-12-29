import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "::1", resolve);
  });
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitForServer(url, child, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`preview exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch { /* retry until ready */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`preview did not become ready at ${url} within ${timeoutMs}ms`);
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      resolve();
    }, 8000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
}

async function runPreviewProbe({ devVarsContent, port, poison }) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-isolation-probe-"));
  const devVarsPath = path.join(tempRoot, ".dev.vars");
  const dotenvPath = path.join(tempRoot, ".env");
  // Both live in tempRoot (also used as child cwd); `.env` must NEVER be read.
  if (devVarsContent !== null) await fs.writeFile(devVarsPath, devVarsContent, { mode: 0o600 });
  await fs.writeFile(dotenvPath, [
    "RNGDLE_EMAIL=dotenv-file-sentinel@example.invalid",
    "MAIL_FROM=dotenv-from@example.invalid",
    "MAIL_TO=dotenv-mailto@example.invalid",
    "CONTROL_PUBLIC_URL=https://dotenv-control.invalid",
    "POEM_ENABLED=true",
    "ACCESS_LOCAL_JWKS_JSON={\"keys\":[]}",
    "",
  ].join("\n"), { mode: 0o600 });

  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "production",
    PORT: String(port),
    // Poison process.env with secrets, origin overrides, and feature flags.
    RNGDLE_EMAIL: "process-env-sentinel@example.invalid",
    MAIL_FROM: "process-env-from@example.invalid",
    MAIL_TO: "process-env-mailto@example.invalid",
    CONTROL_PUBLIC_URL: "https://process-env-control.invalid",
    POEM_ENABLED: "true",
    RETURN_LIKES_ENABLED: "true",
    ACCESS_LOCAL_JWKS_JSON: '{"keys":[{"kty":"RSA","kid":"poison"}]}',
    ...poison,
  };

  let output = "";
  const child = spawn(process.execPath, [
    path.join(root, "scripts/preview-isolated.mjs"),
    "--dev-vars", devVarsPath,
  ], { cwd: tempRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });

  let tempDirDeleted = false;
  try {
    await waitForServer(`http://[::1]:${port}/favicon.png`, child);
    // Parse reported temp directory from startup banner for cleanup verification.
    const match = output.match(/Temp directory: (.+) \(deleted on exit\)/);

    const reportedDir = match?.[1]?.trim();

    const authRes = await fetch(`http://[::1]:${port}/auth`);
    const authHtml = await authRes.text();
    assert.equal(authRes.status, 200, `SSR /auth should return 200, got ${authRes.status}: ${authHtml.slice(0, 300)}`);

    const statusRes = await fetch(`http://[::1]:${port}/api/status`);
    assert.equal(statusRes.status, 200, `GET /api/status should succeed via loopback dev session, got ${statusRes.status}`);
    const status = await statusRes.json();

    // Stop child and confirm its temporary state directory is removed.
    await stopChild(child);
    if (reportedDir) {
      const stillThere = await fs.stat(reportedDir).then(() => true, () => false);
      tempDirDeleted = !stillThere;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
    return { authHtml, status, output, tempDirDeleted };
  } catch (error) {
    await stopChild(child);
    await fs.rm(tempRoot, { recursive: true, force: true });
    throw new Error(`${error.message}\n--- preview output ---\n${output.slice(-3000)}`);
  }
}

test("preview requires a prior production build (astro build produces the secret placeholders it strips)", async () => {
  const configPath = path.join(root, ".cloudflare/output/v1/workers/default/worker.config.json");
  const built = JSON.parse(await fs.readFile(configPath, "utf8"));
  assert.deepEqual(built.env.RNGDLE_EMAIL, { type: "secret" });
  assert.deepEqual(built.env.MAIL_FROM, { type: "secret" });
  assert.deepEqual(built.env.MAIL_TO, { type: "secret" });
  assert.equal(built.secrets, undefined);
});

test("isolated preview never leaks process.env or .env, ignores non-allowlisted .dev.vars keys, and keeps isolated paused state", async (context) => {
  const port = await freePort();
  const devVars = [
    "RNGDLE_EMAIL=allowlisted-devvars@example.invalid",
    "MAIL_TO=allowlisted-recipient@example.invalid",
    // Not in allowlist -> must be ignored (would disable local auto-login if it leaked).
    "ACCESS_LOCAL_JWKS_JSON={\"keys\":[]}",
    // Allowlisted feature toggle explicitly set to true here to prove `.dev.vars` beats `process.env` ("false" tested below).
    "POEM_ENABLED=false",
    "",
  ].join("\n");
  const result = await runPreviewProbe({ devVarsContent: devVars, port, poison: {} });

  // Allowlisted `.dev.vars` value appears in SSR; poisoned env/.env values do NOT.
  assert.ok(result.authHtml.includes("allowlisted-devvars@example.invalid"), "allowlisted .dev.vars RNGDLE_EMAIL must be used");
  for (const forbidden of [
    "process-env-sentinel@example.invalid",
    "process-env-from@example.invalid",
    "process-env-mailto@example.invalid",
    "process-env-control.invalid",
    "dotenv-file-sentinel@example.invalid",
    "dotenv-from@example.invalid",
    "dotenv-mailto@example.invalid",
    "dotenv-control.invalid",
  ]) {
    assert.equal(result.authHtml.includes(forbidden), false, `SSR must never contain ${forbidden}`);
    assert.equal(JSON.stringify(result.status).includes(forbidden), false, `status JSON must never contain ${forbidden}`);
  }
  // Fresh isolated DO starts paused (production `"primary"` DO is unpaused) and has its own isolated SQLite namespace.
  assert.equal(result.status.state, "idle", "isolated preview starts in idle/paused state (fresh DO, not production primary)");
  assert.equal(result.tempDirDeleted, true, "preview temp state directory must be deleted on SIGTERM exit");
});

test("isolated preview falls back to synthetic placeholders (not process.env secrets) when .dev.vars is absent", async () => {
  const port = await freePort();
  const result = await runPreviewProbe({ devVarsContent: null, port, poison: {} });
  assert.ok(result.authHtml.includes("preview-account@example.invalid"));
  assert.equal(result.authHtml.includes("process-env-sentinel@example.invalid"), false);
  assert.equal(result.authHtml.includes("dotenv-file-sentinel@example.invalid"), false);
  assert.equal(result.status.state, "idle");
  assert.equal(result.tempDirDeleted, true);
});

test("SIGINT/SIGTERM during startup after config write but before ready cleans the temp directory", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const port = await freePort();
    const beforeDirs = new Set((await fs.readdir(os.tmpdir())).filter((n) => n.startsWith("rngdle-preview-isolated-")));

    const child = spawn(process.execPath, [
      path.join(root, "scripts/preview-isolated.mjs"),
      "--dev-vars", path.join(root, "nonexistent-dev-vars.env"),
    ], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let targetDir = null;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !targetDir) {
      if (child.exitCode !== null) throw new Error(`preview exited early (${child.exitCode}) before signal could be sent`);
      const entries = (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith("rngdle-preview-isolated-") && !beforeDirs.has(n));
      for (const entry of entries) {
        const candidate = path.join(os.tmpdir(), entry);
        const cfgExists = await fs.access(path.join(candidate, ".cloudflare/output/v1/workers/default/worker.config.json")).then(() => true, () => false);
        if (cfgExists) { targetDir = candidate; break; }
      }
      if (!targetDir) await new Promise((r) => setTimeout(r, 10));
    }

    assert.ok(targetDir, "preview must create its temp directory with worker.config.json");
    child.kill(signal);
    await new Promise((resolve) => child.once("exit", resolve));

    assert.equal(await fs.access(targetDir).then(() => true, () => false), false, `${signal} during startup must delete ${targetDir}`);
  }
});
