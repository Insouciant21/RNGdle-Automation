import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cache = path.join(os.homedir(), ".cache/ms-playwright");
const chromium = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
  .map((name) => path.join(cache, name, "chrome-linux64/chrome")).find((file) => fs.existsSync(file)) : undefined;

export default defineConfig({
  testDir: "test/e2e",
  workers: 1,
  // Use the IPv6 loopback literal: WSL2 policy-routing rules send outbound
  // 127.0.0.1 SYNs for unbound ports to a virtual gateway (no fast RST), which
  // stalls Playwright's pre-launch availability probe for minutes.
  use: { baseURL: "http://[::1]:4322", browserName: "chromium", launchOptions: chromium ? { executablePath: chromium } : {} },
  webServer: {
    command: "pnpm build && node scripts/preview-test.mjs",
    url: "http://[::1]:4322/favicon.png",
    timeout: 60000,
    reuseExistingServer: false,
    // Send SIGTERM to the process group so preview-test.mjs can delete its temp
    // directory and 0600 private JWK instead of being SIGKILLed by default.
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
  },
});
