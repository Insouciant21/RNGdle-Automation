import { test, expect } from "@playwright/test";
import { bundle } from "../helpers/cloud-fixture.js";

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
  await page.locator("#password").fill("control-test-password");
  await page.locator("#password-toggle").click();
  await expect(page.locator("#password")).toHaveAttribute("type", "text");
  await page.locator("#password-toggle").click();
  await expect(page.locator("#password")).toHaveAttribute("type", "password");
  await page.screenshot({ path: "test-results/control-login.png" });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("#roll-number")).toHaveText("123456");
  await expect(page.locator("#poem-text")).toHaveText("mountains rise");
  await expect(page.locator("#achievements-section")).toBeVisible();
  await expect(page.locator("#achievements-equipped")).toHaveText("Teller of Tales");
  await expect(page.locator("#achievements-unlocked-list")).toContainText("Troubadour");
  await expect(page.locator("#poetry-total")).toHaveText("102");
  await expect(page.locator("#poetry-best-run")).toHaveText("98");
  await expect(page.locator("#poetry-next-streak")).toContainText("98 more in a row");
  await expect(page.locator("#schedule-meta")).toHaveText("01:00 UTC");
  await expect(page.locator("#history-reset")).toBeHidden();
  await expect(page.locator("#likes-meter")).toBeHidden();
  const html = await (await page.context().request.get("/")).text();
  expect(html).toContain("123456");
  expect(html).toContain("mountains rise");

  // Switch to an older run via Recent runs ledger and preview email inline
  await page.locator('.history-row[data-date="2026-10-17"]').click();
  await expect(page.locator("#roll-number")).toHaveText("654322");
  await expect(page.locator("#poem-text")).toHaveText("silver water");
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
  await page.locator("#preview-toggle").click();
  await expect(page.locator("#preview-drawer")).toBeHidden();

  await page.getByRole("link", { name: "Logs", exact: true }).click();
  await expect(page).toHaveURL(/\/logs$/);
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
  await expect(page.locator("#rngdle-account")).toHaveText("player@example.com");
  await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#inbound-auth-tag")).toHaveText("Optional · Off");
  await expect(page.locator("#inbound-auth-from")).toHaveText("player@example.com");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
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
  const oversized = await request.post("/api/auth/login", { data: { password: "x".repeat(40000) } });
  expect(oversized.status()).toBe(413);
});
