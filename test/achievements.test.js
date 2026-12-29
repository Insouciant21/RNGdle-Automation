import assert from "node:assert/strict";
import test from "node:test";
import {
  ACHIEVEMENTS,
  achievementTierTitle,
  describeAchievement,
  fetchAchievementsSummary,
  summarizeAchievements,
} from "../src/achievements.js";
import { AuthenticationRequiredError } from "../src/rngdle-http.js";
import { advanceWorkflow } from "../src/cloud/workflow.js";
import { createCloudStore } from "../src/cloud/store.js";
import { buildRollMessage } from "../src/mail.js";
import { MemoryStorage, fixtureConfig } from "./helpers/cloud-fixture.js";

const award = (overrides) => ({
  key: `${overrides.definitionId}:${overrides.tier}:${overrides.scope ?? "lifetime"}`,
  definitionId: overrides.definitionId,
  ruleVersion: overrides.ruleVersion ?? 1,
  tier: overrides.tier,
  scope: overrides.scope ?? "lifetime",
  origin: overrides.origin ?? "live",
  earnedAt: overrides.earnedAt ?? "2026-12-28T01:01:00.000Z",
  grantedAt: overrides.grantedAt ?? "2026-12-28T01:01:00.000Z",
});

const samplePayload = {
  collection: {
    awards: [
      award({ definitionId: "mythic", tier: 1, origin: "backfill", earnedAt: "2026-11-01T00:00:00Z", grantedAt: "2026-12-13T22:02:55Z" }),
      award({ definitionId: "poet", tier: 100, origin: "live", earnedAt: "2026-12-25T01:11:43Z", grantedAt: "2026-12-25T01:11:43Z" }),
      award({ definitionId: "poem-run", tier: 30, origin: "backfill", grantedAt: "2026-12-13T22:02:55Z" }),
      award({ definitionId: "hot-streak", tier: 2, origin: "live", earnedAt: "2026-12-28T01:01:00Z", grantedAt: "2026-12-28T01:02:00Z" }),
      // Backfill rerun today with a past earnedAt must NOT appear as new today.
      award({ definitionId: "deja-vu", tier: 1, origin: "backfill", earnedAt: "2026-10-01T00:00:00Z", grantedAt: "2026-12-28T02:00:00Z" }),
    ],
    selection: { featured: [], title: "poet:100:lifetime" },
    stats: {
      "poet:lifetime": { value: 102, label: "Current total", headline: "102 poems" },
      "poem-run:lifetime": { value: 98, current: 2, label: "Personal best", headline: "98 rolls in a row", caption: "Current streak · 2 rolls" },
    },
  },
  isOwner: true,
};

test("achievement descriptions and titles match RNGdle formatting and legacy tiers", () => {
  assert.ok(ACHIEVEMENTS.length >= 38);
  assert.deepEqual(describeAchievement({ definitionId: "poet", tier: 100, scope: "lifetime" }), {
    name: "Poetry Collection", symbol: "❧", label: "100 poems", title: "Troubadour",
  });
  assert.equal(achievementTierTitle("yearbook", 1, "2025"), "Class of 2025");
  assert.equal(achievementTierTitle("season-rank", 1, "season-01"), "Common · S01");
  assert.equal(achievementTierTitle("roller", 10, "lifetime"), "Getting Started");

  const legacy = describeAchievement({ definitionId: "badge-specialist", tier: 2, scope: "common", ruleVersion: 3 });
  assert.equal(legacy.name, "Common Badge Specialist");
  assert.equal(legacy.label, "common");
  assert.equal(legacy.title, null);
  const specialist = describeAchievement({ definitionId: "badge-specialist", tier: 3, scope: "rare", ruleVersion: 4 });
  assert.equal(specialist.title, "Medium Rare");
  const unknown = describeAchievement({ definitionId: "brand-new-thing", tier: 1, scope: "lifetime" });
  assert.equal(unknown.name, "brand-new-thing");
  assert.equal(unknown.symbol, "✦");
});

test("summarizeAchievements reports non-backfill unlocks, equipped title and poem progress", () => {
  const summary = summarizeAchievements(samplePayload, {
    date: "2026-12-28", displayName: "insouciant21", baseUrl: "https://www.rngdle.com",
  });
  assert.equal(summary.equippedTitle, "Troubadour");
  assert.equal(summary.totalAwards, 5);
  assert.equal(summary.profileUrl, "https://www.rngdle.com/u/insouciant21#achievements");
  assert.deepEqual(summary.newlyUnlocked.map((item) => item.key), ["hot-streak:2:lifetime"]);
  assert.equal(summary.newlyUnlocked[0].title, "Heating Up");
  assert.deepEqual(summary.poetry.unlockedTitles, ["Troubadour", "Quill Keeper"]);
  assert.equal(summary.poetry.total, 102);
  assert.equal(summary.poetry.currentRun, 2);
  assert.equal(summary.poetry.bestRun, 98);
  assert.equal(summary.poetry.nextMilestone.target, 1000);
  assert.equal(summary.poetry.nextMilestone.remaining, 898);
  // Next streak tier is 100 and must be reached from currentRun (2), not bestRun (98).
  assert.equal(summary.poetry.nextStreakMilestone.target, 100);
  assert.equal(summary.poetry.nextStreakMilestone.remaining, 98);
  assert.equal(summary.poetry.nextStreakTitle.title, "The Unbroken Line");
  assert.equal(summary.poetry.nextStreakTitle.remaining, 98);
  assert.equal(summary.poetry.nextCollectionTitle.title, "The Bard");
});

test("summarizeAchievements tolerates partial stats and unknown selection keys", () => {
  const summary = summarizeAchievements({
    collection: { awards: [], selection: { title: "poet:10:lifetime" }, stats: {} },
  }, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com/" });
  assert.equal(summary.equippedTitle, "Wordsmith");
  assert.equal(summary.totalAwards, 0);
  assert.deepEqual(summary.newlyUnlocked, []);
  assert.equal(summary.poetry.nextMilestone.target, 1);
});

test("fetchAchievementsSummary reads session then public achievements without side effects", async () => {
  const storage = new MemoryStorage();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method ?? "GET" });
    if (String(url).endsWith("/api/auth/get-session")) {
      return new Response(JSON.stringify({ user: { id: "u1", displayName: "my user" } }), { status: 200 });
    }
    assert.equal(String(url), `https://www.rngdle.com/api/users/${encodeURIComponent("my user")}/achievements`);
    return new Response(JSON.stringify(samplePayload), { status: 200 });
  };
  try {
    const config = { ...fixtureConfig, storage: { adapter: storage } };
    const summary = await fetchAchievementsSummary(config, { date: "2026-12-28", timeoutMs: 5000 });
    assert.equal(summary.displayName, "my user");
    assert.ok(Number.isFinite(Date.parse(summary.fetchedAt)));
    assert.deepEqual(requests.map((item) => item.method), ["GET", "GET"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchAchievementsSummary rejects unauthenticated sessions", async () => {
  const storage = new MemoryStorage();
  await storage.put("cookies", { version: 1, cookies: {} });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("null", { status: 200 });
  try {
    await assert.rejects(
      fetchAchievementsSummary({ ...fixtureConfig, storage: { adapter: storage } }, { date: "2026-12-28" }),
      AuthenticationRequiredError,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("workflow attaches achievements before email and never blocks email when achievements fail", async () => {
  const storage = new MemoryStorage();
  const store = createCloudStore(storage);
  const config = { ...fixtureConfig, poem: { ...fixtureConfig.poem, enabled: false }, storage: { adapter: store } };
  const summary = summarizeAchievements(samplePayload, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" });
  const sent = [];
  let fetches = 0;

  const state = { version: 1, days: {} };
  await store.put("state", state);
  const okDeps = {
    getRoll: async () => ({ number: 123, earnedEp: 10, totalEp: 20, badges: [], poem: "seed" }),
    fetchAchievements: async () => { fetches++; return summary; },
    sendRoll: async (_cfg, date, result, options) => { sent.push({ date, number: result.number, achievements: options?.achievements }); return { messageId: "m1" }; },
  };
  await advanceWorkflow(config, state, "2026-12-28", okDeps);
  await advanceWorkflow(config, await store.get("state"), "2026-12-28", okDeps);
  assert.equal(fetches, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].achievements.equippedTitle, "Troubadour");
  assert.equal((await store.get("state")).days["2026-12-28"].achievements.equippedTitle, "Troubadour");

  // Failure path: email still goes out and snapshot fetch is not retried on later runs.
  const failingState = { version: 1, days: {} };
  await store.put("state", failingState);
  let failures = 0;
  const failDeps = {
    getRoll: async () => ({ number: 456, earnedEp: 10, totalEp: 30, badges: [], poem: "seed" }),
    fetchAchievements: async () => { failures++; throw new Error("endpoint timeout"); },
    sendRoll: async (_cfg, _date, _result, options) => {
      assert.equal(options?.achievements, null);
      return { messageId: "m2" };
    },
  };
  await advanceWorkflow(config, failingState, "2026-12-29", failDeps);
  await advanceWorkflow(config, failingState, "2026-12-29", failDeps);
  assert.equal(failures, 1);
  assert.equal((await store.getDay("2026-12-29")).status, "success");
});

test("workflow retry during email does not re-fetch achievements", async () => {
  const storage = new MemoryStorage();
  const store = createCloudStore(storage);
  const config = { ...fixtureConfig, storage: { adapter: store } };
  let fetches = 0;
  let attempts = 0;
  const state = { version: 1, days: { "2026-12-28": { result: { number: 1, earnedEp: 1, totalEp: 1, badges: [], poem: "saved" }, status: "email_pending" } } };
  await store.put("state", state);
  const deps = {
    fetchAchievements: async () => { fetches++; return summarizeAchievements(samplePayload, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" }); },
    sendRoll: async (_cfg, _date, _result, { achievements }) => {
      attempts++;
      assert.equal(achievements.equippedTitle, "Troubadour");
      if (attempts === 1) throw new Error("mail offline");
      return { messageId: "ok" };
    },
  };
  await advanceWorkflow(config, state, "2026-12-28", deps);
  await advanceWorkflow(config, state, "2026-12-28", deps);
  assert.equal(attempts, 2);
  assert.equal(fetches, 1);
});

test("a snapshot taken before poem submission is refreshed after poem completes", async () => {
  const storage = new MemoryStorage();
  const store = createCloudStore(storage);
  const config = { ...fixtureConfig, storage: { adapter: store } };
  let fetches = 0;
  const snapshots = [
    summarizeAchievements(samplePayload, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" }),
    summarizeAchievements({
      collection: {
        awards: [...samplePayload.collection.awards, award({ definitionId: "poet", tier: 10 })],
        selection: { title: "poet:10:lifetime" },
        stats: { "poet:lifetime": { value: 10 }, "poem-run:lifetime": { value: 1, current: 1 } },
      },
    }, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" }),
  ];
  let sentSnapshot = null;
  const deps = {
    getRoll: async () => ({ number: 77, earnedEp: 50, totalEp: 60, badges: [], poem: null }),
    composePoem: async () => ({ text: "tenth poem" }),
    fetchAchievements: async () => { fetches++; return snapshots.shift(); },
    sendRoll: async (_cfg, _date, _result, { achievements }) => { sentSnapshot = achievements; return { messageId: "ok" }; },
  };
  const state = { version: 1, days: {} };
  await store.put("state", state);
  await advanceWorkflow(config, await store.get("state"), "2026-12-28", deps); // roll
  // Simulate a manual Refresh during poem_pending (pre-poem snapshot persisted on day).
  const manualSnapshot = await deps.fetchAchievements();
  await store.updateDay("2026-12-28", (day) => ({ ...day, achievements: manualSnapshot, achievementsCheckedAt: manualSnapshot.fetchedAt }));
  await advanceWorkflow(config, state, "2026-12-28", deps); // poem -> invalidates pre-poem snapshot
  assert.equal((await store.getDay("2026-12-28")).achievements, undefined);
  await advanceWorkflow(config, state, "2026-12-28", deps); // email re-fetches after poem
  assert.equal(fetches, 2);
  assert.equal(sentSnapshot.poetry.total, 10);
});

test("email labels live totals with fetch date when snapshot comes from another day", () => {
  const summary = summarizeAchievements(samplePayload, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" });
  summary.fetchedAt = "2026-12-28T04:00:00.000Z";
  const message = buildRollMessage(fixtureConfig, "2026-10-18", { number: 1, earnedEp: 1, totalEp: 1, badges: [] }, { achievements: summary });
  assert.match(message.text, /as of 2026-12-28 UTC/);
  assert.match(message.html, /as of 2026-12-28 UTC/);
});

test("buildRollMessage renders achievement blocks safely and omits them when absent", () => {
  const config = { ...fixtureConfig, mail: fixtureConfig.mail };
  const summary = summarizeAchievements(samplePayload, { date: "2026-12-28", displayName: "tester", baseUrl: "https://www.rngdle.com" });
  summary.equippedTitle = "Troubadour <script>alert(1)</script>";
  const message = buildRollMessage(config, "2026-12-28", { number: 1, earnedEp: 10, totalEp: 20, badges: [] }, { achievements: summary });
  assert.match(message.text, /Achievements:/);
  assert.match(message.text, /Unlocked today \(1\)|New today \(1\)/);
  assert.match(message.text, /Hot Streak/);
  assert.match(message.text, /102/);
  assert.doesNotMatch(message.html, /<script>alert\(1\)/);
  assert.match(message.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(message.html, /View achievement wall/);

  const plain = buildRollMessage(config, "2026-12-28", { number: 1, earnedEp: 10, totalEp: 20, badges: [] });
  assert.doesNotMatch(plain.text, /Achievements:/);
  assert.doesNotMatch(plain.html, /Achievements/);
});
