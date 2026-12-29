#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
import { workerConfig, configToEnv, splitWorkerBindings } from "../src/cloud/config.js";
import { PITR_CONFIRM_PHRASE } from "../src/cloud/pitr.js";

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
      throw Object.assign(new Error(`Admin endpoint returned an unexpectedly large response (HTTP ${response.status})`), {
        isSizeLimitError: true,
      });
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
  if (!origin) throw new Error("Set ADMIN_ORIGIN or save origin via `pnpm run cloudflare origin <url>`");

  const headers = { "Content-Type": "application/json" };
  const noBearer = args.includes("--no-bearer") || DISABLE_BEARER;
  // After the Access cutover, management endpoints authenticate with the
  // Cloudflare Access Service Token (App B). Legacy Bearer is opt-in only
  // (--bearer or ADMIN_SEND_BEARER=1) for emergency rollback compatibility.
  const wantLegacyBearer = args.includes("--bearer") || process.env.ADMIN_SEND_BEARER === "1";
  if (wantLegacyBearer && !noBearer && credentials.token) {
    headers.Authorization = `Bearer ${credentials.token}`;
  }
  const serviceToken = await readAccessServiceToken();
  if (serviceToken) {
    headers["CF-Access-Client-Id"] = serviceToken.clientId;
    headers["CF-Access-Client-Secret"] = serviceToken.clientSecret;
  }
  if (!validHeaderValue(headers.Authorization)) {
    delete headers.Authorization;
  }
  if (!headers.Authorization && !serviceToken) {
    throw new Error("No valid admin credentials found: configure a 0600 Access Service Token file at data/cloudflare-access-client.json (or ACCESS_CLIENT_CREDENTIALS)");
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
    throw Object.assign(new Error(`Admin endpoint request failed (${code})`), { isNetworkError: true });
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
  let text;
  try {
    text = await readBoundedBody(response, bodyLimit);
  } catch (error) {
    // Size-limit violations are explicit non-polling errors.
    if (error?.isSizeLimitError) throw error;
    // Known 4xx responses are explicit client rejections EVEN IF the connection
    // drops mid-body: never enter status polling on a 4xx.
    if (response.status >= 400 && response.status < 500) {
      throw Object.assign(new Error(`Admin endpoint returned HTTP ${response.status} (response body interrupted before completion; treating 4xx as an explicit rejection)`), {
        httpStatus: response.status,
        pitrUncertain: false,
      });
    }
    // Socket/stream errors while reading a 5xx body (e.g. server aborts mid-response
    // after writing partial 500 headers/body) are transport interruptions -> uncertain.
    throw Object.assign(new Error(`Admin endpoint response interrupted while reading body (HTTP ${response.status})`), {
      isNetworkError: response.status >= 500,
      pitrUncertain: response.status >= 500,
      httpStatus: response.status,
    });
  }
  const looksHtml = contentType.includes("text/html") || /^\s*<!doctype html|^\s*<html/i.test(text);
  if (!contentType.includes("application/json") || looksHtml) {
    const snippet = text.replace(/\s+/g, " ").slice(0, 200);
    throw Object.assign(new Error(`Expected JSON from admin endpoint, got ${contentType || "unknown content-type"} (HTTP ${response.status}): ${snippet}`), {
      // Only non-JSON 5xx responses may indicate a restarted/aborted DO session.
      pitrUncertain: !response.ok && response.status >= 500,
      httpStatus: response.status,
    });
  }
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error(`Invalid JSON from admin endpoint (HTTP ${response.status})`); }
  if (!response.ok) {
    throw Object.assign(new Error(result?.message ?? `HTTP ${response.status}`), {
      httpStatus: response.status,
      code: result?.code ?? null,
      // Known structured server errors (code present, or 4xx) are explicit
      // rejections and must NEVER be retried/polled as a restore completion.
      pitrUncertain: response.status >= 500 && !result?.code,
    });
  }
  return result;
}

// Flag helpers for PITR CLI commands. Never include secret header values in errors.
function flagValue(flagName) {
  const idx = args.indexOf(flagName);
  if (idx === -1) return undefined;
  const value = args[idx + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flagName} requires a value`);
  return value;
}

function looksLikeTimestampInput(value) {
  if (typeof value !== "string" || !value) return false;
  if (/^\d{10,}$/.test(value.trim())) return true; // epoch ms/s digits
  return /T\d{2}:\d{2}/.test(value) && Number.isFinite(Date.parse(value));
}

async function runPitrMutation(command) {
  const valueFlagsForRestore = new Set(["--bookmark", "--timestamp", "--operation-id", "--poll-attempts", "--poll-interval-ms"]);
  const valueFlagsForUndo = new Set(["--operation-id", "--poll-attempts", "--poll-interval-ms"]);
  const valueFlags = command === "pitr-undo" ? valueFlagsForUndo : valueFlagsForRestore;
  const booleanFlags = new Set(["--no-bearer", "--bearer"]);
  const allowedFlags = new Set([...valueFlags, ...booleanFlags]);

  const positionals = [];
  const seenFlags = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!allowedFlags.has(arg)) {
        if (command === "pitr-undo" && (arg === "--bookmark" || arg === "--timestamp")) {
          throw new Error(`pitr-undo does not accept ${arg}; Usage: pnpm run cloudflare pitr-undo [--operation-id <id>]`);
        }
        throw new Error(`Unknown or unsupported flag ${arg} for ${command}`);
      }
      if (seenFlags.has(arg)) throw new Error(`Duplicate flag ${arg}`);
      seenFlags.add(arg);
      if (valueFlags.has(arg)) {
        flagValue(arg); // validates flag has a non-empty value not starting with --
        i++; // skip flag value
      }
    } else {
      positionals.push(arg);
    }
  }

  const operationId = flagValue("--operation-id") ?? crypto.randomUUID();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(operationId)) {
    throw new Error("--operation-id must be 8-64 alphanumeric, underscore, or hyphen characters");
  }

  const bookmarkFlag = seenFlags.has("--bookmark") ? flagValue("--bookmark") : undefined;
  const timestampFlag = seenFlags.has("--timestamp") ? flagValue("--timestamp") : undefined;

  const payload = { confirm: PITR_CONFIRM_PHRASE, operationId };
  let route;
  if (command === "pitr-undo") {
    if (positionals.length > 0 || bookmarkFlag !== undefined || timestampFlag !== undefined) {
      throw new Error("Usage: pnpm run cloudflare pitr-undo [--operation-id <id>] — pitr-undo does not accept bookmark, timestamp, or positional target arguments");
    }
    route = "pitr/undo";
  } else {
    route = "pitr/restore";
    const targetCount = positionals.length + (bookmarkFlag !== undefined ? 1 : 0) + (timestampFlag !== undefined ? 1 : 0);
    if (targetCount !== 1) {
      throw new Error("Usage: pnpm run cloudflare pitr-restore <bookmark|timestamp> | --bookmark <bm> | --timestamp <iso-or-ms> — provide EXACTLY ONE target (positional or flag, not both)");
    }
    if (bookmarkFlag !== undefined) payload.bookmark = bookmarkFlag;
    else if (timestampFlag !== undefined) payload.timestamp = timestampFlag;
    else if (looksLikeTimestampInput(positionals[0])) payload.timestamp = positionals[0];
    else payload.bookmark = positionals[0];
  }

  const pollAttemptsRaw = Number(flagValue("--poll-attempts") ?? process.env.PITR_POLL_ATTEMPTS ?? 30);
  const pollIntervalRaw = Number(flagValue("--poll-interval-ms") ?? process.env.PITR_POLL_INTERVAL_MS ?? 2000);
  const pollAttempts = Number.isFinite(pollAttemptsRaw) && pollAttemptsRaw >= 1 ? Math.min(600, Math.floor(pollAttemptsRaw)) : 30;
  const pollIntervalMs = Number.isFinite(pollIntervalRaw) && pollIntervalRaw >= 0 ? Math.min(30_000, Math.floor(pollIntervalRaw)) : 2000;

  const expectedMode = command === "pitr-undo" ? "undo" : "restore";
  const matchesExpected = (status) =>
    Boolean(status) &&
    status.guardUnavailable !== true &&
    status.operationId === operationId &&
    status.phase === "restored_paused" &&
    status.paused === true &&
    (status.record == null || (status.record.mode ?? "restore") === expectedMode);

  let result;
  try {
    result = await endpoint(route, "POST", payload);
  } catch (error) {
    // A restart caused by DO ctx.abort() interrupts the HTTP response: only
    // retry-poll on connection resets / network failures / non-structured 5xx.
    if (!error?.isNetworkError && !error?.pitrUncertain) throw error;
    console.error(`Connection interrupted after requesting ${command} (expected during DO session abort); polling pitr-status for operation ${operationId}...`);
    for (let attempt = 1; attempt <= pollAttempts; attempt++) {
      if (pollIntervalMs > 0) await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      let status = null;
      try {
        status = await endpoint("pitr/status", "GET");
      } catch {
        continue; // transient DO restart / unavailable; keep bounded polling
      }
      if (matchesExpected(status)) {
        console.log(JSON.stringify({ confirmed: true, operationId, via: "status-polling", status }, null, 2));
        return;
      }
      if (status && !status.guardActive && !status.guardUnavailable && status.phase === null) {
        throw new Error(`PITR guard disappeared before operation ${operationId} was confirmed restored_paused; last status: ${JSON.stringify(status)}`);
      }
    }
    throw new Error(`Did not observe phase "restored_paused" and paused=true for operation ${operationId} within ${pollAttempts} status polls; inspect with \`pnpm run cloudflare pitr-status\` before clearing the guard`);
  }

  console.log(JSON.stringify({ ...result, operationId }, null, 2));
}

if (command === "init") {
  const variables = await localVariables();
  const publicUrl = args[0] ?? variables.CONTROL_PUBLIC_URL;
  if (!publicUrl) throw new Error("Usage: pnpm cloudflare:init https://your-worker-domain.example.com");
  const config = await workerConfig({ ...variables, CONTROL_PUBLIC_URL: publicUrl });
  delete config.storage;
  let credentials = {};
  try { credentials = await read(credentialsPath); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  credentials.origin = config.control.publicUrl;
  const { secrets } = splitWorkerBindings(variables);
  await privateFile("data/cloudflare-config.json", config);
  await privateFile(credentialsPath, credentials);
  await privateFile("data/cloudflare-secrets.json", secrets);
  console.log(JSON.stringify({ config: "data/cloudflare-config.json", secrets: "data/cloudflare-secrets.json", origin: config.control.publicUrl }, null, 2));
} else if (command === "secrets") {
  const explicitArg = args.find((arg) => !arg.startsWith("--"));
  const configPath = explicitArg ?? "data/cloudflare-config.json";
  const source = await read(configPath);
  const config = source.config ?? source;
  // By default, the explicitly supplied config/backup file is authoritative for
  // business addresses (so restoring a backup never overwrites recipient/sender
  // emails with local developer .dev.vars values). Only merge local .dev.vars /
  // process.env overrides when no file argument was given OR --merge-local-vars
  // is explicitly requested.
  const mergeLocal = (!explicitArg || args.includes("--merge-local-vars")) && !args.includes("--no-merge-local-vars");
  const bindings = configToEnv(config);
  if (mergeLocal) {
    const local = await localVariables();
    for (const name of ["RNGDLE_EMAIL", "MAIL_FROM", "MAIL_TO", "INBOUND_AUTH_TO", "INBOUND_AUTH_FROM"]) {
      if (typeof local[name] === "string" && local[name].trim()) bindings[name] = local[name].trim();
    }
  }
  await privateFile("data/cloudflare-secrets.json", bindings);
  if (args.includes("--local")) {
    const localVars = { ...bindings, CONTROL_PUBLIC_URL: config.control.publicUrl };
    await fs.writeFile(".dev.vars", Object.entries(localVars).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { mode: 0o600 });
    await fs.chmod(".dev.vars", 0o600);
    console.log("Local Worker variables saved to .dev.vars");
  } else {
    const { secrets } = splitWorkerBindings(bindings);
    const workerName = process.env.CLOUDFLARE_WORKER_NAME || "rngdle-automation";
    await uploadSecrets(secrets, workerName);
    console.log(`Secrets uploaded to ${workerName}; plain-text variables and other secrets are unchanged.`);
  }
} else if (command === "origin") {
  if (!args[0]) throw new Error("Usage: pnpm cloudflare origin <url>");
  let credentials = {};
  try { credentials = await read(credentialsPath); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  credentials.origin = args[0];
  await privateFile(credentialsPath, credentials);
  console.log(`Admin origin: ${credentials.origin}`);
} else if (command === "import") {
  const positionals = args.filter((arg) => arg !== "--no-bearer" && arg !== "--bearer");
  if (!positionals[0]) throw new Error("Usage: pnpm cloudflare import <backup.json>");
  console.log(JSON.stringify(await endpoint("import", "POST", await read(positionals[0]))));
} else if (["status", "pause", "resume"].includes(command)) {
  console.log(JSON.stringify(await endpoint(command, command === "status" ? "GET" : "POST"), null, 2));
} else if (command === "pitr-status") {
  console.log(JSON.stringify(await endpoint("pitr/status", "GET"), null, 2));
} else if (command === "pitr-bookmark") {
  console.log(JSON.stringify(await endpoint("pitr/bookmark", "GET"), null, 2));
} else if (command === "pitr-clear-guard") {
  console.log(JSON.stringify(await endpoint("pitr/clear-guard", "POST", {}), null, 2));
} else if (command === "pitr-restore" || command === "pitr-undo") {
  await runPitrMutation(command);
} else if (command === "verify") {
  const positionals = args.filter((arg) => arg !== "--no-bearer" && arg !== "--bearer");
  if (!positionals[0]) throw new Error("Usage: pnpm cloudflare verify <email-binding|rngdle|poem|email>");
  console.log(JSON.stringify(await endpoint("verify", "POST", { type: positionals[0] }), null, 2));
} else if (command === "backup") {
  const fileArg = args.find((arg) => !arg.startsWith("--"));
  const destination = fileArg ?? `backups/workers-${new Date().toISOString().replaceAll(":", "-")}.json`;
  const data = await endpoint("export");
  await privateFile(destination, data);
  console.log(JSON.stringify({ file: destination, days: Object.keys(data.state.days).length }));
} else {
  console.log("Commands (full reference and side-effect warnings in README.md > 管理与备份):");
  console.log("  Read-only:      status | backup [file] | pitr-status | pitr-bookmark");
  console.log("  Schedule:       pause | resume");
  console.log("  Config/Secrets: init <url> | origin <url> | secrets [config-or-backup.json] [--local] [--merge-local-vars] | import <backup.json>");
  console.log("  PITR (backup first!): pitr-restore <bookmark|timestamp> | --bookmark <bm> | --timestamp <iso-or-ms> [--operation-id <id>] | pitr-undo [--operation-id <id>] | pitr-clear-guard");
  console.log("  Verify (side effects!): verify email-binding (config-only, safe) | verify rngdle | verify poem (uses Workers AI) | verify email (sends real email)");
  process.exitCode = command ? 1 : 0;
}
