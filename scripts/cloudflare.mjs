#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
import { workerConfig, configToEnv, splitWorkerBindings } from "../src/cloud/config.js";
import { isControlPasswordConfigured } from "../src/control-auth.js";

const [command, ...args] = process.argv.slice(2);
const credentialsPath = process.env.ADMIN_CREDENTIALS ?? "data/cloudflare-admin.json";
async function privateFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await fs.chmod(file, 0o600);
}
const read = async (file) => {
  let text;
  try { text = await fs.readFile(file, "utf8"); }
  catch (error) { throw Object.assign(new Error(`Unable to read file: ${file} (${error.code ?? "read error"})`), { code: error.code }); }
  try { return JSON.parse(text); }
  catch { throw new Error(`Invalid JSON in ${file}`); }
};
async function localVariables() {
  let local = {};
  try { local = parseEnv(await fs.readFile(".dev.vars", "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return { ...local, ...process.env };
}
function run(program, values, options = {}) {
  const result = spawnSync(program, values, { encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || `${program} failed`);
  return result.stdout;
}
async function uploadSecrets(secrets, workerName) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rngdle-secrets-"));
  try {
    const file = path.join(directory, "secrets.json");
    const body = { secrets: Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { type: "secret_text", text: value }])) };
    await fs.writeFile(file, JSON.stringify(body), { mode: 0o600 });
    return run("pnpm", ["exec", "cf", "workers", "secrets", "bulk-edit", "--worker", workerName, "--file", file, "--quiet"], { env: process.env });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
const accessCredentialsPath = process.env.ACCESS_CLIENT_CREDENTIALS ?? "data/cloudflare-access-client.json";
const DISABLE_BEARER = process.env.ADMIN_DISABLE_BEARER === "1";

function validHeaderValue(value) {
  // Must be non-empty and contain no control chars (incl. CR/LF) or leading/trailing spaces,
  // so Headers construction can never throw a value-echoing error.
  return typeof value === "string" && value.length > 0 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

async function readAccessServiceToken() {
  let stat;
  try { stat = await fs.stat(accessCredentialsPath); }
  catch (error) { if (error.code === "ENOENT") return null; throw new Error(`Unable to stat ${accessCredentialsPath}`); }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
    throw new Error(`${accessCredentialsPath} must have 0600 permissions (run: chmod 600 ${accessCredentialsPath})`);
  }
  let raw;
  try { raw = await read(accessCredentialsPath); }
  catch { throw new Error(`${accessCredentialsPath} must be valid JSON containing clientId and clientSecret`); }
  const clientId = raw?.clientId ?? raw?.client_id;
  const clientSecret = raw?.clientSecret ?? raw?.client_secret;
  if (!validHeaderValue(clientId) || !validHeaderValue(clientSecret)) {
    throw new Error(`${accessCredentialsPath} must contain non-empty single-line clientId and clientSecret strings without control characters`);
  }
  return { clientId, clientSecret };
}

async function readBoundedBody(response, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maximum) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Admin endpoint returned an unexpectedly large response (HTTP ${response.status})`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function endpoint(action, method = "GET", payload) {
  let credentials = {};
  try { credentials = await read(credentialsPath); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const origin = process.env.ADMIN_ORIGIN ?? credentials.origin;
  if (!origin) throw new Error("Set ADMIN_ORIGIN to the deployed Worker URL");

  const headers = { "Content-Type": "application/json" };
  const noBearer = args.includes("--no-bearer") || DISABLE_BEARER;
  // During the Access cutover (PR 3 → PR 4) we send BOTH the Access Service Token
  // headers and the legacy Bearer token so the old Worker and the new Access
  // edge policy both accept the request. After PR 4, `--no-bearer` (or
  // ADMIN_DISABLE_BEARER=1) omits the retired Bearer credential.
  if (!noBearer && credentials.token) headers.Authorization = `Bearer ${credentials.token}`;
  const serviceToken = await readAccessServiceToken();
  if (serviceToken) {
    headers["CF-Access-Client-Id"] = serviceToken.clientId;
    headers["CF-Access-Client-Secret"] = serviceToken.clientSecret;
  }
  if (!headers.Authorization && !serviceToken) {
    throw new Error("No admin credentials found: set token in data/cloudflare-admin.json or configure a 0600 Access Service Token file");
  }

  if (!validHeaderValue(headers.Authorization)) {
    delete headers.Authorization;
  }
  if (!headers.Authorization && !serviceToken) {
    throw new Error("No valid admin credentials found: set token in data/cloudflare-admin.json or configure a 0600 Access Service Token file");
  }
  // Never follow redirects with Service Token / Bearer credentials attached.
  let response;
  try {
    response = await fetch(new URL(`/__admin/${action}`, origin), {
      method,
      headers,
      redirect: "manual",
      body: payload ? JSON.stringify(payload) : undefined,
    });
  } catch (error) {
    // Never echo raw fetch/header exception messages that might include request header values.
    const code = error?.cause?.code ?? error?.code ?? "network error";
    throw new Error(`Admin endpoint request failed (${code})`);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    let locationSummary = "";
    const location = response.headers.get("location");
    if (location) {
      try { const u = new URL(location, origin); locationSummary = ` -> ${u.origin}${u.pathname}`; }
      catch { locationSummary = " -> (invalid redirect location)"; }
    }
    throw new Error(`Admin endpoint returned redirect HTTP ${response.status}${locationSummary} (Cloudflare Access may have rejected the Service Token or app path policy)`);
  }
  // Successful full backups can exceed 64 KiB (45 days of roll/poem/achievement data);
  // allow up to the 2 MiB import ceiling on exports so any exportable backup is restorable.
  // Error responses and small command responses stay bounded at 64 KiB.
  const bodyLimit = response.ok ? (action === "export" ? 2 * 1024 * 1024 : 256 * 1024) : 64 * 1024;
  const text = await readBoundedBody(response, bodyLimit);
  const looksHtml = contentType.includes("text/html") || /^\s*<!doctype html|^\s*<html/i.test(text);
  if (!contentType.includes("application/json") || looksHtml) {
    const snippet = text.replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`Expected JSON from admin endpoint, got ${contentType || "unknown content-type"} (HTTP ${response.status}): ${snippet}`);
  }
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error(`Invalid JSON from admin endpoint (HTTP ${response.status})`); }
  if (!response.ok) throw new Error(result?.message ?? `HTTP ${response.status}`);
  return result;
}

if (command === "init") {
  const variables = await localVariables();
  if (!isControlPasswordConfigured(variables.CONTROL_PASSWORD)) throw new Error("Set CONTROL_PASSWORD in .dev.vars (8–512 characters)");
  const publicUrl = args[0] ?? variables.CONTROL_PUBLIC_URL;
  if (!publicUrl) throw new Error("Usage: pnpm cloudflare:init https://your-worker-name.your-subdomain.workers.dev");
  const config = await workerConfig({ ...variables, CONTROL_PUBLIC_URL: publicUrl });
  delete config.storage;
  let credentials;
  try { credentials = await read(credentialsPath); }
  catch (error) { if (error.code !== "ENOENT") throw error; credentials = { token: variables.ADMIN_TOKEN || crypto.randomBytes(32).toString("hex") }; }
  credentials.origin = config.control.publicUrl;
  await privateFile("data/cloudflare-config.json", config);
  await privateFile(credentialsPath, credentials);
  await privateFile("data/cloudflare-secrets.json", { ...configToEnv(config), CONTROL_PASSWORD: variables.CONTROL_PASSWORD, ADMIN_TOKEN: credentials.token });
  console.log(JSON.stringify({ config: "data/cloudflare-config.json", secrets: "data/cloudflare-secrets.json", controlUrl: config.control.publicUrl }, null, 2));
} else if (command === "secrets") {
  const source = await read(args.find((arg) => !arg.startsWith("--")) ?? "data/cloudflare-config.json");
  const config = source.config ?? source;
  let existing = {};
  try { existing = await read("data/cloudflare-secrets.json"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const password = (await localVariables()).CONTROL_PASSWORD ?? existing.CONTROL_PASSWORD;
  if ((password !== undefined || args.includes("--local")) && !isControlPasswordConfigured(password)) {
    throw new Error("Set CONTROL_PASSWORD in .dev.vars (8–512 characters)");
  }
  let credentials;
  try { credentials = await read(credentialsPath); }
  catch (error) { if (error.code !== "ENOENT") throw error; credentials = { token: crypto.randomBytes(32).toString("hex") }; }
  credentials.origin ??= config.control.publicUrl;
  await privateFile(credentialsPath, credentials);
  const bindings = { ...configToEnv(config), ADMIN_TOKEN: credentials.token };
  if (password !== undefined) bindings.CONTROL_PASSWORD = password;
  await privateFile("data/cloudflare-secrets.json", bindings);
  if (args.includes("--local")) {
    const local = { ...bindings, CONTROL_PUBLIC_URL: config.control.publicUrl };
    await fs.writeFile(".dev.vars", Object.entries(local).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { mode: 0o600 });
    await fs.chmod(".dev.vars", 0o600);
    console.log("Local Worker secrets saved to .dev.vars");
  } else {
    const { secrets } = splitWorkerBindings(bindings);
    const workerName = process.env.CLOUDFLARE_WORKER_NAME || "rngdle-automation";
    await uploadSecrets(secrets, workerName);
    console.log(`Secrets uploaded to ${workerName}; plain-text variables and other secrets are unchanged.`);
  }
} else if (command === "origin") {
  const credentials = await read(credentialsPath);
  credentials.origin = args[0];
  await privateFile(credentialsPath, credentials);
  console.log(`Admin origin: ${credentials.origin}`);
} else if (command === "import") {
  const positionals = args.filter((arg) => arg !== "--no-bearer");
  if (!positionals[0]) throw new Error("Usage: pnpm cloudflare import <backup.json>");
  console.log(JSON.stringify(await endpoint("import", "POST", await read(positionals[0]))));
} else if (["status", "pause", "resume"].includes(command)) {
  console.log(JSON.stringify(await endpoint(command, command === "status" ? "GET" : "POST"), null, 2));
} else if (command === "verify") {
  const positionals = args.filter((arg) => arg !== "--no-bearer");
  if (!positionals[0]) throw new Error("Usage: pnpm cloudflare verify <email-binding|rngdle|poem|email>");
  console.log(JSON.stringify(await endpoint("verify", "POST", { type: positionals[0] }), null, 2));
} else if (command === "backup") {
  const fileArg = args.find((arg) => !arg.startsWith("--"));
  const destination = fileArg ?? `backups/workers-${new Date().toISOString().replaceAll(":", "-")}.json`;
  const data = await endpoint("export");
  await privateFile(destination, data);
  console.log(JSON.stringify({ file: destination, days: Object.keys(data.state.days).length }));
} else {
  console.log("Commands: init <url>, secrets [config-or-backup.json] [--local], origin <url>, import <backup.json>, status [--no-bearer], pause, resume, verify <email-binding|rngdle|poem|email>, backup [file] [--no-bearer]");
  process.exitCode = command ? 1 : 0;
}
