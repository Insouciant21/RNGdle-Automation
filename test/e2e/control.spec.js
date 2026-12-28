import { test, expect } from "@playwright/test";
import { bundle } from "../helpers/cloud-fixture.js";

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
  const response = await request.post("/__admin/import", { headers: { Authorization: "Bearer e2e-admin-token" }, data });
  expect(response.status()).toBe(200);
});

test("Astro serves SSR data on routed views with transitions and editable DO settings", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator("#login-form")).toBeVisible();
  await expect(page.locator("#setup-note")).toBeHidden();
  const loginResponse = await page.context().request.get("/login");
  expect(loginResponse.status()).toBe(200);
  expect(loginResponse.headers()["cache-control"]).toBe("private, no-store");
  expect(loginResponse.headers()["cdn-cache-control"]).toBe("no-store");
  expect(loginResponse.headers()["x-content-type-options"]).toBe("nosniff");
  await page.locator("#password").fill("control-test-password");
  await page.locator("#password-toggle").click();
  await expect(page.locator("#password")).toHaveAttribute("type", "text");
  await page.locator("#password-toggle").click();
  await expect(page.locator("#password")).toHaveAttribute("type", "password");
  await page.screenshot({ path: "test-results/control-login.png" });
  let sessionApiCalls = 0;
  let overviewApiCalls = 0;
  const trackApis = (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname === "/api/auth/session") sessionApiCalls++;
    if (pathname === "/api/overview") overviewApiCalls++;
  };
  page.on("request", trackApis);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("#roll-number")).toHaveText("123456");
  await expect(page).toHaveTitle("Overview · RNGdle Control");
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
  await page.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(page.locator("#settings-feedback")).toContainText("Settings saved");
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
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(errors).toEqual([]);
});

test("Workers rejects missing CSRF and removed endpoints, keeping deployment secrets private", async ({ request }) => {
  const login = await request.post("/api/auth/login", { data: { password: "control-test-password" } });
  expect(login.status()).toBe(200);
  const { csrfToken } = await login.json();
  const noCsrf = await request.post("/api/email/send", { data: { type: "result" } });
  expect(noCsrf.status()).toBe(403);
  for (const removed of ["/api/settings", "/api/auth/password"]) {
    const write = await request.put(removed, { headers: { "X-CSRF-Token": csrfToken }, data: {} });
    expect(write.status()).toBe(404);
  }
  expect((await request.patch("/api/settings", { data: { POEM_ENABLED: false } })).status()).toBe(403);
  const overview = await request.get("/api/overview");
  const overviewText = await overview.text();
  expect(overviewText).not.toContain("llm-private");
  expect(overviewText).not.toContain("control-test-password");
  const setup = await request.post("/api/auth/setup", { headers: { "X-CSRF-Token": csrfToken }, data: {} });
  expect(setup.status()).toBe(404);
  const setupPage = await request.get("/setup");
  expect(setupPage.status()).toBe(404);
  expect((await overview.json()).schedule).toMatchObject({ time: "01:00", timezone: "UTC" });
  const duplicate = await request.post("/__admin/import", { headers: { Authorization: "Bearer e2e-admin-token" }, data: await bundle() });
  expect(duplicate.status()).toBe(409);
  expect(overview.headers()["x-content-type-options"]).toBe("nosniff");
  expect(noCsrf.headers()["x-content-type-options"]).toBe("nosniff");
  const statusRes = await request.get("/api/status");
  expect(statusRes.status()).toBe(200);
  expect(statusRes.headers()["cache-control"]).toBe("no-store");
  expect(statusRes.headers()["x-content-type-options"]).toBe("nosniff");
  const oversized = await request.post("/api/auth/login", { data: { password: "x".repeat(40000) } });
  expect(oversized.status()).toBe(413);
  expect(oversized.headers()["x-content-type-options"]).toBe("nosniff");
  expect(oversized.headers()["cache-control"]).toBe("no-store");
});

test("Achievement card transitions from empty SSR to refreshed snapshot and reloads inline preview", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/login");
  await page.locator("#password").fill("control-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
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
    expect(cookies).toContain("rngdle_control_session");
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
  await page.goto("/login");
  await page.locator("#password").fill("control-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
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
