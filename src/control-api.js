import { env } from "cloudflare:workers";

// Pages render live data through typed same-Worker Durable Object RPC instead of
// loopback HTTP fetches. Only browser-originated requests use HTTP /api/*.
export async function controlOverview() {
  return env.AUTOMATION.getByName("primary").rpcOverview();
}

export async function controlSettings() {
  return env.AUTOMATION.getByName("primary").rpcSettings();
}

export async function controlLogs(options) {
  return env.AUTOMATION.getByName("primary").rpcLogs(options);
}

export async function controlSession(cookieHeader) {
  return env.AUTOMATION.getByName("primary").rpcControlSession(cookieHeader);
}
