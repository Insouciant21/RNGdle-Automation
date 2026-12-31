import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { importJWK, SignJWT } from "jose";
import { deriveCsrfToken } from "../../src/access-auth.js";
import { bundle, fixtureConfig } from "../helpers/cloud-fixture.js";

const ISSUER = "https://insouciant21.cloudflareaccess.com";
const BROWSER_AUD = "e2e-browser-aud";
const ADMIN_AUD = "e2e-admin-aud";
const ORIGIN = "http://[::1]:4322";

let cachedKey = null;
async function signingKey() {
  if (!cachedKey) {
    const keyPath = (await fs.readFile(path.resolve("test-results/.e2e-key-path"), "utf8")).trim();
    const jwk = JSON.parse(await fs.readFile(keyPath, "utf8"));
    cachedKey = await importJWK(jwk, "RS256");
  }
  return cachedKey;
}

async function mintToken({ aud = BROWSER_AUD, sub = "e2e-user-1", commonName, expiresInSeconds = 3600 } = {}) {
  const claims = { type: "app" };
  if (commonName !== undefined) claims.common_name = commonName;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "e2e-key", typ: "JWT" })
    .setJti(crypto.randomUUID())
    .setIssuer(ISSUER)
    .setAudience(aud)
    .setSubject(sub)
    .setIssuedAt(now - 10)
    .setExpirationTime(now + expiresInSeconds)
    .sign(await signingKey());
}

const browserJwt = () => mintToken();
const adminJwt = () => mintToken({ aud: ADMIN_AUD, sub: "", commonName: "e2e-service-token.access" });

async function adminHeaders() {
  return { "cf-access-jwt-assertion": await adminJwt() };
}

async function browserWriteHeaders() {
  const token = await browserJwt();
  return {
    "cf-access-jwt-assertion": token,
    "x-csrf-token": await deriveCsrfToken(token, BROWSER_AUD, "e2e-user-1"),
    Origin: ORIGIN,
    "sec-fetch-site": "same-origin",
  };
}

async function loginBrowser(page) {
  const token = await browserJwt();
  await page.context().addCookies([{ name: "CF_Authorization", value: token, url: ORIGIN }]);
  return token;
}

// SSR renders overview into an application/json script; override that embedded
// initial state to simulate specific SSR states without relying on client API calls.
async function mockInitialOverview(page, transform) {
  await page.route((url) => url.pathname === "/" || url.pathname === "/auth", async (route) => {
    const response = await route.fetch();
    let html = await response.text();
    html = html.replace(/(<script type="application\/json" id="initial-overview">)([\s\S]*?)(<\/script>)/, (_match, open, json, close) => {
      const data = transform(JSON.parse(json));
      return `${open}${JSON.stringify(data).replace(/</g, "\\u003c")}${close}`;
    });
    await route.fulfill({ response, body: html });
  });
}

test.beforeAll(async ({ request }) => {
  const data = await bundle();
  data.state.days["2026-10-17"] = {
    status: "success",
    emailSentAt: "2026-10-17T00:04:00Z",
    attempts: 1,
    poemAttempts: 1,
    emailAttempts: 1,
    rolledAt: "2026-10-17T00:01:00Z",
    poemSubmittedAt: "2026-10-17T00:02:00Z",
    result: {
      number: 654322,
      earnedEp: 6200,
      totalEp: 100,
      rarity: "uncommon",
      badges: [{ id: "EVEN", label: "Even Steven", emoji: "⚖️", description: "Rolled an even number", score: 2500, rarity: "uncommon", isNew: true }],
      poem: "silver water",
    },
    poemModel: "@cf/test/old-model",
    achievements: {
      fetchedAt: "2026-10-17T00:03:00Z",
      displayName: "player",
      profileUrl: "https://www.rngdle.com/u/player#achievements",
      equippedTitle: "Old Title",
      totalAwards: 12,
      newlyUnlocked: [],
      poetry: { total: 40, currentRun: 5, bestRun: 20 },
    },
  };
  data.state.days["2026-10-18"] = { status: "success", emailSentAt: "2026-10-18T00:05:00Z", attempts: 1,
    poemModel: "@cf/test/new-model",
    result: { number: 123456, earnedEp: 100, totalEp: 200, badges: [], poem: "mountains rise" },
    achievements: {
      fetchedAt: "2026-10-18T00:04:00Z",
      displayName: "player",
      profileUrl: "https://www.rngdle.com/u/player#achievements",
      equippedTitle: "Teller of Tales",
      totalAwards: 39,
      newlyUnlocked: [
        { key: "poet:100:lifetime", name: "Poetry Collection", symbol: "❧", label: "100 poems", title: "Troubadour" },
      ],
      poetry: {
        total: 102, currentRun: 2, bestRun: 98,
        nextMilestone: { target: 1000, label: "1,000 poems", remaining: 898 },
        nextStreakTitle: { title: "The Unbroken Line", target: 100, remaining: 98 },
      },
    } };
  const response = await request.post("/__admin/import", { headers: await adminHeaders(), data });
  // beforeAll re-runs per worker; tolerate 409 once seeded on persistent local state.
  expect([200, 409]).toContain(response.status());
});

test("Astro serves SSR data on routed views with transitions and editable DO settings", async ({ page, baseURL }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // Unauthenticated browser SSR requests redirect to Access login (relative path locally).
  const anon = await page.context().request.get("/", { maxRedirects: 0, headers: { Accept: "text/html" } });
  expect(anon.status()).toBe(302);
  expect(anon.headers()["location"]).toMatch(/^\/cdn-cgi\/access\/login\?/);
  expect(anon.headers()["cache-control"]).toBe("private, no-store");
  expect(anon.headers()["cdn-cache-control"]).toBe("no-store");

  // Legacy /login aliases always redirect to "/" (which then sends anonymous users to Access).
  for (const path of ["/login", "/login/", "/login.html"]) {
    const res = await page.context().request.get(path, { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers()["location"]).toBe("/");
    expect(res.headers()["cdn-cache-control"]).toBe("no-store");
  }

  await loginBrowser(page);
  let sessionApiCalls = 0;
  let overviewApiCalls = 0;
  const trackApis = (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname === "/api/auth/session") sessionApiCalls++;
    if (pathname === "/api/overview") overviewApiCalls++;
  };
  page.on("request", trackApis);
  await page.goto("/");
  await expect(page.locator("#roll-number")).toHaveText("123456");
  await expect(page).toHaveTitle("Overview · RNGdle Control");
  await expect(page.getByRole("link", { name: "Sign out", exact: true })).toHaveAttribute("href", "/cdn-cgi/access/logout");
  // First paint reuses SSR session/CSRF and overview hydration without extra API calls.
  await page.waitForTimeout(1500);
  expect(sessionApiCalls).toBe(0);
  expect(overviewApiCalls).toBe(0);

  // Authenticated requests to login aliases redirect back to / at the server.
  for (const path of ["/login", "/login/", "/login.html"]) {
    const res = await page.context().request.get(path, { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers()["location"]).toBe("/");
    expect(res.headers()["cdn-cache-control"]).toBe("no-store");
  }
  const sansFont = await page.evaluate(async () => {
    await document.fonts.load('16px "Inter Variable"');
    return {
      loaded: document.fonts.check('16px "Inter Variable"'),
      bodyFamily: getComputedStyle(document.body).fontFamily,
    };
  });
  expect(sansFont.loaded).toBe(true);
  expect(sansFont.bodyFamily).toContain('"Inter Variable"');
  await expect(page.locator("#poem-text")).toHaveText("mountains rise");
  await expect(page.locator("#poem-model-badge")).toHaveText("@cf/test/new-model");
  await expect(page.locator("#achievements-section")).toBeVisible();
  await expect(page.locator("#achievements-equipped")).toHaveText("Teller of Tales");
  await expect(page.locator("#achievements-unlocked-list")).toContainText("Troubadour");
  await expect(page.locator("#poetry-total")).toHaveText("102");
  await expect(page.locator("#poetry-best-run")).toHaveText("98");
  await expect(page.locator("#poetry-next-streak")).toContainText("98 more in a row");
  await expect(page.locator("#schedule-meta")).toHaveText("01:00 UTC");
  await expect(page.locator("#history-reset")).toBeHidden();
  await expect(page.locator("#likes-meter")).toBeHidden();
  // SSR history rows interpolate the rarity class (not a literal template string).
  await expect(page.locator('.history-row[data-date="2026-10-17"] .history-num')).toHaveAttribute("class", /rarity-/);
  expect(await page.locator('.history-row[data-date="2026-10-17"] .history-num').getAttribute("class")).not.toContain("${");
  const html = await (await page.context().request.get("/")).text();
  expect(html).toContain("123456");
  expect(html).toContain("mountains rise");

  // Switch to an older run via Recent runs ledger and preview email inline
  await page.locator('.history-row[data-date="2026-10-17"]').click();
  await expect(page.locator("#roll-number")).toHaveText("654322");
  await expect(page.locator("#poem-text")).toHaveText("silver water");
  await expect(page.locator("#poem-model-badge")).toHaveText("@cf/test/old-model");
  await expect(page.locator("#email-attempts")).toHaveText("1");
  await expect(page.locator("#badge-list")).toContainText("Even Steven");
  await expect(page.locator("#achievements-equipped")).toHaveText("Old Title");
  await expect(page.locator("#achievements-unlocked-list")).toContainText("No new achievements");
  await expect(page.locator("#preview-open")).toHaveAttribute("href", "/preview/email?type=result&date=2026-10-17");
  const oldPreview = await page.context().request.get("/preview/email?type=result&date=2026-10-17");
  expect(await oldPreview.text()).toContain("Old Title");
  await expect(page.locator("#history-reset")).toBeVisible();
  await page.locator("#preview-toggle").click();
  await expect(page.locator("#preview-drawer")).toBeVisible();
  await page.locator("#history-reset").click();
  await expect(page.locator("#roll-number")).toHaveText("123456");
  // Polling every 3s must keep identical badge/history DOM nodes (no rebuild churn).
  const stableNodes = await page.evaluate(async () => {
    const badge = document.querySelector("#badge-list")?.firstElementChild ?? null;
    const historyRow = document.querySelector("#history-list")?.firstElementChild ?? null;
    await new Promise((resolve) => setTimeout(resolve, 3400));
    return {
      badgeSame: badge === (document.querySelector("#badge-list")?.firstElementChild ?? null),
      historySame: historyRow === (document.querySelector("#history-list")?.firstElementChild ?? null),
    };
  });
  expect(stableNodes).toEqual({ badgeSame: true, historySame: true });
  await page.locator("#preview-toggle").click();
  await expect(page.locator("#preview-drawer")).toBeHidden();

  overviewApiCalls = 0;
  sessionApiCalls = 0;
  await page.getByRole("link", { name: "Logs", exact: true }).click();
  await expect(page).toHaveURL(/\/logs$/);
  await expect(page).toHaveTitle("Logs · RNGdle Control");
  await page.waitForTimeout(600);
  expect(sessionApiCalls).toBe(0);
  expect(overviewApiCalls).toBe(0);
  const logsResponse = await page.context().request.get("/logs");
  expect(logsResponse.headers()["cache-control"]).toBe("private, no-store");
  expect(logsResponse.headers()["cdn-cache-control"]).toBe("no-store");
  let overviewPolls = 0;
  page.on("request", (req) => { if (new URL(req.url()).pathname === "/api/overview") overviewPolls++; });
  await page.waitForTimeout(3200);
  expect(overviewPolls).toBe(0);
  await expect(page.locator("#log-panel")).toContainText("Backup imported");
  await page.locator("#log-search").fill("Backup");
  await expect(page.locator("#log-panel")).toContainText("Backup imported");
  await page.locator("#log-search").fill("nonexistent-term-xyz");
  await expect(page.locator("#log-panel")).toContainText("No logs match");
  await page.locator("#log-search-clear").click();
  await expect(page.locator("#log-panel")).toContainText("Backup imported");
  const warnQuery = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/logs" && new URL(res.url()).searchParams.get("level") === "warn");
  await page.locator("#log-level").selectOption("warn");
  await warnQuery;
  await expect(page.locator("#log-panel")).not.toContainText("Backup imported");
  await page.locator("#log-level").selectOption("all");
  await expect(page.locator("#log-panel")).toContainText("Backup imported");
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  await page.screenshot({ path: "test-results/control-logs.png" });
  const logsHtml = await (await page.context().request.get("/logs")).text();
  expect(logsHtml).toContain("Backup imported");
  await page.getByRole("link", { name: "Authentication", exact: true }).click();
  await expect(page).toHaveURL(/\/auth$/);
  await expect(page).toHaveTitle("Authentication · RNGdle Control");
  await expect(page.locator("#rngdle-account")).toHaveText("player@example.com");
  await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#inbound-auth-tag")).toHaveText("Optional · Off");
  await expect(page.locator("#inbound-auth-from")).toHaveText("player@example.com");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page).toHaveTitle("Settings · RNGdle Control");
  await expect(page.locator("#view-settings")).toHaveAttribute("data-settings-loaded", "true");
  await page.locator('input[name="POEM_ENABLED"]').uncheck();
  const emailNotifications = page.getByRole("checkbox", { name: "Email notifications" });
  const botReports = page.getByRole("checkbox", { name: "Bot daily reports" });
  await emailNotifications.uncheck();
  await expect(page.locator("#settings-state-tag")).toHaveText("Saved");
  await page.reload();
  await expect(emailNotifications).not.toBeChecked();
  await expect(botReports).toBeChecked();
  await expect(page.locator('[data-setting-row="POEM_ENABLED"] .settings-meta')).toBeVisible();
  await expect(page.locator('[data-setting-row="POEM_ENABLED"] .settings-meta')).toContainText("Default: On");
  await page.locator('[data-setting-row="POEM_ENABLED"] [data-setting-reset="POEM_ENABLED"]').click();
  await expect(page.locator('[data-setting-row="POEM_ENABLED"] .settings-meta')).toBeHidden();
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  await page.screenshot({ path: "test-results/control-auth.png" });
  await page.getByRole("link", { name: "Logs", exact: true }).click();
  await expect(page).toHaveURL(/\/logs$/);
  await expect(page.locator("#log-panel")).toContainText("Backup imported");
  const preview = await page.context().request.get("/preview/email");
  expect(preview.status()).toBe(200);
  expect(await preview.text()).toContain("123456");
  expect(preview.headers()["content-security-policy"]).toContain("default-src 'none'");
  await page.goto("/");
  await page.screenshot({ path: "test-results/control-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#roll-number")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/control-mobile.png" });
  await expect(page.getByRole("link", { name: "Sign out", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("Settings save rapid edits in order and preserve newer edits while a response is pending", async ({ page }) => {
  await loginBrowser(page);
  await page.goto("/settings");
  const bot = page.getByRole("checkbox", { name: "Bot daily reports" });
  const thinking = page.getByRole("combobox", { name: "Reasoning effort" });
  const state = page.locator("#settings-state-tag");
  const checked = await bot.isChecked();
  const effort = (await thinking.inputValue()) === "high" ? "low" : "high";
  const releases = [Promise.withResolvers(), Promise.withResolvers()];
  const patches = [];
  await page.route("**/api/settings", async (route) => {
    const index = patches.push(route.request().postDataJSON()) - 1;
    await releases[index]?.promise;
    await route.continue();
  });

  try {
    await bot.setChecked(!checked);
    await expect.poll(() => patches.length).toBe(1);
    await bot.setChecked(checked);
    await thinking.selectOption(effort);
    await expect(state).toHaveText("Saving…");
    expect(patches).toEqual([{ BOT_NOTIFICATIONS_ENABLED: !checked }]);

    releases[0].resolve();
    await expect.poll(() => patches.length).toBe(2);
    await expect(bot).toBeChecked({ checked });
    await expect(thinking).toHaveValue(effort);
  } finally {
    for (const release of releases) release.resolve();
  }

  await expect(state).toHaveText("Saved");
  expect(patches[1]).toEqual({ BOT_NOTIFICATIONS_ENABLED: checked, LLM_THINKING: effort });
  await page.reload();
  await expect(bot).toBeChecked({ checked });
  await expect(thinking).toHaveValue(effort);
});

test("Settings preserve failed and queued saves after navigating away", async ({ page }) => {
  await loginBrowser(page);
  await page.goto("/settings");
  const bot = page.getByRole("checkbox", { name: "Bot daily reports" });
  const interval = page.getByRole("spinbutton", { name: "RNGdle retry interval" });
  const checked = !(await bot.isChecked());
  const nextValue = (await interval.inputValue()) === "17" ? "18" : "17";
  const failure = Promise.withResolvers();
  const patches = [];
  await page.route("**/api/settings", async (route) => {
    patches.push(route.request().postDataJSON());
    if (patches.length === 1) {
      await failure.promise;
      await route.fulfill({ status: 503, json: { message: "Settings temporarily unavailable." } });
    } else {
      await route.continue();
    }
  });

  try {
    await bot.setChecked(checked);
    await expect.poll(() => patches.length).toBe(1);
    await interval.fill(nextValue);
    await interval.press("Enter");
    await page.getByRole("link", { name: "Logs", exact: true }).click();
    await expect(page).toHaveURL(/\/logs$/);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
  } finally {
    failure.resolve();
  }

  const state = page.locator("#settings-state-tag");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(state).toHaveText("Save failed");
  await expect(page.locator("#settings-feedback")).toContainText("Settings temporarily unavailable");
  await expect(bot).toBeChecked({ checked });
  await expect(interval).toHaveValue(nextValue);
  expect(patches).toEqual([{ BOT_NOTIFICATIONS_ENABLED: checked }]);

  await page.getByRole("button", { name: "Retry save" }).click();
  await expect(state).toHaveText("Saved");
  expect(patches[1]).toEqual({ BOT_NOTIFICATIONS_ENABLED: checked, RETRY_MINUTES: Number(nextValue) });
  await page.reload();
  await expect(bot).toBeChecked({ checked });
  await expect(interval).toHaveValue(nextValue);
});

test("Settings validate numeric edits, retain a failed save for retry, and reset to defaults", async ({ page }) => {
  await loginBrowser(page);
  await page.goto("/settings");
  const bot = page.getByRole("checkbox", { name: "Bot daily reports" });
  const interval = page.getByRole("spinbutton", { name: "RNGdle retry interval" });
  const nextValue = (await interval.inputValue()) === "17" ? "18" : "17";
  const state = page.locator("#settings-state-tag");
  const feedback = page.locator("#settings-feedback");
  const patches = [];
  await page.route("**/api/settings", async (route) => {
    patches.push(route.request().postDataJSON());
    if (patches.length === 2) {
      await route.fulfill({ status: 503, json: { message: "Settings temporarily unavailable." } });
    } else {
      await route.continue();
    }
  });

  await interval.fill("");
  await interval.press("Tab");
  await expect(interval).toHaveAttribute("aria-invalid", "true");
  await expect(feedback).toContainText("must be a whole number between 1 and 180");

  await interval.fill("17.00000001");
  await interval.press("Tab");
  await expect(interval).toHaveAttribute("aria-invalid", "true");
  const checked = !(await bot.isChecked());
  await bot.setChecked(checked);
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ BOT_NOTIFICATIONS_ENABLED: checked });
  await expect(state).toHaveText("Unsaved");

  await interval.fill(nextValue);
  await expect(state).toHaveText("Unsaved");
  expect(patches).toHaveLength(1);
  await interval.press("Enter");
  await expect(state).toHaveText("Save failed");
  await expect(feedback).toContainText("Settings temporarily unavailable");
  await expect(interval).toHaveValue(nextValue);
  await page.getByRole("button", { name: "Retry save" }).click();
  await expect(state).toHaveText("Saved");
  const patch = { RETRY_MINUTES: Number(nextValue) };
  expect(patches.slice(1)).toEqual([patch, patch]);

  await page.reload();
  await expect(interval).toHaveValue(nextValue);
  await page.getByRole("button", { name: "Reset all to defaults" }).click();
  await expect(state).toHaveText("Saved");
  await expect(interval).toHaveValue(String(fixtureConfig.schedule.retryMinutes));
  expect(patches[3].RETRY_MINUTES).toBeNull();
});

test("Bot settings recover from load errors and update a binding on a narrow screen", async ({ page }) => {
  const path = "/api/bot/notifications";
  const code = "sampleBindingCode12345";
  const command = `/rngdle bind ${code}`;
  const qq = { id: "a".repeat(64), platform: "qq", botId: `qq-${"b".repeat(125)}`, target: "abc123", boundAt: Date.now() };
  const telegram = { id: "c".repeat(64), platform: "telegram", botId: "test-tg", target: "123456", boundAt: Date.now() };
  let bindings = [];
  let codeExpiresAt = null;
  let failFirstLoad = true;
  let codeLifetime = 60_000;
  const settings = () => ({ enabled: true, bindings, codeExpiresAt: codeExpiresAt > Date.now() ? codeExpiresAt : null });

  await loginBrowser(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText() { throw new Error("Clipboard blocked"); },
    } });
  });
  await page.route((url) => url.pathname === path || url.pathname.startsWith(`${path}/`), async (route) => {
    const method = route.request().method();
    if (method === "POST") {
      codeExpiresAt = Date.now() + codeLifetime;
      return route.fulfill({ status: 201, json: { code, expiresAt: codeExpiresAt, bindings } });
    }
    if (method === "DELETE") {
      expect(new URL(route.request().url()).pathname).toBe(`${path}/${qq.id}`);
      bindings = bindings.filter(({ id }) => id !== qq.id);
      return route.fulfill({ json: { ok: true, ...settings() } });
    }
    if (failFirstLoad) {
      failFirstLoad = false;
      return route.fulfill({ status: 503, json: { message: "Bindings temporarily unavailable" } });
    }
    return route.fulfill({ json: settings() });
  });

  await page.goto("/settings");
  const panel = page.getByRole("region", { name: "Bot chat bindings" });
  const feedback = panel.getByRole("status");
  const generate = panel.getByRole("button", { name: "Generate binding code" });
  await expect(feedback).toHaveText("Bindings temporarily unavailable");
  await expect(generate).toBeDisabled();
  await panel.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(panel.getByText("No private chats bound yet.")).toBeVisible();

  await generate.click();
  await expect(panel.getByText(command, { exact: true })).toBeVisible();
  await expect(panel.locator("#bot-expiry")).toHaveAttribute("datetime", new Date(codeExpiresAt).toISOString());
  await panel.getByRole("button", { name: "Copy command" }).click();
  await expect(feedback).toContainText("Copy the selected command");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(command);

  bindings = [{ ...qq, delivery: { date: "2026-12-30", status: "sent" } }];
  codeExpiresAt = null;
  const chat = panel.getByRole("listitem");
  await expect(chat).toContainText("…abc123", { timeout: 8_000 });
  await expect(chat).toContainText("Sent");
  await expect(chat).toContainText("2026-12-30 UTC");
  await expect(feedback).toContainText("Private chat bound");
  await expect(panel.locator("#bot-command")).toBeEmpty();
  expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

  bindings = [...bindings, telegram];
  await chat.getByRole("button", { name: /^Unbind QQ/ }).click();
  await expect(feedback).toHaveText("Private chat unbound.");
  await expect(chat).toContainText("Telegram");

  bindings = [...bindings, qq];
  await generate.click();
  await expect(panel.getByRole("listitem")).toHaveCount(2);
  bindings = bindings.map((binding) => ({ ...binding, boundAt: binding.boundAt + 1 }));
  codeExpiresAt += 1_000;
  await panel.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(feedback).toHaveText("Binding code is no longer active.");
  await expect(panel.locator("#bot-command")).toBeEmpty();

  codeLifetime = 2_000;
  await generate.click();
  await expect(panel.getByText(command, { exact: true })).toBeVisible();
  bindings = bindings.map((binding) => binding.id === qq.id ? { ...binding, boundAt: binding.boundAt + 1 } : binding);
  codeExpiresAt = null;
  await expect(feedback).toContainText("Private chat bound");
  await expect(panel.locator("#bot-command")).toBeEmpty();

  await generate.click();
  await expect(panel.getByText(command, { exact: true })).toBeVisible();
  await expect(feedback).toContainText("Binding code expired");
  await expect(panel.locator("#bot-command")).toBeEmpty();
});

test("Overview shows Bot delivery status next to Email and sends a manual Bot report after confirmation", async ({ page }) => {
  await loginBrowser(page);
  let manualDate = "unset";
  let botDelivery = {
    state: "unknown",
    sentCount: 0,
    totalCount: 2,
    nextRetryAt: null,
    platforms: {
      qq: { state: "unknown", count: 1, sentCount: 0, nextRetryAt: null },
      telegram: { state: "sent", count: 1, sentCount: 1, nextRetryAt: null },
    },
  };

  await page.route("**/api/overview", async (route) => {
    const real = await route.fetch();
    const json = await real.json();
    json.bot = { enabled: true, configured: true, boundCount: 2, byPlatform: { qq: 1, telegram: 1 } };
    if (json.result) json.result = { ...json.result, botDelivery };
    if (json.latest) json.latest = { ...json.latest, botDelivery };
    return route.fulfill({ response: real, json });
  });
  await page.route("**/api/bot/send", async (route) => {
    const payload = JSON.parse(route.request().postData() || "{}");
    manualDate = payload.date ?? "latest";
    botDelivery = {
      state: "sent", sentCount: 2, totalCount: 2, nextRetryAt: null,
      platforms: {
        qq: { state: "sent", count: 1, sentCount: 1, nextRetryAt: null },
        telegram: { state: "sent", count: 1, sentCount: 1, nextRetryAt: null },
      },
    };
    return route.fulfill({ json: { state: "sent", sent: 2, snapshot: { boundCount: 2 } } });
  });

  await page.goto("/");
  const botStat = page.locator("#bot-stat-box");
  await expect(botStat).toBeVisible();
  await expect(botStat).toContainText("Check");
  const botSection = page.locator("#bot-overview-section");
  await expect(botSection).toBeVisible();
  await expect(page.locator("#pipe-bot-note")).toContainText("Unconfirmed");
  await expect(page.locator("#bot-platform-qq")).toContainText("QQ");
  await expect(page.locator("#bot-platform-telegram")).toContainText("Sent (1/1)");

  await page.locator("#bot-send").click();
  await expect(page.locator("#bot-confirm")).toBeVisible();
  await page.locator("#bot-confirm-send").click();
  await expect(page.locator("#bot-message")).toContainText("Bot reports sent (2 sent)");
  await expect(page.locator("#bot-stat-box")).toContainText("Sent");
  await expect(page.locator("#bot-platform-qq")).toContainText("Sent (1/1)");
  const shownDate = await page.locator("#result-date").textContent();
  expect(manualDate).toBe(shownDate);
  await page.screenshot({ path: "test-results/control-bot-overview-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator("#bot-stat-box")).toBeVisible();
  await page.screenshot({ path: "test-results/control-bot-overview-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
});

test("Workers rejects missing JWT/CSRF/Origin and retired password routes, enforcing Access separation", async ({ request }) => {
  const headers = await browserWriteHeaders();

  // Missing JWT is rejected at worker entry with 401 (Access edge also blocks in production).
  expect((await request.get("/api/overview")).status()).toBe(401);
  expect((await request.get("/api/status")).status()).toBe(401);
  expect((await request.post("/__admin/import", { data: {} })).status()).toBe(401);

  const token = await browserJwt();
  const csrf = await deriveCsrfToken(token, BROWSER_AUD, "e2e-user-1");

  // Valid JWT but missing CSRF or Origin on mutations -> 403.
  expect((await request.post("/api/email/send", {
    headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" }, data: { type: "result" },
  })).status()).toBe(403);
  const noCsrf = await request.post("/api/email/send", {
    headers: { "cf-access-jwt-assertion": token, Origin: ORIGIN, "content-type": "application/json" }, data: { type: "result" },
  });
  expect(noCsrf.status()).toBe(403);
  expect(noCsrf.headers()["x-content-type-options"]).toBe("nosniff");
  expect((await request.patch("/api/settings", { data: { POEM_ENABLED: false } })).status()).toBe(401);
  expect((await request.patch("/api/settings", { headers: { "cf-access-jwt-assertion": token }, data: { POEM_ENABLED: false } })).status()).toBe(403);

  // Wrong Origin -> 403.
  expect((await request.post("/api/email/send", {
    headers: { ...headers, Origin: "https://evil.example" }, data: { type: "result" },
  })).status()).toBe(403);

  // Expired JWT -> 401; wrong AUD (admin AUD on browser endpoint) -> 403.
  const expired = await mintToken({ expiresInSeconds: -120 });
  expect((await request.get("/api/overview", { headers: { "cf-access-jwt-assertion": expired } })).status()).toBe(401);
  const wrongAud = await mintToken({ aud: ADMIN_AUD, sub: "user", commonName: undefined });
  expect((await request.get("/api/overview", { headers: { "cf-access-jwt-assertion": wrongAud } })).status()).toBe(403);

  // Admin endpoints require admin AUD + service token identity (browser user token is rejected).
  expect((await request.get("/__admin/status", {
    headers: { cookie: `CF_Authorization=${token}` },
  })).status()).toBe(401);

  // Retired password auth endpoints are gone (with fully authorized browser headers).
  for (const [method, path] of [["POST", "/api/auth/login"], ["POST", "/api/auth/logout"], ["GET", "/api/auth/session"], ["POST", "/api/auth/setup"]]) {
    const res = await request.fetch(path, { method, headers: { ...headers, "content-type": "application/json" }, data: method === "GET" ? undefined : {} });
    expect(res.status(), `${method} ${path}`).toBe(404);
  }
  expect((await request.put("/api/settings", { headers, data: {} })).status()).toBe(404);

  const overview = await request.get("/api/overview", { headers });
  expect(overview.status()).toBe(200);
  const overviewText = await overview.text();
  expect(overviewText).not.toContain("control-test-password");
  expect(overview.headers()["x-content-type-options"]).toBe("nosniff");
  expect((await overview.json()).schedule).toMatchObject({ time: "01:00", timezone: "UTC" });
  expect(csrf.length).toBeGreaterThan(20);

  const dup = await request.post("/__admin/import", { headers: await adminHeaders(), data: await bundle() });
  expect(dup.status()).toBe(409);

  const statusRes = await request.get("/api/status", { headers });
  expect(statusRes.status()).toBe(200);
  expect(statusRes.headers()["cache-control"]).toBe("no-store");
  expect(statusRes.headers()["x-content-type-options"]).toBe("nosniff");

  const oversized = await request.post("/api/auth-link", {
    headers: { ...headers, "content-type": "application/json" },
    data: { link: "x".repeat(40000) },
  });
  expect(oversized.status()).toBe(413);
  expect(oversized.headers()["x-content-type-options"]).toBe("nosniff");
});

test("Stale CSRF after Access renewal in another tab preserves Settings edits and shows non-destructive recovery", async ({ page }) => {
  const firstToken = await loginBrowser(page);
  await page.goto("/settings");
  await expect(page.locator("#view-settings")).toHaveAttribute("data-settings-loaded", "true");

  const checkbox = page.locator('input[name="POEM_ENABLED"]');
  const initialChecked = await checkbox.isChecked();

  // Simulate another tab renewing Access: cookie now holds a different valid JWT,
  // while the open page still holds CSRF derived from firstToken.
  const renewedToken = await browserJwt();
  expect(renewedToken).not.toBe(firstToken);
  await page.context().addCookies([{ name: "CF_Authorization", value: renewedToken, url: ORIGIN }]);

  await checkbox.setChecked(!initialChecked);
  await expect(page.locator("#settings-feedback")).toHaveClass(/error/);
  await expect(page.locator("#settings-feedback")).toContainText("security token is stale");
  // Unsaved edit is preserved on screen and we were not redirected to Access login.
  await expect(page).toHaveURL(/\/settings$/);
  await expect(checkbox).toBeChecked({ checked: !initialChecked });

  // Reload refreshes SSR CSRF for the renewed cookie; retry then succeeds.
  await page.reload();
  await expect(page.locator("#view-settings")).toHaveAttribute("data-settings-loaded", "true");
  await expect(checkbox).toBeChecked({ checked: initialChecked });
  await checkbox.setChecked(!initialChecked);
  await expect(page.locator("#settings-state-tag")).toHaveText("Saved");

  // Restore original state.
  await checkbox.setChecked(initialChecked);
  await expect(page.locator("#settings-state-tag")).toHaveText("Saved");
});

test("Achievement card transitions from empty SSR to refreshed snapshot and reloads inline preview", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await loginBrowser(page);
  await page.goto("/");
  await expect(page.locator("#roll-number")).toHaveText("123456");

  let hasSnapshot = false;
  const snapshot = {
    fetchedAt: "2026-10-18T00:04:00Z",
    displayName: "player",
    profileUrl: "https://www.rngdle.com/u/player#achievements",
    equippedTitle: "Wordsmith",
    totalAwards: 40,
    newlyUnlocked: [{ key: "poet:10:lifetime", name: "Poetry Collection", symbol: "❧", label: "10 poems", title: "Wordsmith" }],
    poetry: {
      total: 10, currentRun: 1, bestRun: 5,
      nextMilestone: { target: 30, label: "30 poems", remaining: 20 },
      nextStreakTitle: { title: "Ink-Stained", target: 7, remaining: 6 },
    },
  };

  // Model an initially empty SSR overview, then browser-side overview/refresh calls.
  await mockInitialOverview(page, (data) => {
    data.achievements = null;
    for (const day of data.history ?? []) day.achievements = null;
    return data;
  });
  await page.route("**/api/overview", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.achievements = hasSnapshot ? snapshot : null;
    for (const day of json.history ?? []) day.achievements = hasSnapshot ? snapshot : null;
    await route.fulfill({ response, json });
  });
  let refreshCsrfHeader = null;
  await page.route("**/api/achievements/refresh", async (route) => {
    refreshCsrfHeader = route.request().headers()["x-csrf-token"] ?? null;
    const cookies = route.request().headers()["cookie"] ?? "";
    expect(cookies).toContain("CF_Authorization=");
    hasSnapshot = true;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ date: "2026-10-18", achievements: snapshot }) });
  });
  await page.route("**/preview/email?*", async (route) => {
    const body = hasSnapshot
      ? "<html><body id='mail-body'>EMAIL WITH WORDSMITH TROUBADOUR</body></html>"
      : "<html><body id='mail-body'>EMAIL WITHOUT ACHIEVEMENTS</body></html>";
    await route.fulfill({ status: 200, contentType: "text/html", body });
  });

  await page.goto("/");
  await expect(page.locator("#roll-number")).toHaveText("123456");
  // Section and Refresh button are visible even with no snapshot yet.
  await expect(page.locator("#achievements-section")).toBeVisible();
  await expect(page.locator("#achievements-refresh")).toBeVisible();
  await expect(page.locator("#achievements-body")).toBeHidden();
  await expect(page.locator("#achievements-empty")).toBeVisible();

  // Open inline preview BEFORE snapshot exists, then click Refresh.
  await page.locator("#preview-toggle").click();
  await expect(page.locator("#preview-frame")).toBeVisible();
  await expect.poll(async () => (await page.locator("#preview-frame").contentFrame().locator("#mail-body").textContent()) ?? "").toContain("EMAIL WITHOUT");

  const expectedCsrf = await page.locator('meta[name="csrf-token"]').getAttribute("content");
  expect(expectedCsrf).toBeTruthy();
  await page.locator("#achievements-refresh").click();

  await expect(page.locator("#achievements-body")).toBeVisible();
  expect(refreshCsrfHeader).toBe(expectedCsrf);
  await expect(page.locator("#achievements-poetry")).toBeVisible();
  await expect(page.locator("#poetry-total")).toHaveText("10");
  await expect(page.locator("#poetry-next-milestone")).toBeVisible();
  await expect(page.locator("#poetry-next-milestone")).toHaveText("20 more poems for 30 poems");
  await expect(page.locator("#poetry-next-streak")).toHaveText("6 more in a row for title Ink-Stained");
  await expect(page.locator("#achievements-equipped")).toHaveText("Wordsmith");
  await expect(page.locator("#achievements-live-note")).toBeHidden();

  // Simulated cross-day refresh on the historical roll shows the live-totals note.
  snapshot.fetchedAt = "2026-12-28T04:00:00Z";
  await page.locator("#achievements-refresh").click();
  await expect(page.locator("#achievements-live-note")).toBeVisible();
  await expect(page.locator("#achievements-live-note")).toContainText("as of 2026-12-28 UTC");

  // Close and reopen preview -> new snapshot version causes iframe reload with updated content.
  await page.locator("#preview-toggle").click();
  await expect(page.locator("#preview-drawer")).toBeHidden();
  await page.locator("#preview-toggle").click();
  await expect.poll(async () => (await page.locator("#preview-frame").contentFrame().locator("#mail-body").textContent()) ?? "").toContain("EMAIL WITH WORDSMITH");
  expect(errors).toEqual([]);
});

test("Authentication page auto-refreshes status when login is renewed externally", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await loginBrowser(page);
  await page.goto("/");
  await expect(page.locator("#roll-number")).toHaveText("123456");

  let renewed = false;
  let overviewCalls = 0;
  await mockInitialOverview(page, (data) => {
    data.status = { state: "waiting", label: "Waiting for RNGdle login" };
    return data;
  });
  await page.route("**/api/overview", async (route) => {
    overviewCalls++;
    const response = await route.fetch();
    const json = await response.json();
    json.status = renewed
      ? { state: "authenticated", label: "Authenticated" }
      : { state: "waiting", label: "Waiting for RNGdle login" };
    await route.fulfill({ response, json });
  });
  await page.route("**/api/status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(renewed
        ? { state: "authenticated", label: "Authenticated" }
        : { state: "waiting", label: "Waiting for RNGdle login" }),
    });
  });

  await page.getByRole("link", { name: "Authentication", exact: true }).click();
  await expect(page).toHaveURL(/\/auth$/);
  await expect(page.locator("#auth-status-tag")).toHaveText("Waiting for RNGdle login");
  await expect(page.locator("#auth-status-hint")).toContainText("Session expired");
  const callsBeforeWaitingWindow = overviewCalls;

  // Simulate Email Routing consuming a magic link in the background.
  renewed = true;
  await expect(page.locator("#auth-status-tag")).toHaveText("Authenticated", { timeout: 12_000 });
  await expect(page.locator("#auth-status-tag")).toHaveClass(/success/);
  await expect(page.locator("#header-status")).toHaveText("Authenticated");
  await expect(page.locator("#auth-status-hint")).toContainText("verify a fresh magic link anytime");
  // It refreshed overview once upon detecting the state change and stopped polling thereafter.
  const callsAfterRecovery = overviewCalls;
  expect(callsAfterRecovery).toBeGreaterThan(callsBeforeWaitingWindow);
  await page.waitForTimeout(5500);
  expect(overviewCalls).toBe(callsAfterRecovery);
  expect(errors).toEqual([]);
});
