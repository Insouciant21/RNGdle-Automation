import {
  botStatusInfo,
  emailStatusInfo,
  formatCount,
  formatLocalTooltip,
  formatUtcTimestamp,
  pipelineStages,
  rarityLabel,
  resolveBadgeRarity,
  resolveRarity,
  runStatusInfo,
  scheduleHint,
  stepSymbol,
} from "../ui-format.js";

const byId = (id) => document.getElementById(id);

let mailRecipients = [];
let csrfToken = null;
let pollTimer = null;
const pendingSettingsEdits = new Map();
let pendingSettingsSave = null;
let settingsSaveError = "";
let settingsView = null;
let latestOverview = null;
let selectedDate = null;
let cachedLogs = [];
let hasLoadedLogs = false;
const expandedLogIds = new Set();
let lastHistorySignature = "";
let lastBadgeSignature = "";
let lastAchievementSignature = "";

function setText(id, value, fallback = "-") {
  const element = byId(id);
  if (element) element.textContent = value === null || value === undefined || value === "" ? fallback : String(value);
}

function setTitle(id, value) {
  const element = byId(id);
  if (element) element.title = value || "";
}

function setClass(id, className) {
  const element = byId(id);
  if (element) element.className = className;
}

function setHidden(id, hidden) {
  const element = byId(id);
  if (element) element.hidden = Boolean(hidden);
}

function readInitialJson(id) {
  const element = byId(id);
  if (!element?.textContent) return undefined;
  try {
    return JSON.parse(element.textContent);
  } catch {
    return undefined;
  }
}

function setHref(id, value) {
  const element = byId(id);
  if (element && value) element.href = value;
}

async function request(url, options) {
  const method = (options?.method || "GET").toUpperCase();
  const headers = { ...(options?.headers || {}) };
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const response = await fetch(url, { cache: "no-store", credentials: "same-origin", ...options, headers, redirect: "manual" });
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  // Access session expired / edge redirected to Cloudflare Access login: reload
  // the page so the browser follows Access SSO interactively instead of parsing HTML.
  if (
    response.type === "opaqueredirect" ||
    response.status === 0 ||
    response.status === 302 ||
    response.status === 303 ||
    response.status === 401 ||
    (response.status === 503 && contentType.includes("text/html")) ||
    !contentType.includes("application/json")
  ) {
    if (response.status !== 503 || contentType.includes("text/html")) {
      window.location.href = `/cdn-cgi/access/login?redirect_url=${encodeURIComponent(window.location.pathname + window.location.search)}`;
      throw new Error("Redirecting to Cloudflare Access sign-in…");
    }
  }
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || `HTTP ${response.status}`);
    error.code = data.code || null;
    error.status = response.status;
    if (response.status === 403 && data.code === "invalid_csrf") {
      error.message = "Your Access session was renewed in another tab, so this page’s security token is stale. Your form edits are still in place: copy anything you need, then reload this page and submit again.";
    }
    throw error;
  }
  return data;
}

function renderBadges(result) {
  const list = byId("badge-list");
  if (!list) return;
  const badges = Array.isArray(result?.badges) ? result.badges : [];
  setText("badge-count-label", `${badges.length} badge${badges.length === 1 ? "" : "s"}`);
  const signature = JSON.stringify([result?.date, badges]);
  if (signature === lastBadgeSignature) return;
  lastBadgeSignature = signature;
  list.replaceChildren();
  if (!badges.length) {
    const empty = document.createElement("div");
    empty.className = "badge-empty";
    empty.textContent = result ? "No badges earned" : "No badge data";
    list.append(empty);
    return;
  }
  for (const badge of badges) {
    const tier = resolveBadgeRarity(badge);
    const item = document.createElement("div");
    item.className = `badge-item rarity-${tier}`;

    const emoji = document.createElement("span");
    emoji.className = "badge-emoji";
    emoji.textContent = badge.emoji || "✨";

    const copy = document.createElement("div");
    copy.className = "badge-copy";
    const name = document.createElement("div");
    name.className = "badge-name";
    name.textContent = badge.label || badge.id || "Unknown badge";
    if (badge.isNew) {
      const fresh = document.createElement("span");
      fresh.className = "badge-new";
      fresh.textContent = "NEW";
      name.append(fresh);
    }
    copy.append(name);
    if (badge.description) {
      const desc = document.createElement("div");
      desc.className = "badge-description";
      desc.textContent = badge.description;
      copy.append(desc);
    }

    const meta = document.createElement("div");
    meta.className = "badge-meta";
    const label = document.createElement("span");
    label.className = "badge-rarity";
    label.textContent = rarityLabel(tier);
    const score = document.createElement("span");
    score.className = "badge-score";
    score.textContent = `+${formatCount(badge.score)} EP`;
    meta.append(label, score);

    item.append(emoji, copy, meta);
    list.append(item);
  }
}

function emailPreviewUrl(date) {
  return date ? `/preview/email?type=result&date=${encodeURIComponent(date)}` : "/preview/email?type=result";
}

function syncEmailPreviewFrame(previewHref, previewKey) {
  const drawer = byId("preview-drawer");
  const frame = byId("preview-frame");
  if (!drawer || drawer.hidden || !frame) return;
  if (frame.dataset.loadedKey !== previewKey) {
    frame.src = previewHref;
    frame.dataset.loadedKey = previewKey;
    frame.dataset.loadedHref = previewHref;
  }
}

function renderAchievements(achievements) {
  setHidden("achievements-empty", Boolean(achievements));
  setHidden("achievements-body", !achievements);
  const fetchedDay = achievements?.fetchedAt ? String(achievements.fetchedAt).slice(0, 10) : null;
  const selectedDay = selectedDate ?? latestOverview?.result?.date ?? null;
  const liveNote = achievements && fetchedDay && selectedDay && fetchedDay !== selectedDay
    ? `Live totals & title as of ${fetchedDay} UTC`
    : "";
  setHidden("achievements-live-note", !liveNote);
  setText("achievements-live-note", liveNote, "");
  if (!achievements) {
    setText("achievements-meta", "");
    return;
  }

  setText("achievements-meta", Number.isFinite(Number(achievements.totalAwards)) ? `${achievements.totalAwards} unlocked` : "");
  setHidden("achievements-title-row", !achievements.equippedTitle);
  setText("achievements-equipped", achievements.equippedTitle, "");
  const equippedLink = byId("achievements-equipped");
  if (equippedLink) equippedLink.href = achievements.profileUrl || "#";

  const poetry = achievements.poetry;
  setHidden("achievements-poetry", !poetry);
  if (poetry) {
    setText("poetry-total", formatCount(poetry.total));
    setText("poetry-current-run", formatCount(poetry.currentRun));
    setText("poetry-best-run", formatCount(poetry.bestRun));
    setHidden("poetry-next-milestone", !poetry.nextMilestone);
    setText("poetry-next-milestone", poetry.nextMilestone ? `${poetry.nextMilestone.remaining} more poems for ${poetry.nextMilestone.label}` : "", "");
    setHidden("poetry-next-streak", !poetry.nextStreakTitle);
    setText("poetry-next-streak", poetry.nextStreakTitle ? `${poetry.nextStreakTitle.remaining} more in a row for title ${poetry.nextStreakTitle.title}` : "", "");
  }

  const unlocked = Array.isArray(achievements.newlyUnlocked) ? achievements.newlyUnlocked : [];
  setText("achievements-unlocked-count", String(unlocked.length));
  const list = byId("achievements-unlocked-list");
  if (!list) return;
  const signature = JSON.stringify([selectedDate, unlocked]);
  if (signature === lastAchievementSignature) return;
  lastAchievementSignature = signature;
  list.replaceChildren();
  if (!unlocked.length) {
    const empty = document.createElement("div");
    empty.className = "badge-empty";
    empty.textContent = "No new achievements unlocked today";
    list.append(empty);
    return;
  }
  for (const item of unlocked) {
    const row = document.createElement("div");
    row.className = "achievement-item";
    const symbol = document.createElement("span");
    symbol.className = "achievement-symbol";
    symbol.textContent = item.symbol || "✦";
    const copy = document.createElement("div");
    const name = document.createElement("div");
    name.className = "achievement-name";
    name.textContent = item.name || "Achievement";
    if (item.label) {
      const label = document.createElement("span");
      label.className = "achievement-label";
      label.textContent = ` · ${item.label}`;
      name.append(label);
    }
    copy.append(name);
    if (item.title) {
      const title = document.createElement("div");
      title.className = "achievement-title";
      title.textContent = `Title unlocked: ${item.title}`;
      copy.append(title);
    }
    row.append(symbol, copy);
    list.append(row);
  }
}

function activeResultEntry(data) {
  const history = Array.isArray(data?.history) ? data.history : [];
  if (selectedDate) {
    const matched = history.find((item) => item.date === selectedDate && item.result);
    if (matched) {
      return {
        date: matched.date,
        result: { ...matched.result, poemModel: matched.poemModel ?? null },
        delivery: matched,
        isLatest: matched.date === data.result?.date,
        achievements: matched.achievements ?? null,
      };
    }
    selectedDate = null;
  }
  return {
    date: data?.result?.date ?? null,
    result: data?.result ?? null,
    delivery: data?.result ?? null,
    isLatest: true,
    achievements: data?.achievements ?? null,
  };
}

function renderHistory(data, activeDate) {
  const list = byId("history-list");
  if (!list) return;
  const history = Array.isArray(data?.history) ? data.history : [];
  setText("history-count", history.length ? `${history.length} day${history.length === 1 ? "" : "s"}` : "No history");
  const signature = JSON.stringify([activeDate, history.map((day) => [day.date, day.status, day.result, day.achievements])]);
  if (signature === lastHistorySignature) return;
  lastHistorySignature = signature;
  list.replaceChildren();
  if (!history.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "No daily runs recorded yet";
    list.append(empty);
    return;
  }
  for (const day of history) {
    const dayStatus = runStatusInfo(day.status);
    const dayTier = day.result ? resolveRarity(day.result.rarity) : "unknown";
    const row = document.createElement("button");
    row.type = "button";
    row.className = "history-row";
    row.dataset.date = day.date;
    row.disabled = !day.result;
    row.setAttribute("aria-pressed", Boolean(day.result && activeDate === day.date) ? "true" : "false");

    const dateSpan = document.createElement("span");
    dateSpan.className = "history-date";
    dateSpan.textContent = day.date;

    const mainSpan = document.createElement("span");
    mainSpan.className = "history-main";
    const numSpan = document.createElement("span");
    numSpan.className = `history-num rarity-${dayTier}`;
    numSpan.textContent = day.result ? String(day.result.number) : "------";
    mainSpan.append(numSpan);
    if (day.result) {
      const epSpan = document.createElement("span");
      epSpan.className = "section-meta";
      epSpan.textContent = `+${formatCount(day.result.earnedEp)} EP`;
      mainSpan.append(epSpan);
      if (day.result.poem) {
        const poemSpan = document.createElement("span");
        poemSpan.className = "history-poem";
        poemSpan.textContent = day.result.poem;
        mainSpan.append(poemSpan);
      }
    }

    const metaSpan = document.createElement("span");
    metaSpan.className = "history-meta";
    const tag = document.createElement("span");
    tag.className = `tag ${dayStatus.tone}`;
    tag.textContent = dayStatus.label;
    metaSpan.append(tag);

    row.append(dateSpan, mainSpan, metaSpan);
    if (day.result) {
      row.addEventListener("click", () => {
        selectedDate = day.date === data.result?.date ? null : day.date;
        renderOverview(latestOverview);
      });
    }
    list.append(row);
  }
}

function renderStage(prefix, stageInfo, retryAt, retryId) {
  const step = byId(`pipe-${prefix}`);
  if (step) step.dataset.state = stageInfo.state;
  setText(`pipe-${prefix}-icon`, stepSymbol(stageInfo.state), "○");
  setText(`pipe-${prefix}-note`, stageInfo.note);
  const retryEl = byId(retryId);
  if (retryEl) {
    retryEl.textContent = retryAt ? formatUtcTimestamp(retryAt) : "-";
    retryEl.title = formatLocalTooltip(retryAt);
    const parent = retryEl.closest(".pipe-retry");
    if (parent) parent.dataset.empty = retryAt ? "false" : "true";
  }
}

function renderOverview(data) {
  if (!data) return;
  const state = data.status.state;

  setText("status", data.status.label);
  setText("header-status", data.status.label);
  setTitle("header-status", data.status.label);
  setClass("header-dot", `dot ${state}`);
  setClass("state-tag", `tag ${state}`);
  setHidden("alert-banner", state !== "waiting");

  setText("schedule-meta", `${data.schedule.time} ${data.schedule.timezone}`);
  setText("schedule-next", scheduleHint(state, data.latest?.nextRetryAt, data.schedule.time), "");

  setClass("poem-feature-pill", `mini-pill ${data.schedule.poemEnabled ? "on" : ""}`);
  setText("poem-feature-pill", data.schedule.poemEnabled ? "Poem: On" : "Poem: Off");
  setClass("likes-feature-pill", `mini-pill ${data.likes?.enabled ? "on" : ""}`);
  setText(
    "likes-feature-pill",
    data.likes?.enabled ? `Return likes: ${data.likes.todayCount}/${data.likes.maxPerDay}` : "Return likes: Off",
  );

  // Auth page sync
  setText("rngdle-account", data.rngdle.email);
  setHref("rngdle-link", data.rngdle.baseUrl);
  setHref("brand-link", data.rngdle.baseUrl);
  const authTag = byId("auth-status-tag");
  if (authTag) {
    const tone = state === "waiting" ? "danger" : state === "authenticated" ? "success" : "idle";
    authTag.className = `tag ${tone}`;
    authTag.textContent = data.status.label;
  }
  setText(
    "auth-status-hint",
    state === "waiting"
      ? "Session expired — submit a new link to resume automation"
      : "You can verify a fresh magic link anytime to update stored cookies",
  );
  const inbound = data.inboundAuth;
  if (inbound) {
    const inboundTag = byId("inbound-auth-tag");
    if (inboundTag) {
      inboundTag.className = `tag ${inbound.configured ? "success" : "neutral"}`;
      inboundTag.textContent = inbound.configured ? "Configured" : "Optional · Off";
    }
    setText("inbound-auth-to", inbound.configured ? inbound.maskedTo : "Not configured");
    setText("inbound-auth-from", inbound.allowedFrom || data.rngdle.email);
  }

  mailRecipients = data.mail.to;
  setText("mail-recipients", mailRecipients.join(", ") || "Not configured");

  // Roll Showcase (supports selecting past day from history)
  const selected = activeResultEntry(data);
  const result = selected.result;
  setText("result-title", selected.isLatest ? "Latest roll" : `Roll · ${selected.date}`);
  setHidden("history-reset", selected.isLatest);
  setText("result-date", result?.date ?? "No result");

  const rarity = result ? resolveRarity(result.rarity) : "unknown";
  setClass("roll-card", `panel roll-card rarity-${rarity}`);
  setClass("roll-number", `roll-number rarity-${rarity}`);
  setClass("roll-rarity", `roll-rarity rarity-${rarity}`);
  setText("roll-number", result ? result.number : "------");
  setText("roll-rarity-label", rarityLabel(rarity));
  setText("earned-ep", result ? formatCount(result.earnedEp) : "-");
  setText("total-ep", result ? formatCount(result.totalEp) : "-");
  setText("badge-count", result ? (Array.isArray(result.badges) ? result.badges.length : result.badges) : "-");

  const email = emailStatusInfo(selected.delivery, data.mail);
  setText("mail-state", email.label);
  setClass("mail-stat-box", `stat stat-mail ${email.tone}`);
  const bot = data.bot ?? null;
  const botConfigured = Boolean(bot?.configured);
  setHidden("bot-stat-box", !botConfigured);
  setHidden("bot-overview-section", !botConfigured);
  const botDelivery = selected.delivery?.botDelivery ?? null;
  const botInfo = botStatusInfo(botDelivery, bot);
  setText("bot-state", botInfo.label);
  setClass("bot-stat-box", `stat stat-mail ${botInfo.tone}`);

  setHidden("poem-section", !result?.poem);
  setText("poem-text", result?.poem, "");
  setHidden("poem-model-badge", !result?.poemModel);
  setText("poem-model-badge", result?.poemModel, "");
  setHidden("achievements-section", !result);
  const refreshBtn = byId("achievements-refresh");
  if (refreshBtn) refreshBtn.hidden = !result;
  renderBadges(result);
  renderAchievements(result ? selected.achievements : null);
  renderHistory(data, selected.date);

  // Email delivery controls
  const previewHref = emailPreviewUrl(selected.isLatest ? null : selected.date);
  const previewKey = `${previewHref}|${selected.achievements?.fetchedAt ?? ""}`;
  setText("email-target-label", selected.date ?? "Result delivery");
  setHref("preview-open", previewHref);
  const sendBtn = byId("email-send");
  const toggleBtn = byId("preview-toggle");
  if (sendBtn) sendBtn.disabled = !result || !data.mail.configured || selected.delivery?.emailState === "sending" || Boolean(byId("email-confirm-send")?.disabled);
  if (toggleBtn) toggleBtn.disabled = !result;
  setText("email-attempts", selected.delivery?.emailAttempts ?? "-");
  setText("email-attempts-unit", selected.delivery?.emailAttempts === 1 ? "try" : "tries");
  renderStage("email", email, selected.delivery?.nextEmailRetryAt ?? null, "next-email-retry");
  syncEmailPreviewFrame(previewHref, previewKey);

  // Bot reports delivery card
  setText("bot-target-label", selected.date ?? "Result delivery");
  setText("bot-sent-count", botDelivery?.totalCount ? `${botDelivery.sentCount}/${botDelivery.totalCount}` : "-");
  renderStage("bot", botInfo, botDelivery?.nextRetryAt ?? null, "next-bot-retry");
  setText("bot-bound-chats", !bot?.configured
    ? "Not configured"
    : bot.boundCount > 0
      ? `${bot.boundCount} chat${bot.boundCount === 1 ? "" : "s"}${bot.byPlatform?.qq ? ` (QQ ${bot.byPlatform.qq})` : ""}${bot.byPlatform?.telegram ? ` · TG ${bot.byPlatform.telegram}` : ""}`
      : "None bound");
  for (const [key] of [["qq"], ["telegram"]]) {
    const row = byId(`bot-platform-${key}`);
    const summary = botDelivery?.platforms?.[key] ?? null;
    const count = summary?.count ?? (selected.isLatest ? bot?.byPlatform?.[key] ?? 0 : 0);
    if (row) row.hidden = !bot?.configured || count === 0;
    if (summary) {
      const info = botStatusInfo(summary, bot);
      setText(`bot-platform-${key}-value`, `${info.label} (${summary.sentCount}/${summary.count})`);
    } else {
      setText(`bot-platform-${key}-value`, `${count} chat${count === 1 ? "" : "s"}`);
    }
  }
  const botSendBtn = byId("bot-send");
  if (botSendBtn) {
    botSendBtn.disabled = !result || !bot?.configured || !bot?.boundCount ||
      botDelivery?.state === "sending" || Boolean(byId("bot-confirm-send")?.disabled);
  }

  // Pipeline (Run State)
  const latest = data.latest;
  const statusMeta = runStatusInfo(latest?.status);
  setText("run-date", latest?.date ?? "Today");
  setClass("run-status", `tag ${statusMeta.tone}`);
  setText("run-status", latest ? statusMeta.label : "No runs");
  setText("run-attempts", latest?.attempts ?? "-");
  setText("run-attempts-unit", latest?.attempts === 1 ? "try" : "tries");
  setText("poem-enabled", data.schedule.poemEnabled ? "Enabled" : "Disabled");
  setText("poem-attempts", latest?.poemAttempts ?? "-");
  setText("poem-attempts-unit", latest?.poemAttempts === 1 ? "try" : "tries");
  const stages = pipelineStages(latest, data.schedule);
  renderStage("roll", stages.roll, latest?.nextRngdleRetryAt ?? null, "next-rngdle-retry");
  renderStage("poem", stages.poem, latest?.nextPoemRetryAt ?? null, "next-poem-retry");

  // Return likes card
  const likes = data.likes;
  if (likes) {
    const likesTag = byId("likes-status-tag");
    if (likesTag) {
      likesTag.className = `tag ${likes.enabled ? (likes.lastError ? "warning" : "success") : "neutral"}`;
      likesTag.textContent = likes.enabled ? (likes.baselineCompleted ? "Active" : "Baseline") : "Disabled";
    }
    setHidden("likes-meter", !likes.enabled);
    setText("likes-quota", `${likes.todayCount} / ${likes.maxPerDay} today`);
    const fill = byId("likes-fill");
    if (fill) {
      const pct = likes.maxPerDay ? Math.min(100, Math.round((likes.todayCount / likes.maxPerDay) * 100)) : 0;
      fill.style.width = `${pct}%`;
    }
    setText(
      "likes-last-checked",
      likes.lastCheckedAt ? formatUtcTimestamp(likes.lastCheckedAt) : (likes.enabled ? "Not yet" : "Disabled"),
    );
    setTitle("likes-last-checked", formatLocalTooltip(likes.lastCheckedAt));
    const actorRow = byId("likes-last-actor")?.closest(".detail-row");
    if (actorRow) actorRow.hidden = !likes.lastActor;
    setText("likes-last-actor", likes.lastActor);
  }

  setHidden("error-section", !latest?.lastError);
  setText("last-error", latest?.lastError, "");
}

async function refreshOverview() {
  try {
    const data = await request("/api/overview");
    latestOverview = data;
    renderOverview(data);
  } catch {
    setText("status", "Unavailable");
    setText("header-status", "Offline");
    setClass("header-dot", "dot error");
  }
}

function fieldSummary(fields) {
  if (!fields || typeof fields !== "object") return "";
  const entries = Object.entries(fields);
  if (!entries.length) return "";
  return (
    entries
      .slice(0, 3)
      .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
      .join(" · ") + (entries.length > 3 ? ` (+${entries.length - 3})` : "")
  );
}

function renderLogs() {
  const panel = byId("log-panel");
  if (!panel) return;

  const query = (byId("log-search")?.value || "").trim().toLowerCase();
  setHidden("log-search-clear", !query);

  const filtered = cachedLogs.filter((entry) => {
    if (!query) return true;
    const msg = String(entry.message || "").toLowerCase();
    const fields = entry.fields ? JSON.stringify(entry.fields).toLowerCase() : "";
    return msg.includes(query) || fields.includes(query);
  });

  const errorCount = cachedLogs.filter((entry) => entry.level === "error").length;
  const countUnit = (n) => (n === 1 ? "entry" : "entries");
  setText(
    "log-count",
    query
      ? `${filtered.length} / ${cachedLogs.length} ${countUnit(cachedLogs.length)}`
      : `${cachedLogs.length} ${countUnit(cachedLogs.length)}`,
  );
  setHidden("log-error-count", errorCount === 0);
  setText("log-error-count", `${errorCount} error${errorCount === 1 ? "" : "s"}`);

  const wasNearBottom = !hasLoadedLogs || panel.scrollHeight - panel.scrollTop - panel.clientHeight < 40;
  panel.replaceChildren();
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "log-empty";
    empty.textContent = query ? "No logs match the current filter" : "No matching logs";
    panel.append(empty);
    return;
  }

  for (const entry of filtered) {
    const row = document.createElement("div");
    row.className = `log-row ${entry.level === "error" ? "is-error" : entry.level === "warn" ? "is-warn" : ""}`;

    const time = document.createElement("time");
    time.className = "log-time";
    time.textContent = formatUtcTimestamp(entry.timestamp, { seconds: true });
    time.title = formatLocalTooltip(entry.timestamp);

    const level = document.createElement("span");
    level.className = `log-level ${entry.level}`;
    level.textContent = entry.level;

    const body = document.createElement("div");
    body.className = "log-body";
    const message = document.createElement("span");
    message.className = "log-message";
    message.textContent = entry.message;
    body.append(message);

    if (entry.fields && Object.keys(entry.fields).length) {
      const details = document.createElement("details");
      details.className = "log-details";
      if (expandedLogIds.has(entry.id)) details.open = true;
      details.addEventListener("toggle", () => {
        if (details.open) expandedLogIds.add(entry.id);
        else expandedLogIds.delete(entry.id);
      });
      const summary = document.createElement("summary");
      summary.textContent = fieldSummary(entry.fields);
      const pre = document.createElement("pre");
      pre.className = "log-fields";
      pre.textContent = JSON.stringify(entry.fields, null, 2);
      details.append(summary, pre);
      body.append(details);
    }

    row.append(time, level, body);
    panel.append(row);
  }

  if (wasNearBottom) panel.scrollTop = panel.scrollHeight;
  hasLoadedLogs = true;
}

async function loadLogs() {
  const panel = byId("log-panel");
  if (!panel) return;
  try {
    const level = byId("log-level")?.value ?? "all";
    const data = await request(`/api/logs?limit=500&level=${encodeURIComponent(level)}`);
    cachedLogs = Array.isArray(data.logs) ? data.logs : [];
    renderLogs();
  } catch (error) {
    panel.textContent = error.message;
  }
}

function setup() {
  if (pollTimer) clearInterval(pollTimer);
  selectedDate = null;
  hasLoadedLogs = false;
  lastHistorySignature = "";
  lastBadgeSignature = "";
  lastAchievementSignature = "";

  byId("history-reset")?.addEventListener("click", () => {
    selectedDate = null;
    renderOverview(latestOverview);
  });

  byId("auth-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = byId("auth-link");
    const submit = byId("auth-submit");
    const message = byId("auth-message");
    const backLink = byId("auth-back-link");
    const link = input.value.trim();

    message.className = "feedback";
    message.textContent = "";
    if (backLink) backLink.hidden = true;

    try {
      const parsed = new URL(link);
      if (parsed.protocol !== "https:" || !["rngdle.com", "www.rngdle.com"].includes(parsed.hostname)) {
        throw new Error("Enter a valid HTTPS RNGdle magic-link URL.");
      }
    } catch (validationError) {
      message.className = "feedback error";
      message.textContent = validationError.message.includes("RNGdle")
        ? validationError.message
        : "Enter a valid HTTPS RNGdle magic-link URL.";
      return;
    }

    submit.disabled = true;
    submit.textContent = "Verifying…";
    try {
      const data = await request("/api/auth-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ link }),
      });
      message.textContent = data.message;
      input.value = "";
      if (backLink) backLink.hidden = false;
    } catch (error) {
      message.className = "feedback error";
      message.textContent = error.message;
    } finally {
      submit.disabled = false;
      submit.textContent = "Verify sign-in link";
    }
    await refreshOverview();
  });

  byId("log-refresh")?.addEventListener("click", loadLogs);
  byId("log-level")?.addEventListener("change", () => {
    hasLoadedLogs = false;
    loadLogs();
  });
  byId("log-search")?.addEventListener("input", renderLogs);
  byId("log-search-clear")?.addEventListener("click", () => {
    const search = byId("log-search");
    if (search) {
      search.value = "";
      search.focus();
    }
    renderLogs();
  });

  byId("email-send")?.addEventListener("click", () => {
    const recipients = mailRecipients.length ? mailRecipients.join(", ") : "the configured recipients";
    const target = selectedDate ? `${selectedDate} result` : "latest result";
    setText("email-confirm-copy", `Send ${target} email to ${recipients}?`);
    setHidden("email-confirm", false);
  });

  byId("email-confirm-cancel")?.addEventListener("click", () => {
    setHidden("email-confirm", true);
  });

  byId("email-confirm-send")?.addEventListener("click", async () => {
    const confirmBox = byId("email-confirm");
    const confirmBtn = byId("email-confirm-send");
    const cancelBtn = byId("email-confirm-cancel");
    const sendBtn = byId("email-send");
    const message = byId("email-message");

    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    sendBtn.disabled = true;
    confirmBtn.textContent = "Sending…";
    message.className = "feedback email-feedback";
    message.textContent = "";

    try {
      const payload = selectedDate ? { type: "result", date: selectedDate } : { type: "result" };
      const data = await request("/api/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      message.textContent = data.message;
      confirmBox.hidden = true;
    } catch (error) {
      message.className = "feedback email-feedback error";
      message.textContent = error.message;
    } finally {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.textContent = "Confirm send";
      const selected = activeResultEntry(latestOverview);
      sendBtn.disabled = !selected.result || !latestOverview?.mail?.configured || selected.delivery?.emailState === "sending";
      void refreshOverview();
    }
  });

  byId("bot-send")?.addEventListener("click", () => {
    const shownDate = activeResultEntry(latestOverview)?.date ?? selectedDate;
    const target = shownDate ? `${shownDate} result` : "latest result";
    const bound = latestOverview?.bot?.boundCount ?? 0;
    setText("bot-confirm-copy", `Send ${target} to ${bound} bound chat${bound === 1 ? "" : "s"}? This sends a fresh message to every bound private chat.`);
    setHidden("bot-confirm", false);
  });

  byId("bot-confirm-cancel")?.addEventListener("click", () => {
    setHidden("bot-confirm", true);
  });

  byId("bot-confirm-send")?.addEventListener("click", async () => {
    const confirmBox = byId("bot-confirm");
    const confirmBtn = byId("bot-confirm-send");
    const cancelBtn = byId("bot-confirm-cancel");
    const sendBtn = byId("bot-send");
    const message = byId("bot-message");

    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    sendBtn.disabled = true;
    confirmBtn.textContent = "Sending…";
    message.className = "feedback email-feedback";
    message.textContent = "";

    try {
      const shownDate = activeResultEntry(latestOverview)?.date ?? selectedDate;
      const payload = shownDate ? { date: shownDate } : {};
      const data = await request("/api/bot/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const parts = [`${data.sent ?? 0} sent`];
      if (data.unknown) parts.push(`${data.unknown} unconfirmed`);
      if (data.failed || data.rejected) parts.push(`${(data.failed ?? 0) + (data.rejected ?? 0)} failed`);
      if (data.retry) parts.push(`${data.retry} retrying`);
      message.className = `feedback email-feedback ${data.state === "sent" ? "" : "error"}`;
      message.textContent = data.state === "no_bindings" ? "No private chats are bound yet."
        : data.state === "sent" ? `Bot reports sent (${parts.join(", ")}).`
          : `Bot report delivery: ${parts.join(", ")}. Check Logs for details.`;
      confirmBox.hidden = true;
    } catch (error) {
      message.className = "feedback email-feedback error";
      message.textContent = error.message;
    } finally {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.textContent = "Confirm send";
      void refreshOverview();
    }
  });

  byId("preview-toggle")?.addEventListener("click", () => {
    const drawer = byId("preview-drawer");
    const button = byId("preview-toggle");
    const frame = byId("preview-frame");
    if (!drawer || !button || !frame) return;
    const nextHidden = !drawer.hidden;
    drawer.hidden = nextHidden;
    button.setAttribute("aria-expanded", String(!nextHidden));
    button.textContent = nextHidden ? "Show inline preview" : "Hide inline preview";
    if (!nextHidden) {
      const href = emailPreviewUrl(selectedDate);
      const latest = latestOverview;
      const entryAchievements = selectedDate
        ? latest?.history?.find((item) => item.date === selectedDate)?.achievements
        : latest?.achievements;
      syncEmailPreviewFrame(href, `${href}|${entryAchievements?.fetchedAt ?? ""}`);
    }
  });

  byId("achievements-refresh")?.addEventListener("click", async () => {
    const button = byId("achievements-refresh");
    const message = byId("achievements-message");
    button.disabled = true;
    button.textContent = "Refreshing…";
    if (message) {
      message.className = "feedback achievement-feedback";
      message.textContent = "";
    }
    try {
      if (!csrfToken) throw new Error("Session token is missing; reload the page.");
      const payload = selectedDate ? { date: selectedDate } : {};
      const data = await request("/api/achievements/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (message) message.textContent = `Snapshot updated for ${data.date}.`;
      await refreshOverview();
    } catch (error) {
      if (message) {
        message.className = "feedback achievement-feedback error";
        message.textContent = error.message || "Refresh failed";
      }
    } finally {
      button.disabled = false;
      button.textContent = "Refresh";
    }
  });

  csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || null;

  const initialOverview = readInitialJson("initial-overview");
  if (initialOverview && initialOverview.status) {
    latestOverview = initialOverview;
    renderOverview(initialOverview);
  } else {
    refreshOverview();
  }

  if (byId("log-panel")) {
    const initialLogs = readInitialJson("initial-logs");
    if (Array.isArray(initialLogs)) {
      cachedLogs = initialLogs;
      hasLoadedLogs = false;
      renderLogs();
    } else {
      loadLogs();
    }
  }

  setupSettings();
  setupBotNotifications();

  // Overview owns the full 3s overview poller. Logs only polls logs when auto-refresh is enabled.
  if (byId("view-overview")) {
    pollTimer = setInterval(refreshOverview, 3000);
  } else if (byId("log-panel")) {
    pollTimer = setInterval(() => {
      if (byId("log-auto")?.checked) loadLogs();
    }, 3000);
  } else if (byId("view-auth")) {
    // While waiting for login, check lightweight status so external or automatic
    // magic-link renewal updates the open page without manual refresh.
    pollTimer = setInterval(async () => {
      if (latestOverview && latestOverview.status?.state !== "waiting") return;
      try {
        const status = await request("/api/status");
        if (status.state !== "waiting") await refreshOverview();
      } catch {}
    }, 5000);
  }
}

document.addEventListener("astro:before-preparation", (event) => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  const active = document.activeElement;
  if (active?.matches('#settings-form input[type="number"]')) active.blur();
  if (event.to.pathname === "/settings" || event.to.pathname === "/settings/") {
    const loadPage = event.loader;
    event.loader = async () => {
      // A quick return to Settings should read the confirmed values in SSR.
      await pendingSettingsSave;
      if (!event.signal.aborted) await loadPage();
    };
  }
});

async function sendSettingsEdits() {
  try {
    if (!csrfToken) throw new Error("Session token is missing; reload the page.");
    while (pendingSettingsEdits.size) {
      const batch = [...pendingSettingsEdits];
      const patch = Object.fromEntries(batch.map(([name, edit]) => [name, edit.value]));
      const snapshot = await request("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        keepalive: true,
      });
      for (const [name, edit] of batch) {
        // The response only completes the edit sent in this batch.
        const completed = pendingSettingsEdits.get(name) === edit;
        if (completed) pendingSettingsEdits.delete(name);
        settingsView?.applySavedField(name, snapshot.fields[name], completed);
      }
    }
  } catch (error) {
    settingsSaveError = error.message || "Failed to save settings.";
  }
}

function saveSettings() {
  if (!pendingSettingsSave && pendingSettingsEdits.size) {
    settingsSaveError = "";
    pendingSettingsSave = sendSettingsEdits().finally(() => {
      pendingSettingsSave = null;
      settingsView?.renderState();
    });
  }
  settingsView?.renderState();
}

function setupSettings() {
  const form = byId("settings-form");
  if (!form || byId("view-settings").dataset.settingsLoaded !== "true") {
    settingsView = null;
    return;
  }
  if (form.dataset.bound === "true") return;
  form.dataset.bound = "true";
  const tag = byId("settings-state-tag");
  const feedback = byId("settings-feedback");
  const retry = byId("settings-retry");
  const readValue = (input) => {
    if (input.type === "checkbox") return input.checked;
    if (input.type === "number") return input.valueAsNumber;
    return input.value;
  };
  const writeValue = (input, value) => {
    if (input.type === "checkbox") input.checked = value;
    else input.value = String(value);
  };
  const isValid = (input) => input.validity.valid
    && (input.type !== "number" || Number.isInteger(input.valueAsNumber));
  const fields = new Map(Array.from(form.querySelectorAll("[data-setting-input]"),
    (input) => [input.name, { input, savedValue: readValue(input), draft: false }]));

  const renderState = () => {
    const invalid = form.querySelector('[aria-invalid="true"]');
    let state = ["Saved", "success"];
    if (pendingSettingsSave) state = ["Saving…", "active"];
    else if (settingsSaveError) state = ["Save failed", "error"];
    else if ([...fields.values()].some((field) => field.draft)) state = ["Unsaved", "warning"];
    const [label, tone] = state;
    if (tag.textContent !== label) tag.textContent = label;
    tag.className = `tag ${tone}`;
    const message = settingsSaveError || (invalid
      ? `${invalid.labels[0].textContent} must be a whole number between ${invalid.min} and ${invalid.max}.`
      : "");
    if (feedback.textContent !== message) feedback.textContent = message;
    retry.hidden = !settingsSaveError;
  };

  const updateRowSource = (name, field) => {
    const reset = form.querySelector(`[data-setting-reset="${name}"]`);
    const meta = reset?.closest(".settings-row")?.querySelector(".settings-meta");
    const effective = field?.source === "override";
    if (meta) meta.hidden = !effective;
    if (reset) reset.hidden = !effective;
    const defaultLabel = form.querySelector(`[data-setting-default="${name}"]`);
    if (defaultLabel && field) {
      defaultLabel.textContent = `Default: ${typeof field.baseValue === "boolean" ? (field.baseValue ? "On" : "Off") : String(field.baseValue)}`;
    }
  };

  const applySavedField = (name, saved, completed) => {
    const field = fields.get(name);
    if (!field) return;
    field.savedValue = saved.value;
    updateRowSource(name, saved);
    if (completed && !field.draft) writeValue(field.input, saved.value);
  };

  settingsView = { applySavedField, renderState };
  for (const [name, { value }] of pendingSettingsEdits) {
    const field = fields.get(name);
    if (field && value !== null) writeValue(field.input, value);
  }
  renderState();

  const commit = (field) => {
    const { input } = field;
    field.draft = !isValid(input);
    if (field.draft) {
      input.setAttribute("aria-invalid", "true");
      renderState();
      return;
    }
    input.removeAttribute("aria-invalid");
    const value = readValue(input);
    const queued = pendingSettingsEdits.get(input.name);
    if (value !== (queued ? queued.value : field.savedValue)) {
      pendingSettingsEdits.set(input.name, { value });
      saveSettings();
    } else {
      renderState();
    }
  };

  form.addEventListener("input", ({ target }) => {
    const field = fields.get(target.name);
    if (field?.input.type !== "number") return;
    field.draft = true;
    if (isValid(target)) target.removeAttribute("aria-invalid");
    renderState();
  });
  form.addEventListener("change", ({ target }) => {
    const field = fields.get(target.name);
    if (field && field.input.type !== "number") commit(field);
  });
  form.addEventListener("focusout", ({ target }) => {
    const field = fields.get(target.name);
    if (field?.draft) commit(field);
  });
  form.addEventListener("keydown", (event) => {
    const field = fields.get(event.target.name);
    if (event.key !== "Enter" || field?.input.type !== "number") return;
    event.preventDefault();
    commit(field);
  });
  form.addEventListener("submit", (event) => event.preventDefault());

  const reset = (names) => {
    for (const name of names) {
      const field = fields.get(name);
      field.draft = false;
      field.input.removeAttribute("aria-invalid");
      pendingSettingsEdits.set(name, { value: null });
    }
    saveSettings();
  };
  for (const button of form.querySelectorAll("[data-setting-reset]")) {
    button.addEventListener("click", () => reset([button.dataset.settingReset]));
  }
  byId("settings-reset-all").addEventListener("click", () => reset(fields.keys()));
  retry.addEventListener("click", saveSettings);
}

function setupBotNotifications() {
  const panel = byId("bot-settings");
  if (!panel || panel.dataset.bound === "true") return;
  panel.dataset.bound = "true";
  const path = "/api/bot/notifications";
  const feedback = byId("bot-feedback");
  const pairing = byId("bot-pairing");
  const command = byId("bot-command");
  const expiry = byId("bot-expiry");
  const copy = byId("bot-copy");
  const generate = byId("bot-generate");
  const refresh = byId("bot-refresh");
  const list = byId("bot-bindings");
  const empty = byId("bot-empty");
  const controller = new AbortController();
  const { signal } = controller;
  const deliveryLabels = {
    sent: ["Sent", "success"],
    retry: ["Retry pending", "warning"],
    rejected: ["Rejected", "danger"],
    failed: ["Failed to send", "danger"],
    unknown: ["Unconfirmed", "warning"],
  };
  let bindings = [];
  let ready = false;
  let busy = false;
  let requestRevision = 0;
  let checking = false;
  let expiresAt = null;
  let expiryTimer;
  let bindingTimer;

  const notice = (message = "", error = false) => {
    feedback.textContent = message;
    feedback.classList.toggle("error", error);
  };

  const hideCode = () => {
    if (pairing.contains(document.activeElement)) generate.focus({ preventScroll: true });
    pairing.hidden = true;
    command.textContent = "";
  };

  const clearCode = () => {
    clearTimeout(expiryTimer);
    clearInterval(bindingTimer);
    expiresAt = null;
    hideCode();
  };

  const expireCode = () => {
    hideCode();
    clearInterval(bindingTimer);
    void perform(refresh, "Checking…", async () => {
      try {
        renderSettings(await load(), { atExpiry: true });
      } finally {
        clearCode();
      }
    });
  };

  const updateButtons = () => {
    generate.disabled = busy || !ready;
    for (const button of [copy, refresh, ...list.querySelectorAll("button")]) button.disabled = busy;
  };

  const perform = async (button, pendingLabel, operation) => {
    if (busy) return;
    busy = true;
    requestRevision++;
    const label = button.textContent;
    button.textContent = pendingLabel;
    updateButtons();
    notice();
    try {
      await operation();
    } catch (error) {
      if (!signal.aborted) {
        panel.hidden = false;
        notice(error.message, true);
      }
    } finally {
      busy = false;
      button.textContent = label;
      updateButtons();
      // Finish the expiry check if the code timed out during another action.
      if (pairing.hidden && expiresAt !== null && !signal.aborted) expireCode();
    }
  };

  const renderBindings = (nextBindings) => {
    empty.hidden = nextBindings.length > 0;
    if (JSON.stringify(bindings) === JSON.stringify(nextBindings)) return;
    bindings = nextBindings;
    list.replaceChildren(...bindings.map((binding) => {
      const row = document.createElement("li");
      row.className = "bot-binding";
      const platform = binding.platform === "qq" ? "QQ" : "Telegram";
      const identity = document.createElement("div");
      identity.className = "bot-identity";
      const name = document.createElement("strong");
      name.textContent = platform;
      const detail = document.createElement("span");
      detail.className = "bot-detail";
      detail.textContent = `${binding.botId} · …${binding.target}`;
      identity.append(name, detail);

      const delivery = binding.delivery;
      const [label, tone] = delivery
        ? deliveryLabels[delivery.status] ?? deliveryLabels.unknown
        : ["No recent delivery", ""];
      const status = document.createElement("div");
      status.className = "bot-delivery";
      const tag = document.createElement("span");
      tag.className = `tag ${tone}`;
      tag.textContent = label;
      status.append(tag);
      if (delivery) {
        const date = document.createElement("time");
        date.className = "bot-detail";
        date.dateTime = delivery.date;
        date.textContent = `${delivery.date} UTC`;
        status.append(date);
      }

      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "button quiet";
      revoke.textContent = "Unbind";
      revoke.setAttribute("aria-label", `Unbind ${platform} ${detail.textContent}`);
      revoke.addEventListener("click", async () => {
        await perform(revoke, "Unbinding…", async () => {
          const data = await request(`${path}/${binding.id}`, { method: "DELETE", signal });
          renderSettings(data);
          notice("Private chat unbound.");
        });
        if (!revoke.isConnected && panel.isConnected) refresh.focus();
      });
      row.append(identity, status, revoke);
      return row;
    }));
  };

  const renderSettings = (data, { atExpiry = false } = {}) => {
    panel.hidden = !data.enabled;
    ready = data.enabled;
    if (!ready) {
      clearCode();
      return;
    }
    if (expiresAt !== null && (atExpiry || data.codeExpiresAt !== expiresAt)) {
      const linked = data.codeExpiresAt === null && data.bindings.some((binding) =>
        !bindings.some((previous) => previous.id === binding.id && previous.boundAt === binding.boundAt));
      const replaced = data.codeExpiresAt !== null && data.codeExpiresAt !== expiresAt;
      const expired = !replaced && (atExpiry || Date.now() >= expiresAt);
      clearCode();
      if (linked) notice("Private chat bound. Daily reports start with the next roll.");
      else if (expired) notice("Binding code expired. Generate a new one to bind a chat.");
      else notice("Binding code is no longer active.");
    }
    renderBindings(data.bindings);
  };

  const load = () => request(path, { signal });
  const checkBinding = async () => {
    if (busy || checking || expiresAt === null) return;
    checking = true;
    const revision = requestRevision;
    try {
      const data = await load();
      if (!signal.aborted && revision === requestRevision && expiresAt !== null) renderSettings(data);
    } catch {
      // Refresh is still available if a background check fails.
    } finally {
      checking = false;
    }
  };

  generate.addEventListener("click", () => perform(generate, "Generating…", async () => {
    const data = await request(path, { method: "POST", signal });
    clearCode();
    renderBindings(data.bindings);
    expiresAt = data.expiresAt;
    command.textContent = `/rngdle bind ${data.code}`;
    expiry.dateTime = new Date(expiresAt).toISOString();
    expiry.textContent = `Expires ${formatUtcTimestamp(expiresAt)}`;
    expiry.title = formatLocalTooltip(expiresAt);
    copy.textContent = "Copy command";
    pairing.hidden = false;
    command.focus({ preventScroll: true });
    expiryTimer = setTimeout(expireCode, Math.max(0, expiresAt - Date.now()));
    bindingTimer = setInterval(checkBinding, 4_000);
  }));
  copy.addEventListener("click", async () => {
    if (expiresAt === null) return;
    if (expiresAt <= Date.now()) {
      expireCode();
      return;
    }
    const copiedCode = command.textContent;
    try {
      await navigator.clipboard.writeText(copiedCode);
      if (command.textContent === copiedCode) {
        copy.textContent = "Copied";
        notice("Command copied. Paste it in the bot’s private chat.");
      }
    } catch {
      if (command.textContent !== copiedCode) return;
      command.focus();
      window.getSelection()?.selectAllChildren(command);
      notice("Clipboard unavailable. Copy the selected command.", true);
    }
  });

  refresh.addEventListener("click", () => perform(refresh, "Refreshing…", async () => {
    renderSettings(await load());
    if (!feedback.textContent) notice("Bindings refreshed.");
  }));
  document.addEventListener("astro:before-swap", () => {
    controller.abort();
    clearCode();
  }, { once: true });
  void perform(refresh, "Loading…", async () => renderSettings(await load()));
}

// Fires on the initial load and after every ClientRouter navigation.
document.addEventListener("astro:page-load", setup);
