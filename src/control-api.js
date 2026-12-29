import { env } from "cloudflare:workers";

// Pages render live data through typed same-Worker Durable Object RPC instead of
// loopback HTTP fetches. Browser identity is verified by Access in middleware;
// only browser-originated data requests use HTTP /api/*.
export async function controlOverview() {
  return /** @type {import("./overview-types.js").OverviewData} */ (
    await env.AUTOMATION.getByName("primary").rpcOverview()
  );
}

export async function controlSettings() {
  return env.AUTOMATION.getByName("primary").rpcSettings();
}

export async function controlLogs(options) {
  return env.AUTOMATION.getByName("primary").rpcLogs(options);
}
