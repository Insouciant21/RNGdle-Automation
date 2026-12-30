import assert from "node:assert/strict";
import test from "node:test";
import { AutomationService } from "../src/cloud/service.js";
import { INTERNAL_HEADERS } from "../src/access-auth.js";
import { configToEnv } from "../src/cloud/config.js";
import { AuthenticationRequiredError } from "../src/rngdle.js";
import { MemoryStorage, fixtureConfig, bundle } from "./helpers/cloud-fixture.js";
import { serviceAdminHeaders, serviceBrowserHeaders, TEST_CSRF } from "./helpers/access-fixture.js";

async function setup() {
  const storage = new MemoryStorage();
  const sent = [];
  const service = new AutomationService(storage, {
    ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com",
    EMAIL: { send: async () => assert.fail("test sender should be used") },
  }, {
    sendRoll: async (_config, date, result) => { sent.push({ type: "result", date, number: result.number }); },
    sendAuthentication: async () => { sent.push({ type: "authentication" }); },
  });
  const request = (path, options = {}) => service.fetch(new Request(`https://control.example.com${path}`, options));
  const data = await bundle();
  data.state.days["2026-10-18"] = {
    status: "success", emailSentAt: "2026-10-18T00:05:00Z",
    result: { number: 123456, earnedEp: 42, totalEp: 900, badges: [] },
  };
  assert.equal((await request("/__admin/import", {
    method: "POST", headers: serviceAdminHeaders(), body: JSON.stringify(data),
  })).status, 200);
  const authorized = (path, options = {}) => request(path, {
    ...options, headers: { ...serviceBrowserHeaders({ method: options.method ?? "GET", origin: "https://control.example.com", ...options.headers }), ...options.headers },
  });
  return { request, authorized, sent };
}

test("Worker control APIs expose results and previews without exposing credentials", async () => {
  const { request, authorized, sent } = await setup();
  assert.equal((await request("/api/overview")).status, 401);
  const overview = await (await authorized("/api/overview")).json();
  assert.equal(overview.result.number, 123456);
  assert.equal(overview.result.rarity, "trash");
  assert.equal(overview.latest.emailSent, true);
  assert.equal(overview.history.length, 1);
  assert.equal(overview.history[0].date, "2026-10-18");
  assert.equal(overview.likes.enabled, false);
  assert.deepEqual(overview.inboundAuth, { configured: false, maskedTo: null, allowedFrom: "player@example.com" });
  assert.equal(overview.achievements, null);
  assert.doesNotMatch(JSON.stringify(overview), /llm-private|private-admin-token|control-test-password/);
  assert.equal((await authorized("/api/overview")).headers.get("x-content-type-options"), "nosniff");
  assert.equal((await authorized("/api/overview")).headers.get("cache-control"), "no-store");
  const unauthorized = await request("/api/overview");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("x-content-type-options"), "nosniff");
  const preview = await authorized("/preview/email?type=result");
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.equal(preview.headers.get("cache-control"), "no-store");
  assert.match(preview.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await preview.text(), /123456/);
  assert.equal((await authorized("/preview/email?type=unknown")).status, 400);
  for (const type of ["result", "authentication"]) {
    assert.equal((await authorized("/api/email/send", { method: "POST", body: JSON.stringify({ type }) })).status, 200);
  }
  assert.deepEqual(sent, [{ type: "result", date: "2026-10-18", number: 123456 }, { type: "authentication" }]);
  assert.equal((await authorized("/api/email/send", {
    method: "POST", headers: { Origin: "https://evil.invalid" }, body: "{}",
  })).status, 403);
});

test("Control achievements refresh validates CSRF and input and updates day snapshot without sending mail", async () => {
  const { request, authorized, sent } = await setup();
  assert.equal((await request("/api/achievements/refresh", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await authorized("/api/achievements/refresh", {
    method: "POST", headers: { "X-CSRF-Token": "wrong", "Content-Type": "application/json" }, body: "{}",
  })).status, 403);
  for (const body of [{ date: "2026/12/28" }, { date: 123 }]) {
    assert.equal((await authorized("/api/achievements/refresh", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).status, 400);
  }
  assert.equal((await authorized("/api/achievements/refresh", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date: "2000-01-01" }),
  })).status, 404);

  const snapshot = {
    fetchedAt: "2026-12-28T01:05:00.000Z",
    displayName: "player",
    profileUrl: "https://www.rngdle.com/u/player#achievements",
    equippedTitle: "Troubadour",
    totalAwards: 39,
    newlyUnlocked: [{ key: "poet:100:lifetime", name: "Poetry Collection", symbol: "❧", label: "100 poems", title: "Troubadour" }],
    poetry: { total: 102, currentRun: 2, bestRun: 98 },
  };
  const storage = new MemoryStorage();
  const serviceSent = [];
  const service = new AutomationService(storage, {
    ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com",
    EMAIL: { send: async () => assert.fail("test sender should be used") },
  }, {
    fetchAchievements: async () => snapshot,
    sendRoll: async (_config, date, result, options) => { serviceSent.push({ date, number: result.number, achievements: options?.achievements ?? null }); },
  });
  const rawRequest = (path, options = {}) => service.fetch(new Request(`https://control.example.com${path}`, options));
  const data = await bundle();
  data.state.days["2026-10-18"] = {
    status: "success", emailSentAt: "2026-10-18T00:05:00Z",
    result: { number: 123456, earnedEp: 42, totalEp: 900, badges: [], poem: "saved" },
  };
  await rawRequest("/__admin/import", { method: "POST", headers: serviceAdminHeaders(), body: JSON.stringify(data) });
  const call = (path, options = {}) => rawRequest(path, {
    ...options, headers: { ...serviceBrowserHeaders({ method: options.method ?? "GET" }), "Content-Type": "application/json", ...options.headers },
  });
  const beforePreview = await (await call("/preview/email?type=result")).text();
  assert.doesNotMatch(beforePreview, /Achievements/);

  const refreshed = await call("/api/achievements/refresh", { method: "POST", body: "{}" });
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).date, "2026-10-18");
  assert.deepEqual(sent, []);
  assert.deepEqual(serviceSent, []);

  const overview = await (await call("/api/overview")).json();
  assert.equal(overview.achievements.equippedTitle, "Troubadour");
  assert.equal(overview.history[0].achievements.totalAwards, 39);
  const preview = await (await call("/preview/email?type=result")).text();
  assert.match(preview, /Achievements/);
  assert.match(preview, /Troubadour/);

  // Expired session on manual refresh must never write meta.authenticated = false.
  await service.storage.put("meta", { paused: false, authenticated: true });
  const failingService = new AutomationService(service.storage, {
    ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com",
  }, {
    fetchAchievements: async () => { throw new AuthenticationRequiredError(); },
  });
  const failedRefresh = await failingService.fetch(new Request("https://control.example.com/api/achievements/refresh", {
    method: "POST", headers: { ...serviceBrowserHeaders({ method: "POST" }), "Content-Type": "application/json" }, body: "{}",
  }));
  assert.equal(failedRefresh.status, 502);
  assert.equal((await service.storage.get("meta")).authenticated, true);
  assert.equal((await service.storage.get("state")).days["2026-10-18"].status, "success");

  // Manual result email includes the stored achievement snapshot.
  assert.equal((await call("/api/email/send", { method: "POST", body: JSON.stringify({ type: "result" }) })).status, 200);
  assert.equal(serviceSent.length, 1);
  assert.equal(serviceSent[0].achievements?.equippedTitle, "Troubadour");
});

test("Worker authentication links and email requests reject invalid input", async () => {
  const { authorized, sent } = await setup();
  for (const link of [
    "http://www.rngdle.com/verify", "https://rngdle.com.evil.invalid/verify",
    "https://user:password@www.rngdle.com/verify", "https://untrusted.invalid/verify",
  ]) assert.equal((await authorized("/api/auth-link", { method: "POST", body: JSON.stringify({ link }) })).status, 400);
  for (const body of [{ type: "unknown" }, { date: "invalid" }]) {
    assert.equal((await authorized("/api/email/send", { method: "POST", body: JSON.stringify(body) })).status, 400);
  }
  assert.equal((await authorized("/api/email/send", { method: "POST", body: JSON.stringify({ date: "2000-01-01" }) })).status, 404);
  assert.deepEqual(sent, []);
});

test("CSRF mismatch returns 403 with code invalid_csrf (so client can show non-destructive stale-session recovery)", async () => {
  const { request, authorized } = await setup();
  // Wrong x-csrf-token relative to session's internal expected CSRF header.
  const mismatch = await authorized("/api/settings", {
    method: "PATCH",
    headers: {
      ...serviceBrowserHeaders({ method: "PATCH", origin: "https://control.example.com" }),
      "x-csrf-token": "stale-csrf-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ POEM_ENABLED: false }),
  });
  assert.equal(mismatch.status, 403);
  const body = await mismatch.json();
  assert.equal(body.code, "invalid_csrf");

  // Missing internal CSRF header is also rejected with code invalid_csrf.
  const missingInternal = await request("/api/settings", {
    method: "PATCH",
    headers: {
      [INTERNAL_HEADERS.kind]: "browser",
      "x-csrf-token": "some-token",
      Origin: "https://control.example.com",
      "content-type": "application/json",
    },
    body: JSON.stringify({ POEM_ENABLED: false }),
  });
  assert.equal(missingInternal.status, 403);
  assert.equal((await missingInternal.json()).code, "invalid_csrf");
});
