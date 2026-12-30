import { AuthenticationRequiredError, createRngdleSession, responseText } from "./rngdle-http.js";

// Trimmed catalog mirrored from RNGdle's public achievement definitions so
// names, tier labels, and titles render without executing remote code.
const SPECIALIST_TIERS = {
  common: [{ value: 4, label: "Level 4" }, { value: 6, label: "Level 6", title: "Common Knowledge" }, { value: 8, label: "Level 8" }, { value: 10, label: "Level 10", title: "Common Denominator" }],
  uncommon: [{ value: 3, label: "Level 3", title: "Uncommon Find" }, { value: 4, label: "Level 4" }, { value: 6, label: "Level 6", title: "Uncommon Knowledge" }, { value: 8, label: "Level 8", title: "Uncommon Sense" }],
  rare: [{ value: 2, label: "Level 2", title: "Rare Pair" }, { value: 3, label: "Level 3", title: "Medium Rare" }, { value: 5, label: "Level 5", title: "Rarest of Them All" }],
  epic: [{ value: 2, label: "Level 2", title: "Epic!!" }, { value: 3, label: "Level 3", title: "Epic Win" }],
  anomaly: [{ value: 1, label: "Level 1", title: "Anomaly Detected" }, { value: 2, label: "Level 2", title: "Statistical Anomaly" }],
  mythic: [{ value: 1, label: "Level 1", title: "Mythic Encounter" }, { value: 2, label: "Level 2", title: "Mythic Return" }],
};

const RARITY_SCOPES = Object.keys(SPECIALIST_TIERS);
const SMALL_NUMBER_LIMITS = [100000, 10000, 1000, 100, 10];
const SMALL_NUMBER_TITLES = ["Hamster", "Mouse", "Beetle", "Ant", "Water Bear"];
const LEGACY_SPECIALIST_TIERS = [2, 4, 6, 8, 10];
const titleCase = (value) => String(value ?? "").charAt(0).toUpperCase() + String(value ?? "").slice(1);

const tier = (value, label, title) => (title ? { value, label, title } : { value, label });

export const ACHIEVEMENTS = [
  { id: "roller", name: "Roller", symbol: "🎲", rule: "rolls", tiers: [tier(7, "7 rolls", "Getting Started"), tier(30, "30 rolls", "Familiar Face"), tier(100, "100 rolls", "Creature of Habit"), tier(365, "365 rolls", "A Year in Rolls"), tier(1000, "1,000 rolls", "Thousand-Day Legend")] },
  { id: "lifetime-ep", name: "Lifetime EP", symbol: "🧮", rule: "ep", tiers: [tier(100000, "100K EP"), tier(1000000, "1M EP", "EP Millionaire"), tier(10000000, "10M EP"), tier(100000000, "100M EP"), tier(1000000000, "1B EP", "EP Billionaire")] },
  { id: "collector", name: "Badge Collector", symbol: "🗃", rule: "badges", tiers: [tier(25, "25 badges"), tier(50, "50 badges", "Curator"), tier(100, "100 badges", "The Archivist"), tier(200, "200 badges", "Grand Archivist")] },
  { id: "badge-specialist", name: "Badge Specialist", symbol: "◆", rule: "badge-level", tiers: [] },
  { id: "set-collector", name: "Set Collector", symbol: "🧩", rule: "sets", tiers: [tier(1, "First set", "Set Collector"), tier(3, "3 sets"), tier(5, "5 sets", "Puzzle Fiend"), tier(10, "10 sets"), tier(16, "Every set", "Completionist")] },
  { id: "poet", name: "Poetry Collection", symbol: "❧", rule: "poems", tiers: [tier(1, "First poem", "Aspiring Poet"), tier(10, "10 poems", "Wordsmith"), tier(30, "30 poems"), tier(100, "100 poems", "Troubadour"), tier(1000, "1,000 poems", "The Bard")] },
  { id: "poem-run", name: "Poetry Streak", symbol: "📜", rule: "poem-run", tiers: [tier(3, "3 poems in a row"), tier(7, "7 poems in a row", "Ink-Stained"), tier(30, "30 poems in a row", "Quill Keeper"), tier(100, "100 poems in a row", "The Unbroken Line")] },
  { id: "regular", name: "Many Moons", symbol: "🌙", rule: "months", tiers: [tier(3, "3 different months"), tier(6, "6 different months"), tier(12, "12 different months", "The Regular")] },
  { id: "deja-vu", name: "Déjà Vu", symbol: "👯", rule: "repeat", tiers: [tier(1, "A familiar number", "Déjà Vu")] },
  { id: "remix", name: "Remix", symbol: "⇄", rule: "remix", tiers: [tier(1, "Same digits, new order", "Shapeshifter"), tier(2, "Exact mirror", "On Rewind")] },
  { id: "neighbors", name: "Next Door", symbol: "🏘", rule: "neighbors", tiers: [tier(1, "One apart", "Good Neighbor")] },
  { id: "common-ground", name: "Common Ground", symbol: "🥔", rule: "common-run", tiers: [tier(3, "3 Common rolls in a row", "Painfully Average"), tier(5, "5 Common rolls in a row", "Reliably Average"), tier(7, "7 Common rolls in a row", "Remarkably Average"), tier(10, "10 Common rolls in a row", "Perfectly Average")] },
  { id: "hot-streak", name: "Hot Streak", symbol: "🔥", rule: "hot-run", tiers: [tier(2, "2 Rare-or-better rolls in a row", "Heating Up"), tier(3, "3 Rare-or-better rolls in a row", "Firestarter"), tier(5, "5 Rare-or-better rolls in a row"), tier(7, "7 Rare-or-better rolls in a row", "On Fire"), tier(10, "10 Rare-or-better rolls in a row", "Supernova")] },
  { id: "whiplash", name: "Plot Twist", symbol: "↯", rule: "whiplash", tiers: [tier(1, "From one extreme to the other", "Wild Card")] },
  { id: "trash-debut", name: "Trash Enjoyer", symbol: "🦝", rule: "trash", tiers: [tier(1, "First Trash roll", "Trash Dabbler"), tier(3, "3 Trash rolls", "Trash Enjoyer"), tier(5, "5 Trash rolls", "Trash Enthusiast"), tier(10, "10 Trash rolls", "Trash Panda")] },
  { id: "mythic", name: "Mythmaker", symbol: "👑", rule: "mythic", tiers: [tier(1, "First Mythic roll", "Teller of Tales"), tier(3, "3 Mythic rolls"), tier(5, "5 Mythic rolls", "Lorekeeper"), tier(10, "10 Mythic rolls", "Living Legend")] },
  { id: "color-wheel", name: "Prismatic", symbol: "🎨", rule: "spectrum", tiers: [tier(1, "Every rarity", "Prismatic")] },
  { id: "small-numbers", name: "Small Numbers", symbol: "🐜", rule: "small", tiers: SMALL_NUMBER_LIMITS.map((limit, index) => tier(index + 1, `Under ${limit.toLocaleString("en-US")}`, SMALL_NUMBER_TITLES[index])) },
  { id: "ten-endings", name: "Ten Endings", symbol: "🔢", rule: "endings", tiers: [tier(1, "Every last digit", "Every Last Digit")] },
  { id: "on-this-day", name: "On This Day", symbol: "🗓", rule: "date", tiers: [tier(1, "Contains the date"), tier(2, "Exact date", "Calendar Oracle")] },
  { id: "yearbook", name: "Yearbook", symbol: "🕮", rule: "year", tiers: [tier(1, "A year to remember", "Class of")] },
  { id: "when-you-see-it", name: "When You See It", symbol: "◉", rule: "when-you-see-it", tiers: [tier(1, "Contains 727", "I See It"), tier(2, "Exactly 727", "WYSI")] },
  { id: "bottom-of-the-barrel", name: "Bottom of the Barrel", symbol: "⤓", rule: "minimum-ep", tiers: [tier(1, "1,759 EP", "Bare Minimum")] },
  { id: "double-trash", name: "Double Trash", symbol: "♲", rule: "double-trash", tiers: [tier(1, "Two Trash rolls in a row", "Back for Seconds")] },
  { id: "double-mythic", name: "Double Mythic", symbol: "✦", rule: "double-mythic", tiers: [tier(1, "Two Mythic rolls in a row", "Twice Upon a Time")] },
  { id: "step-by-step", name: "Step by Step", symbol: "↕", rule: "step-by-step", tiers: [tier(3, "3-roll straight", "In Step"), tier(4, "4-roll straight", "In Full Stride"), tier(5, "5-roll straight", "Five Steps Ahead"), tier(6, "6-roll straight", "Sixth Sense"), tier(7, "7-roll straight", "Seventh Wonder")] },
  { id: "spot-the-difference", name: "Spot the Difference", symbol: "≠", rule: "spot-the-difference", tiers: [tier(1, "One digit changed", "Close Enough")] },
  { id: "million-together", name: "Million Together", symbol: "∑", rule: "million-together", tiers: [tier(1, "Sum of 1,000,000", "Made a Million")] },
  { id: "same-old-ending", name: "Same Old Ending", symbol: "↻", rule: "same-old-ending", tiers: [tier(1, "Five matching endings", "Predictable")] },
  { id: "plus-one", name: "Plus One", symbol: "✉", rule: "invite", tiers: [tier(1, "A friend joined"), tier(3, "3 friends joined"), tier(5, "5 friends joined"), tier(10, "10 friends joined", "The Recruiter")] },
  { id: "duelist", name: "Duelist", symbol: "⚔", rule: "ranked-duels", tiers: [tier(1, "First rated duel", "Challenger"), tier(10, "10 duels", "Pit Fighter"), tier(100, "100 duels", "Gladiator"), tier(1000, "1,000 duels", "Crowd Favorite"), tier(10000, "10,000 duels", "Veteran")] },
  { id: "victor", name: "Victor", symbol: "🏆", rule: "ranked-wins", tiers: [tier(1, "First win", "On the Board"), tier(10, "10 wins", "Victory Lap"), tier(100, "100 wins", "Winner’s Circle"), tier(1000, "1,000 wins", "Laurel Crowned"), tier(5000, "5,000 wins", "Hall of Famer")] },
  { id: "on-a-tear", name: "Riding the Wave", symbol: "🌊", rule: "ranked-streak", tiers: [tier(3, "3 wins in a row", "Making Waves"), tier(5, "5 wins in a row", "Wave Rider"), tier(10, "10 wins in a row", "High Tide"), tier(20, "20 wins in a row", "Untouchable")] },
  { id: "clean-sweep", name: "Clean Sweep", symbol: "🧹", rule: "ranked-sweep", tiers: [tier(1, "First sweep", "Sweepstakes Winner"), tier(10, "10 sweeps"), tier(100, "100 sweeps", "Spotless")] },
  { id: "comeback", name: "Comeback", symbol: "🪃", rule: "ranked-comeback", tiers: [tier(1, "From a round down", "Plot Armor")] },
  { id: "giant-slayer", name: "Giant Slayer", symbol: "🐉", rule: "ranked-upset", tiers: [tier(1, "A tier above", "Underdog")] },
  { id: "sparring-partner", name: "Sparring Partner", symbol: "🤝", rule: "ranked-friend", tiers: [tier(1, "First friendly duel", "Touch Gloves"), tier(10, "10 friendly duels"), tier(100, "100 friendly duels", "Familiar Foe"), tier(1000, "1,000 friendly duels", "Old Rival")] },
  { id: "season-rank", name: "Rank", symbol: "❶", rule: "ranked-season", tiers: RARITY_SCOPES.map((scope, index) => tier(index + 1, titleCase(scope), titleCase(scope))) },
];

const DEFINITIONS = new Map(ACHIEVEMENTS.map((item) => [item.id, item]));

function baseDefinition(id, scope) {
  const found = DEFINITIONS.get(id);
  if (!found) return null;
  return found.rule === "badge-level" && scope && Object.hasOwn(SPECIALIST_TIERS, scope)
    ? { ...found, tiers: SPECIALIST_TIERS[scope] }
    : found;
}

function awardDefinition(definitionId, scope, tierValue) {
  const found = baseDefinition(definitionId, scope);
  if (found?.rule !== "badge-level" || !found.tiers.length || found.tiers.some((entry) => entry.value === tierValue)) {
    return found;
  }
  if (tierValue === 2 && (scope === "common" || scope === "uncommon")) {
    return { ...found, tiers: [tier(2, "Level 2"), ...found.tiers] };
  }
  if (LEGACY_SPECIALIST_TIERS.includes(tierValue)) {
    return { ...found, tiers: LEGACY_SPECIALIST_TIERS.map((value) => found.tiers.find((entry) => entry.value === value) ?? tier(value, `Level ${value}`)) };
  }
  return found;
}

function seasonLabel(scope) {
  const match = /^season-(\d+)$/.exec(scope ?? "");
  return match ? match[1].replace(/^0+(?=\d)/, "") : "✪";
}

export function achievementTierTitle(definitionId, tierValue, scope) {
  const found = baseDefinition(definitionId, scope);
  const lookup = definitionId === "roller" && tierValue === 10 ? 7 : tierValue;
  const matched = found?.tiers.find((entry) => entry.value === lookup)?.title;
  if (!matched) return null;
  if (found.rule === "ranked-season") return `${matched} · S${String(scope).replace(/^season-/, "")}`;
  if (found.rule === "year") return `${matched} ${scope}`;
  return matched;
}

export function describeAchievement(award) {
  const found = awardDefinition(award.definitionId, award.scope, award.tier);
  const matched = found?.tiers.find((entry) => entry.value === award.tier);
  const name = found?.rule === "badge-level"
    ? `${titleCase(award.scope)} ${found.name}`
    : found?.rule === "ranked-season"
      ? [`Season ${seasonLabel(award.scope)}`, matched?.label, found.name].filter(Boolean).join(" ")
      : found?.name ?? String(award.definitionId ?? "Achievement");
  return {
    name,
    symbol: found?.symbol ?? "✦",
    label: award.scope === "lifetime" ? matched?.label ?? "Earned" : String(award.scope ?? "lifetime"),
    title: achievementTierTitle(award.definitionId, award.tier, award.scope),
  };
}

function unlockedAwardTitles(awards, definitionId) {
  const titles = [];
  for (const award of awards) {
    if (award?.definitionId !== definitionId || award.scope !== "lifetime") continue;
    const text = describeAchievement(award).title;
    if (text && !titles.includes(text)) titles.push(text);
  }
  return titles;
}

function dayOf(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

function finiteOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function summarizeAchievements(payload, { date, displayName, baseUrl }) {
  const collection = payload?.collection;
  const rawAwards = Array.isArray(collection?.awards) ? collection.awards : [];
  const awards = rawAwards.filter((item) => item && typeof item.definitionId === "string" && Number.isFinite(Number(item.tier)));
  const stats = collection?.stats && typeof collection.stats === "object" ? collection.stats : {};
  const safeBase = String(baseUrl ?? "https://www.rngdle.com").replace(/\/+$/, "");
  const encodedName = encodeURIComponent(displayName ?? "");
  const profileUrl = displayName ? `${safeBase}/u/${encodedName}` : safeBase;

  const selectedKey = typeof collection?.selection?.title === "string" ? collection.selection.title : null;
  const selectedAward = selectedKey ? awards.find((item) => item.key === selectedKey) : null;
  let equippedTitle = selectedAward ? describeAchievement(selectedAward).title : null;
  if (!equippedTitle && selectedKey) {
    const [defId, tierPart, scope] = selectedKey.split(":");
    equippedTitle = achievementTierTitle(defId, Number(tierPart), scope) ?? null;
  }

  const newlyUnlocked = awards
    .filter((award) => award.origin !== "backfill" && (dayOf(award.grantedAt) === date || dayOf(award.earnedAt) === date))
    .sort((a, b) => (Date.parse(a.earnedAt ?? a.grantedAt) || 0) - (Date.parse(b.earnedAt ?? b.grantedAt) || 0))
    .map((award) => {
      const info = describeAchievement(award);
      return { key: String(award.key ?? `${award.definitionId}:${award.tier}:${award.scope}`), ...info };
    });

  const totalPoems = finiteOr(stats["poet:lifetime"]?.value, 0);
  const runStats = stats["poem-run:lifetime"] ?? {};
  const currentRun = finiteOr(runStats.current, 0);
  const bestRun = finiteOr(runStats.value, currentRun);
  const poetDef = baseDefinition("poet", "lifetime");
  const runDef = baseDefinition("poem-run", "lifetime");
  // Tier unlocks follow cumulative poems and longest streak from stats; the
  // remaining streak needed to reach a run of `target` from scratch today is
  // target - currentRun (which also surpasses bestRun along the way).
  const isPoemUnlocked = (value) => totalPoems >= value;
  const isRunUnlocked = (value) => bestRun >= value;

  const nextPoem = poetDef.tiers.find((entry) => !isPoemUnlocked(entry.value)) ?? null;
  const nextRun = runDef.tiers.find((entry) => !isRunUnlocked(entry.value)) ?? null;
  const nextCollectionTitle = poetDef.tiers.find((entry) => entry.title && !isPoemUnlocked(entry.value)) ?? null;
  const nextStreakTitle = runDef.tiers.find((entry) => entry.title && !isRunUnlocked(entry.value)) ?? null;

  const milestone = (entry, progress, nextEntry) => {
    const target = nextEntry?.value ?? entry?.value ?? null;
    if (target === null) return null;
    return { target, label: (nextEntry ?? entry).label, remaining: Math.max(0, target - progress) };
  };

  return {
    displayName: displayName ?? null,
    profileUrl: `${profileUrl}#achievements`,
    equippedTitle,
    totalAwards: awards.length,
    newlyUnlocked,
    poetry: {
      total: totalPoems,
      currentRun,
      bestRun,
      nextMilestone: milestone(nextPoem, totalPoems, nextPoem),
      nextStreakMilestone: milestone(nextRun, currentRun, nextRun),
      nextCollectionTitle: nextCollectionTitle ? { title: nextCollectionTitle.title, target: nextCollectionTitle.value, remaining: Math.max(0, nextCollectionTitle.value - totalPoems) } : null,
      nextStreakTitle: nextStreakTitle ? { title: nextStreakTitle.title, target: nextStreakTitle.value, remaining: Math.max(0, nextStreakTitle.value - currentRun) } : null,
      unlockedTitles: [...new Set([...unlockedAwardTitles(awards, "poet"), ...unlockedAwardTitles(awards, "poem-run")])],
    },
  };
}

export async function fetchAchievementsSummary(config, { date, session = null, timeoutMs = 10_000, persistCookies = true } = {}) {
  const activeSession = session ?? await createRngdleSession(config, { persistCookies });
  const signal = AbortSignal.timeout(Math.min(timeoutMs, config.http?.timeoutMs ?? timeoutMs));
  const sessionResponse = await activeSession.request("/api/auth/get-session", {
    headers: { Accept: "application/json" },
    signal,
  });
  if (sessionResponse.status === 401 || sessionResponse.status === 403) throw new AuthenticationRequiredError();
  if (!sessionResponse.ok) throw new Error(`RNGdle session endpoint returned HTTP ${sessionResponse.status}`);
  const sessionPayload = JSON.parse(await responseText(sessionResponse));
  const displayName = sessionPayload?.user?.displayName;
  if (typeof displayName !== "string" || !displayName) throw new AuthenticationRequiredError();

  const response = await activeSession.request(`/api/users/${encodeURIComponent(displayName)}/achievements`, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) throw new Error(`RNGdle achievements endpoint returned HTTP ${response.status}`);
  const payload = JSON.parse(await responseText(response));
  if (!payload?.collection || !Array.isArray(payload.collection.awards)) {
    throw new Error("RNGdle achievements payload is invalid");
  }
  return {
    ...summarizeAchievements(payload, { date, displayName, baseUrl: config.rngdle.baseUrl }),
    fetchedAt: new Date().toISOString(),
  };
}
