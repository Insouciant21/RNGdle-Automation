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
async function exists(file) {
  try { await fs.access(file); return true; }
  catch { return false; }
}
const credentialsPath = process.env.ADMIN_CREDENTIALS ?? process.env.MIGRATION_CREDENTIALS ??
  (await exists("data/cloudflare-admin.json") || !(await exists("data/cloudflare-migration.json"))
    ? "data/cloudflare-admin.json"
    : "data/cloudflare-migration.json");
async function privateFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await fs.chmod(file, 0o600);
}
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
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
function cfCli(...values) {
  return JSON.parse(run("pnpm", ["exec", "cf", ...values, "--quiet"], { env: process.env }));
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
async function endpoint(action, method = "GET", payload) {
  const credentials = await read(credentialsPath);
  const origin = process.env.ADMIN_ORIGIN ?? process.env.MIGRATION_ORIGIN ?? credentials.origin;
  if (!origin) throw new Error("Set ADMIN_ORIGIN to the deployed Worker URL");
  const response = await fetch(new URL(`/__admin/${action}`, origin), {
    method,
    headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? `HTTP ${response.status}`);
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
  if (typeof bindings.LLM_MODEL !== "string" || !bindings.LLM_MODEL.startsWith("@cf/")) delete bindings.LLM_MODEL;
  if (!new Set(["disabled", "none", "low", "high", "max"]).has(bindings.LLM_THINKING)) delete bindings.LLM_THINKING;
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
  if (!args[0]) throw new Error("Usage: pnpm cloudflare import <backup.json>");
  console.log(JSON.stringify(await endpoint("import", "POST", await read(args[0]))));
} else if (["status", "pause", "resume"].includes(command)) {
  console.log(JSON.stringify(await endpoint(command, command === "status" ? "GET" : "POST"), null, 2));
} else if (command === "verify") {
  console.log(JSON.stringify(await endpoint("verify", "POST", { type: args[0] }), null, 2));
} else if (command === "backup") {
  const destination = args[0] ?? `backups/workers-${new Date().toISOString().replaceAll(":", "-")}.json`;
  const data = await endpoint("export");
  await privateFile(destination, data);
  console.log(JSON.stringify({ file: destination, days: Object.keys(data.state.days).length }));
} else if (command === "preflight") {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const zoneName = process.env.CLOUDFLARE_ZONE_NAME;
  const hostname = process.env.CONTROL_HOSTNAME;
  if (!account || !zoneName || !hostname) throw new Error("Set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ZONE_NAME, and CONTROL_HOSTNAME before preflight");
  const zones = cfCli("zones", "list", "--name", zoneName, "--per-page", "100");
  const workers = cfCli("workers", "list", "--per-page", "100");
  let subscriptions = [];
  let subscriptionAccess = true;
  try { subscriptions = cfCli("accounts", "subscriptions", "get", "--per-page", "100"); }
  catch { subscriptionAccess = false; }
  const zone = zones[0];
  let dns = [];
  let dnsAccess = true;
  try { dns = zone ? cfCli("dns", "records", "list", "--zone", zone.id, "--name", hostname, "--per-page", "100") : []; }
  catch { dnsAccess = false; }
  const domain = workers
    .flatMap((worker) => (worker.references?.domains ?? []).map((entry) => ({ ...entry, service: worker.name })))
    .filter((entry) => entry.hostname === hostname);
  const sampleSubdomainUrl = workers.find((worker) => worker.subdomain?.url)?.subdomain.url;
  const subdomainSuffix = sampleSubdomainUrl ? new URL(sampleSubdomainUrl).hostname.split(".").slice(1).join(".") : undefined;
  const subdomain = subdomainSuffix ? { subdomain: subdomainSuffix, url: `https://${hostname}.${subdomainSuffix}` } : {};
  // `cf` CLI exposes Custom Domains but not zone-level Workers Routes; report
  // routes as unchecked rather than fabricating hostname/* patterns.
  const routes = null;
  await privateFile("data/cloudflare-preflight.json", { account, zone, domain, subscriptions, subdomain, dns, routes, routesChecked: false });
  console.log(JSON.stringify({ account, zone: zone?.name, zoneId: zone?.id, existingWorkerDomains: domain,
    subdomain: subdomain.subdomain, subscriptionAccess, dnsAccess, existingRoutes: routes, routesChecked: false,
    plans: subscriptions.map((entry) => ({ name: entry.rate_plan?.public_name ?? entry.rate_plan?.id, status: entry.state })) }, null, 2));
} else {
  console.log("Commands: init <url>, secrets [config-or-backup.json] [--local], origin <url>, import <backup.json>, status, pause, resume, verify <email-binding|rngdle|poem|email>, backup [file], preflight");
  process.exitCode = command ? 1 : 0;
}
