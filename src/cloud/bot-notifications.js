import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { alertErrorSummary, log } from "../logger.js";
import { cardRarity, normalizeRarity, rarityLabel } from "../rarity.js";
import { isRngdleUrl } from "../rngdle-http.js";
import { utcDate } from "../schedule.js";

export const BOT_NOTIFICATIONS_NAME = "bot-notifications";
export const BOT_GATEWAY_PATH = "/api/bot/gateway";
export const BOT_SETTINGS_PATH = "/api/bot/notifications";
export const BOT_SEND_PATH = "/api/bot/send";
export const MAX_BOT_EVENT_BYTES = 128 * 1024;

const LINK_KEY = "link-code";
const BINDINGS_KEY = "bindings";
const DELIVERY_KEY = "daily-delivery";
const CODE_TTL_MS = 10 * 60_000;
const POST_TIMEOUT_MS = 12_000;
const MAX_RECIPIENTS = 20;
const MAX_DELIVERY_DAYS = 8;
const DEFAULT_RNGDLE_BASE_URL = "https://www.rngdle.com";
const MAX_QQ_BADGES = 5;
const MAX_TG_BADGES = 25;
const MAX_UNLOCKED_ITEMS = 5;
const MAX_POEM_CHARS = 600;
const MAX_LABEL_CHARS = 80;
const RARITY_EMOJI = {
  trash: "🟤",
  common: "⚪",
  uncommon: "🟢",
  rare: "🔵",
  epic: "🟣",
  anomaly: "🟠",
  mythic: "🌈",
  unknown: "⬜",
};
// QQ explicit recipient/quota refusals where falling back from Markdown to
// plain text cannot succeed.
const QQ_TERMINAL_RECIPIENT_CODES = new Set([40054013, 40054004, 40034101, 40034105, 40034145, 40034146]);
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MANIFEST = {
  namespace: "rngdle",
  commands: [
    { name: "bind", description: "绑定每日 RNGdle 结果通知", usage: "/rngdle bind <绑定码>", scenes: ["c2c"] },
    { name: "unbind", description: "取消每日 RNGdle 结果通知", usage: "/rngdle unbind", scenes: ["c2c"] },
  ],
};

export function botGatewayConfig(env) {
  const signingSecret = env.BOT_GATEWAY_SIGNING_SECRET?.trim();
  const apiToken = env.BOT_GATEWAY_API_TOKEN?.trim();
  if (!signingSecret || !apiToken || !env.BOT_GATEWAY_URL) return null;
  try {
    const url = new URL(env.BOT_GATEWAY_URL);
    if (url.protocol === "https:" && url.href === url.origin + "/") {
      return { origin: url.origin, signingSecret, apiToken };
    }
  } catch {
    // An invalid origin disables the integration.
  }
  return null;
}


function normalizeDeliveryMap(raw) {
  if (!raw || typeof raw !== "object") return {};
  if (raw.date && typeof raw.entries === "object") return { [raw.date]: raw }; // legacy single-day record
  return raw;
}

function pruneDeliveryMap(map) {
  const dates = Object.keys(map).sort();
  while (dates.length > MAX_DELIVERY_DAYS) {
    const oldest = dates.shift();
    delete map[oldest];
  }
  return map;
}

export function isDayDeliveryMap(raw) {
  return !raw || typeof raw !== "object" || !(raw.date && typeof raw.entries === "object");
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const json = (value, status = 200) => Response.json(value, { status, headers: NO_STORE });
const due = (delivery, now) => !delivery || (delivery.status === "retry" && delivery.after <= now);

export async function handleBotGateway(headers, rawBody, signingSecret, handleCommand, now = Date.now()) {
  const timestamp = headers.get("x-gateway-timestamp") ?? "";
  const signature = headers.get("x-gateway-signature") ?? "";
  const seconds = Number(timestamp);
  const matches = /^v1=([0-9a-f]{64})$/.exec(signature);
  if (!matches || !/^\d{1,16}$/.test(timestamp) || !Number.isSafeInteger(seconds) ||
    Math.abs(Math.floor(now / 1000) - seconds) > 300) {
    return json({ message: "Unauthorized" }, 401);
  }
  const expected = createHmac("sha256", signingSecret).update(timestamp + ".").update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(matches[1], "hex"))) {
    return json({ message: "Unauthorized" }, 401);
  }

  let envelope;
  try { envelope = JSON.parse(rawBody.toString("utf8")); }
  catch { return json({ message: "Invalid Bot Gateway payload" }, 400); }
  const action = headers.get("x-gateway-action");
  if (action === "ping" && envelope?.version === 1 && envelope.type === "ping") {
    return json({ ok: true, name: "RNGdle", description: "每日 RNGdle 结果通知", manifest: MANIFEST });
  }
  if (action !== "event" || envelope?.version !== 1 || !envelope.deliveryId ||
    envelope.deliveryId !== headers.get("x-gateway-delivery-id")) {
    return json({ message: "Invalid Bot Gateway payload" }, 400);
  }
  const command = privateChatCommand(envelope);
  if (!command) return new Response(null, { status: 204, headers: NO_STORE });
  const text = await handleCommand(command);
  return json({ action: "reply", messages: [{ type: "text", text }] });
}

function boundedId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && id === id.trim();
}

function privateChatCommand({ bot, event, reply, timestamp }) {
  const name = event?.command?.name;
  if (event?.type !== "message.created" || event.scene !== "c2c" || reply?.canReply === false ||
    !["bind", "unbind"].includes(name) || !["qq", "telegram"].includes(bot?.platform) ||
    !boundedId(bot.id) || bot.id === "." || bot.id === ".." ||
    !boundedId(event.sender?.id) || !boundedId(event.conversation?.id)) return null;
  const eventAt = Date.parse(timestamp);
  if (!Number.isFinite(eventAt)) return null;
  const { id: botId, platform } = bot;
  const { id: targetId, threadId } = event.conversation;
  const { args } = event.command;
  return {
    name, code: Array.isArray(args) && args.length === 1 ? args[0] : null, eventAt,
    recipient: {
      id: sha256(JSON.stringify([platform, botId, targetId])),
      botId, platform, targetId, senderId: event.sender.id,
      ...(platform === "telegram" && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}),
    },
  };
}

function formatInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString("en-US") : String(value ?? "-");
}

function truncateText(value, limit) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const chars = Array.from(trimmed);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : trimmed;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeMarkdown(value) {
  return String(value).replace(/([\\*_`~[\]<>#])/g, "\\$1");
}

function resolveRarity(result) {
  const raw = normalizeRarity(result.rarity);
  return raw !== "unknown" ? raw : cardRarity(result.earnedEp);
}

function normalizedBadges(result) {
  if (!Array.isArray(result.badges)) return [];
  return result.badges
    .filter((badge) => badge && typeof badge === "object")
    .map((badge) => ({
      label: truncateText(String(badge.label ?? badge.id ?? "Unknown badge"), MAX_LABEL_CHARS),
      emoji: typeof badge.emoji === "string" ? truncateText(badge.emoji, 12) : "",
      score: Number.isFinite(Number(badge.score)) ? Number(badge.score) : 0,
      isNew: badge.isNew === true,
      isScoring: badge.isScoring !== false,
    }));
}

function remainingScoringEp(badges) {
  return badges.reduce((sum, badge) => sum + (badge.isScoring ? badge.score : 0), 0);
}

function achievementsSummary(achievements) {
  if (!achievements || typeof achievements !== "object") return null;
  const poetry = achievements.poetry && typeof achievements.poetry === "object" ? achievements.poetry : null;
  const total = poetry && Number.isFinite(Number(poetry.total)) ? Number(poetry.total) : null;
  const currentRun = poetry && Number.isFinite(Number(poetry.currentRun)) ? Number(poetry.currentRun) : null;
  const bestRun = poetry && Number.isFinite(Number(poetry.bestRun)) ? Number(poetry.bestRun) : null;
  const unlocked = Array.isArray(achievements.newlyUnlocked)
    ? achievements.newlyUnlocked
      .filter((item) => item && typeof item.name === "string" && item.name.trim())
      .map((item) => truncateText(item.name, MAX_LABEL_CHARS))
    : [];
  if (total === null && currentRun === null && unlocked.length === 0) return null;
  return { total, currentRun, bestRun, unlocked };
}

export function botReportText(date, result, { achievements = null } = {}) {
  const rarity = resolveRarity(result);
  const badges = normalizedBadges(result);
  const poem = truncateText(result.poem, MAX_POEM_CHARS);
  const summary = achievementsSummary(achievements);
  const lines = [
    `RNGdle 日报 · ${date} UTC`,
    `号码 ${result.number} · ${rarityLabel(rarity)} · +${formatInt(result.earnedEp)} EP`,
    ...(result.totalEp != null && Number.isFinite(Number(result.totalEp)) ? [`累计 ${formatInt(result.totalEp)} EP`] : []),
    ...(poem ? ["", poem] : []),
  ];
  if (badges.length > 0) {
    const top = badges.slice(0, MAX_QQ_BADGES);
    const rest = badges.slice(MAX_QQ_BADGES);
    lines.push("", `徽章（${badges.length}）`);
    for (const badge of top) {
      lines.push(
        `- ${badge.emoji ? `${badge.emoji} ` : ""}${badge.label}${badge.isNew ? " [NEW]" : ""} · +${formatInt(badge.score)} EP${badge.isScoring ? "" : "（不计分）"}`,
      );
    }
    if (rest.length > 0) {
      const restEp = remainingScoringEp(rest);
      lines.push(`- 其余 ${rest.length} 枚徽章${restEp > 0 ? `（计分 +${formatInt(restEp)} EP）` : ""}`);
    }
  }
  if (summary) {
    lines.push("");
    if (summary.total !== null) {
      const streak = summary.currentRun !== null
        ? ` · 连续 ${formatInt(summary.currentRun)} 天${summary.bestRun !== null ? `（最高 ${formatInt(summary.bestRun)} 天）` : ""}`
        : "";
      lines.push(`写诗 ${formatInt(summary.total)} 篇${streak}`);
    }
    if (summary.unlocked.length > 0) {
      const shown = summary.unlocked.slice(0, MAX_UNLOCKED_ITEMS).join("、");
      lines.push(`今日新解锁成就（${summary.unlocked.length}）：${shown}${summary.unlocked.length > MAX_UNLOCKED_ITEMS ? " 等" : ""}`);
    }
  }
  return lines.join("\n").slice(0, 1800);
}

export function formatQqMarkdownReport(date, result, { achievements = null } = {}) {
  const rarity = resolveRarity(result);
  const emoji = RARITY_EMOJI[rarity] ?? RARITY_EMOJI.unknown;
  const badges = normalizedBadges(result);
  const poem = truncateText(result.poem, MAX_POEM_CHARS);
  const summary = achievementsSummary(achievements);
  const totalPart = result.totalEp != null && Number.isFinite(Number(result.totalEp))
    ? ` ｜ 累计 \`${formatInt(result.totalEp)} EP\``
    : "";
  const lines = [
    `### 🎲 RNGdle 日报 · ${escapeMarkdown(date)} UTC`,
    "",
    `**${escapeMarkdown(result.number)}** · ${emoji} **${escapeMarkdown(rarityLabel(rarity))}**`,
    `当日 **+${formatInt(result.earnedEp)} EP**${totalPart}`,
  ];
  if (poem) {
    lines.push("", ...poem.split(/\r?\n/).map((line) => (line.trim() ? `> *${escapeMarkdown(line)}*` : ">")));
  }
  if (badges.length > 0) {
    const top = badges.slice(0, MAX_QQ_BADGES);
    const rest = badges.slice(MAX_QQ_BADGES);
    lines.push("", "---", `**徽章明细（${badges.length}）**`);
    for (const badge of top) {
      const prefix = badge.emoji ? `${escapeMarkdown(badge.emoji)} ` : "";
      const newTag = badge.isNew ? " `NEW`" : "";
      const nonScoring = badge.isScoring ? "" : "（不计分）";
      lines.push(`- ${prefix}**${escapeMarkdown(badge.label)}**${newTag} · +${formatInt(badge.score)} EP${nonScoring}`);
    }
    if (rest.length > 0) {
      const restEp = remainingScoringEp(rest);
      lines.push(`- 其余 ${rest.length} 枚徽章${restEp > 0 ? `（计分 +${formatInt(restEp)} EP）` : ""}`);
    }
  }
  if (summary) {
    lines.push("", "---");
    if (summary.total !== null) {
      const streak = summary.currentRun !== null
        ? ` · 连续 **${formatInt(summary.currentRun)}** 天${summary.bestRun !== null ? `（最高 ${formatInt(summary.bestRun)} 天）` : ""}`
        : "";
      lines.push(`✍️ 写诗 **${formatInt(summary.total)}** 篇${streak}`);
    }
    if (summary.unlocked.length > 0) {
      const shown = summary.unlocked.slice(0, MAX_UNLOCKED_ITEMS).map(escapeMarkdown).join("、");
      lines.push(`🏆 今日新解锁成就（${summary.unlocked.length}）：${shown}${summary.unlocked.length > MAX_UNLOCKED_ITEMS ? " 等" : ""}`);
    }
  }
  return { type: "text", format: "markdown", text: lines.join("\n") };
}

export function formatTelegramHtmlReport(date, result, { achievements = null, baseUrl = DEFAULT_RNGDLE_BASE_URL } = {}) {
  const rarity = resolveRarity(result);
  const emoji = RARITY_EMOJI[rarity] ?? RARITY_EMOJI.unknown;
  const badges = normalizedBadges(result);
  const poem = truncateText(result.poem, MAX_POEM_CHARS);
  const summary = achievementsSummary(achievements);
  const totalPart = result.totalEp != null && Number.isFinite(Number(result.totalEp))
    ? ` ｜ 累计 <code>${formatInt(result.totalEp)} EP</code>`
    : "";
  const lines = [
    `<b>🎲 RNGdle 日报 · ${escapeHtml(date)} UTC</b>`,
    "",
    `<code>${escapeHtml(result.number)}</code> · ${emoji} <b>${escapeHtml(rarityLabel(rarity))}</b>`,
    `当日 <b>+${formatInt(result.earnedEp)} EP</b>${totalPart}`,
  ];
  if (poem) {
    lines.push("", `<blockquote><i>${escapeHtml(poem)}</i></blockquote>`);
  }
  if (badges.length > 0) {
    const shown = badges.slice(0, MAX_TG_BADGES);
    const rest = badges.slice(MAX_TG_BADGES);
    const badgeLines = shown.map((badge) => {
      const prefix = badge.emoji ? `${escapeHtml(badge.emoji)} ` : "";
      const newTag = badge.isNew ? " <code>NEW</code>" : "";
      const nonScoring = badge.isScoring ? "" : " <i>(不计分)</i>";
      return `${prefix}<b>${escapeHtml(badge.label)}</b>${newTag} · +${formatInt(badge.score)} EP${nonScoring}`;
    });
    if (rest.length > 0) {
      const restEp = remainingScoringEp(rest);
      badgeLines.push(`其余 ${rest.length} 枚徽章${restEp > 0 ? `（计分 +${formatInt(restEp)} EP）` : ""}`);
    }
    const openTag = badges.length > 3 ? "<blockquote expandable>" : "<blockquote>";
    lines.push("", `<b>徽章明细（${badges.length}）</b>`, `${openTag}${badgeLines.join("\n")}</blockquote>`);
  }
  if (summary) {
    lines.push("");
    if (summary.total !== null) {
      const streak = summary.currentRun !== null
        ? ` · 连续 <b>${formatInt(summary.currentRun)}</b> 天${summary.bestRun !== null ? `（最高 ${formatInt(summary.bestRun)} 天）` : ""}`
        : "";
      lines.push(`✍️ 写诗 <b>${formatInt(summary.total)}</b> 篇${streak}`);
    }
    if (summary.unlocked.length > 0) {
      const shown = summary.unlocked.slice(0, MAX_UNLOCKED_ITEMS).map(escapeHtml).join("、");
      lines.push(`🏆 今日新解锁成就（${summary.unlocked.length}）：${shown}${summary.unlocked.length > MAX_UNLOCKED_ITEMS ? " 等" : ""}`);
    }
  }
  const safeBase = typeof baseUrl === "string" && isRngdleUrl(baseUrl, DEFAULT_RNGDLE_BASE_URL)
    ? baseUrl.replace(/\/+$/, "")
    : DEFAULT_RNGDLE_BASE_URL;
  const links = [`<a href="${escapeHtml(safeBase)}">打开 RNGdle</a>`];
  if (typeof achievements?.profileUrl === "string" && isRngdleUrl(achievements.profileUrl, safeBase)) {
    links.push(`<a href="${escapeHtml(achievements.profileUrl)}">成就墙</a>`);
  }
  lines.push("", links.join(" · "));
  return {
    type: "text",
    text: lines.join("\n"),
    extraBody: { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
  };
}

export function buildBotReport(date, result, options = {}) {
  return {
    text: botReportText(date, result, options),
    messages: {
      qq: formatQqMarkdownReport(date, result, options),
      telegram: formatTelegramHtmlReport(date, result, options),
    },
  };
}

function outboundMessage(daily, platform, forcePlain = false) {
  if (!forcePlain && daily.messages?.[platform]) return daily.messages[platform];
  return { type: "text", text: daily.text };
}

async function postResult(config, recipient, date, message, keySuffix, fetcher, now, idempotencySuffix = "") {
  const url = `${config.origin}/v1/bots/${encodeURIComponent(recipient.botId)}/messages`;
  let init;
  // Serialize and construct the Request before dispatching so local parameter
  // bugs never leave a dangling timer and are never mislabeled as ambiguous.
  try {
    init = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `rngdle:${date}:${recipient.id}${keySuffix}${idempotencySuffix}`.slice(0, 120),
      },
      body: JSON.stringify({
        scene: "c2c",
        targetId: recipient.targetId,
        threadId: recipient.threadId,
        message,
      }),
      redirect: "manual",
    };
    new Request(url, init);
  } catch (error) {
    // Header-validation errors can quote the full Authorization value (including
    // apiToken). Never persist raw error.message here — use safe classification only.
    return { status: "failed", error: `Local request preparation failed (${alertErrorSummary(error)})` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const response = await fetcher(url, { ...init, signal: controller.signal });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true) return { status: "sent" };
    if (response.status === 409 && body?.code === "IDEMPOTENCY_CONFLICT") {
      return { status: "rejected", httpStatus: response.status, conflict: true };
    }
    if (response.status === 503 && body?.code === "DELIVERY_RETRYABLE" &&
      body.deliveryState === "rejected" && body.retryable === true) {
      const seconds = Number(body.retryAfter);
      return { status: "retry", after: now() + Math.max(60, seconds || 0) * 1000 };
    }
    if (body?.deliveryState === "rejected" || (response.status >= 400 && response.status < 500)) {
      const platformCode = Number(body?.platformCode);
      return {
        status: "rejected",
        httpStatus: response.status,
        ...(Number.isFinite(platformCode) ? { platformCode } : {}),
        ...(typeof body?.deliveryState === "string" ? { deliveryState: body.deliveryState } : {}),
      };
    }
    if (response.status >= 500) {
      const code = typeof body?.code === "string" && /^[A-Z0-9_]{1,50}$/.test(body.code) ? body.code : null;
      return { status: "unknown", httpStatus: response.status, error: code ? `HTTP ${response.status} (${code})` : `HTTP ${response.status}` };
    }
    return { status: "rejected", httpStatus: response.status };
  } catch (error) {
    // Once dispatched, a disconnected request can still have reached the platform.
    return { status: "unknown", error: alertErrorSummary(error) };
  } finally {
    clearTimeout(timer);
  }
}

function persistableOutcome(outcome, plain) {
  if (outcome.status === "sent") return { status: "sent" };
  if (outcome.status === "retry") {
    return {
      status: "retry",
      after: outcome.after,
      ...(plain ? { plain: true } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  }
  if (outcome.status === "rejected") return { status: "rejected", httpStatus: outcome.httpStatus };
  if (outcome.status === "failed") return { status: "failed", ...(outcome.error ? { error: outcome.error } : {}) };
  return { status: "unknown", ...(outcome.httpStatus ? { httpStatus: outcome.httpStatus } : {}), ...(outcome.error ? { error: outcome.error } : {}) };
}

export class BotNotifications {
  #sending = new Set();

  constructor(storage, { fetcher = fetch, now = Date.now } = {}) {
    this.storage = storage;
    this.kv = storage.kv;
    this.fetcher = fetcher;
    this.now = now;
  }

  bindings(date = utcDate(new Date(this.now()))) {
    const daily = this.#dayDelivery(date);
    const bindings = this.kv.get(BINDINGS_KEY) ?? [];
    return bindings.map(({ id, platform, botId, targetId, boundAt }) => ({
      id, platform, botId, target: targetId.slice(-6), boundAt,
      inFlight: this.#sending.has(id),
      delivery: daily?.entries[id] ? {
        date: daily.date,
        status: daily.entries[id].status,
        ...(daily.entries[id].httpStatus ? { httpStatus: daily.entries[id].httpStatus } : {}),
      } : null,
    }));
  }

  #dayDelivery(date) {
    return normalizeDeliveryMap(this.kv.get(DELIVERY_KEY))[date] ?? null;
  }

  #saveDayDelivery(daily) {
    const map = normalizeDeliveryMap(this.kv.get(DELIVERY_KEY));
    map[daily.date] = daily;
    this.kv.put(DELIVERY_KEY, pruneDeliveryMap({ ...map }));
  }

  // Write one recipient's receipt onto the latest persisted state for `date`
  // rather than overwriting the whole day from a caller-held snapshot (which
  // may predate earlier recipients in a multi-recipient loop completing).
  #saveDeliveryEntry(date, recipientId, entry, seed) {
    const map = normalizeDeliveryMap(this.kv.get(DELIVERY_KEY));
    const current = map[date];
    const base = current && current.entries && typeof current.entries === "object"
      ? current
      : { ...(seed ?? {}), entries: {} };
    map[date] = { ...base, date, entries: { ...(base.entries ?? {}), [recipientId]: entry } };
    this.kv.put(DELIVERY_KEY, pruneDeliveryMap({ ...map }));
  }

  // Read-only snapshot for the Control Overview card. Never exposes credentials
  // or target identifiers. `days[date]` aligns index-for-index with `bindings`.
  overviewSnapshot() {
    const list = this.bindings();
    const map = normalizeDeliveryMap(this.kv.get(DELIVERY_KEY));
    const byPlatform = { qq: 0, telegram: 0 };
    for (const b of list) byPlatform[b.platform] = (byPlatform[b.platform] ?? 0) + 1;
    const days = {};
    for (const [date, daily] of Object.entries(map)) {
      days[date] = list.map(({ id }) => {
        const entry = daily?.entries?.[id];
        if (!entry) return null;
        return {
          status: entry.status,
          ...(Number.isFinite(entry.after) ? { after: entry.after } : {}),
          ...(entry.httpStatus ? { httpStatus: entry.httpStatus } : {}),
        };
      });
    }
    return {
      boundCount: list.length,
      byPlatform,
      bindings: list.map(({ platform, boundAt, inFlight }) => ({ platform, boundAt, inFlight })),
      days,
    };
  }

  settings() {
    const expiresAt = this.kv.get(LINK_KEY)?.expiresAt;
    return { bindings: this.bindings(), codeExpiresAt: expiresAt > this.now() ? expiresAt : null };
  }

  issueCode() {
    const code = randomBytes(16).toString("base64url");
    const expiresAt = this.now() + CODE_TTL_MS;
    this.kv.put(LINK_KEY, { digest: sha256(code), expiresAt });
    return { code, expiresAt };
  }

  revoke(id) {
    this.kv.put(BINDINGS_KEY, (this.kv.get(BINDINGS_KEY) ?? []).filter((binding) => binding.id !== id));
  }

  command({ name, code, recipient, eventAt }) {
    const bindings = this.kv.get(BINDINGS_KEY) ?? [];
    const current = bindings.find((binding) => binding.id === recipient.id);
    if (name === "unbind") {
      if (!current) return "此私聊没有订阅 RNGdle 日报。";
      if (current.senderId !== recipient.senderId || eventAt < current.boundEventAt) {
        return "无法取消订阅，请重新发送 /rngdle unbind。";
      }
      this.revoke(recipient.id);
      return "此私聊已取消订阅 RNGdle 日报。";
    }
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(code)) {
      return "请在 RNGdle 控制台生成绑定码，再发送 /rngdle bind <绑定码>。";
    }
    const now = this.now();
    const pending = this.kv.get(LINK_KEY);
    if (!pending || pending.expiresAt <= now || sha256(code) !== pending.digest) {
      return "绑定码无效、已使用或已过期。请在控制台重新生成。";
    }
    if (!current && bindings.length >= MAX_RECIPIENTS) {
      return "通知接收人已达上限，请先在控制台移除一个绑定。";
    }
    this.storage.transactionSync(() => {
      this.kv.put(BINDINGS_KEY, [
        ...bindings.filter((binding) => binding.id !== recipient.id),
        { ...recipient, boundAt: now, boundEventAt: eventAt },
      ]);
      this.kv.delete(LINK_KEY);
    });
    return "绑定成功。从下一次 RNGdle roll 开始，日报会自动发到此私聊。发送 /rngdle unbind 可取消。";
  }

  async #deliverOne(config, date, recipient, daily, report, readReport, existing, emit, idempotencySuffix = "") {
    const usePlain = existing?.plain === true;
    const message = outboundMessage(daily, recipient.platform, usePlain);
    const keySuffix = usePlain ? ":plain" : "";

    // Claim before fetch and track in-flight per instance so overlapping alarm
    // and manual resend calls never dispatch concurrently to the same chat.
    this.#saveDeliveryEntry(date, recipient.id, { status: "unknown" }, daily);
    this.#sending.add(recipient.id);
    try {
      let outcome = await postResult(config, recipient, date, message, keySuffix, this.fetcher, this.now, idempotencySuffix);
      // A changed payload on a previously used key conflicts at the gateway;
      // retry once with a fresh manual key (only in manual mode).
      if (outcome.conflict && idempotencySuffix) {
        idempotencySuffix = `:m${this.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
        outcome = await postResult(config, recipient, date, message, keySuffix, this.fetcher, this.now, idempotencySuffix);
      }
      let finalPlain = usePlain;

      // If QQ explicitly rejected native Markdown before delivery (syntax or
      // platform policy, not recipient/quota refusal), fall back once to plain
      // text with a distinct Idempotency-Key.
      const canFallbackPlain = !usePlain && recipient.platform === "qq" && message.format === "markdown" &&
        outcome.status === "rejected" && (outcome.deliveryState === "rejected" || outcome.httpStatus === 400) &&
        !QQ_TERMINAL_RECIPIENT_CODES.has(outcome.platformCode) && Boolean(daily.text);
      if (canFallbackPlain && await readReport() && (usePlain === false) &&
          (this.kv.get(BINDINGS_KEY) ?? []).some((binding) => binding.id === recipient.id && binding.boundAt === recipient.boundAt)) {
        await emit("warn", "Bot Gateway rejected QQ markdown; falling back to plain text", {
          date, platform: recipient.platform, httpStatus: outcome.httpStatus, platformCode: outcome.platformCode ?? null,
        });
        finalPlain = true;
        outcome = await postResult(config, recipient, date, { type: "text", text: daily.text }, ":plain", this.fetcher, this.now, idempotencySuffix);
      }

      this.#saveDeliveryEntry(date, recipient.id, persistableOutcome(outcome, finalPlain), daily);
      if (outcome.status === "sent") {
        await emit("info", "Bot Gateway daily report sent", {
          date, platform: recipient.platform, format: finalPlain ? "plain" : recipient.platform === "qq" ? "markdown" : "html",
        });
      } else if (outcome.status === "retry") {
        await emit("warn", "Bot Gateway daily result delivery will retry", {
          date, platform: recipient.platform, nextRetryAt: new Date(outcome.after).toISOString(),
        });
      } else if (outcome.status === "rejected") {
        await emit("warn", "Bot Gateway daily result delivery was rejected", {
          date, platform: recipient.platform, httpStatus: outcome.httpStatus,
        });
      } else if (outcome.status === "failed") {
        await emit("error", "Bot Gateway daily result delivery failed", {
          date, platform: recipient.platform, ...(outcome.httpStatus ? { httpStatus: outcome.httpStatus } : {}), error: outcome.error ?? null,
        });
      } else {
        await emit("warn", "Bot Gateway daily result delivery was not confirmed", {
          date, platform: recipient.platform, httpStatus: outcome.httpStatus ?? null, error: outcome.error ?? null,
        });
      }
      return outcome;
    } finally {
      this.#sending.delete(recipient.id);
    }
  }

  async publish(config, date, readReport, { onProgress } = {}) {
    const emit = async (level, message, fields) => {
      log(level, message, fields);
      if (onProgress) await onProgress();
    };
    const recent = this.#dayDelivery(date);
    let rolledAt = recent?.rolledAt;
    const candidates = (this.kv.get(BINDINGS_KEY) ?? []).filter(
      ({ id }) => due(recent?.entries?.[id], this.now()),
    );
    for (const { id } of candidates) {
      if (this.#sending.has(id)) continue;
      let report;
      try {
        report = await readReport();
      } catch (error) {
        await emit("error", "Bot Gateway report preparation failed", { date, error: alertErrorSummary(error) });
        break;
      }
      if (!report || utcDate(new Date(this.now())) !== date) return null;
      rolledAt = report.rolledAt;
      const recipient = (this.kv.get(BINDINGS_KEY) ?? []).find((binding) => binding.id === id);
      if (!recipient || recipient.boundAt > rolledAt || this.#sending.has(id)) continue;
      let daily = this.#dayDelivery(date);
      if (!daily) {
        daily = {
          date,
          rolledAt,
          text: report.text,
          ...(report.messages ? { messages: report.messages } : {}),
          entries: {},
        };
      }
      const existing = daily.entries[id];
      if (!due(existing, this.now()) || this.#sending.has(id)) continue;
      await this.#deliverOne(config, date, recipient, daily, report, readReport, existing, emit);
    }
    const daily = this.#dayDelivery(date);
    if (!daily) return null;
    const retries = (this.kv.get(BINDINGS_KEY) ?? [])
      .filter(({ boundAt }) => rolledAt === undefined || boundAt <= rolledAt)
      .map(({ id }) => daily.entries[id])
      .filter((entry) => entry?.status === "retry" && Number.isFinite(entry.after));
    return retries.length ? Math.min(...retries.map(({ after }) => after)) : null;
  }

  // Operator-triggered resend from Control Overview. Sends to all currently
  // bound chats for `date` (even if bound after roll, paused, or in `unknown`).
  // Always uses a fresh `:m...` idempotency key: the gateway caches 502/unknown
  // responses too, so reusing an old key would return the cached failure without
  // sending. Concurrent clicks are serialized by the in-flight #sending set.
  async publishManual(config, date, readReport, { onProgress } = {}) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { state: "invalid_date" };
    const emit = async (level, message, fields) => {
      log(level, message, { ...fields, manual: true });
      if (onProgress) await onProgress();
    };
    const bound = this.kv.get(BINDINGS_KEY) ?? [];
    if (!bound.length) return { state: "no_bindings", sent: 0, failed: 0 };

    let report;
    try {
      report = await readReport();
    } catch (error) {
      await emit("error", "Bot Gateway report preparation failed", { date, error: alertErrorSummary(error) });
      return { state: "unavailable", sent: 0, failed: 0 };
    }
    if (!report) return { state: "unavailable", sent: 0, failed: 0 };

    const cached = this.#dayDelivery(date);
    // Keep the day's original report payload when one exists so manual resends
    // match automatic receipts (and reuse the same content shape).
    const daily = cached?.text
      ? cached
      : {
          date,
          rolledAt: report.rolledAt ?? this.now(),
          text: report.text,
          ...(report.messages ? { messages: report.messages } : {}),
          entries: {},
        };
    const outcomes = [];
    let attempted = 0;
    let skippedBusy = 0;
    for (const { id } of bound) {
      if (this.#sending.has(id)) { skippedBusy++; continue; }
      const recipient = (this.kv.get(BINDINGS_KEY) ?? []).find((b) => b.id === id);
      if (!recipient) continue;
      const existing = this.#dayDelivery(date)?.entries?.[id];
      const suffix = `:m${this.now().toString(36)}${attempted}${Math.floor(Math.random() * 1e6).toString(36)}`;
      attempted++;
      outcomes.push(await this.#deliverOne(config, date, recipient, daily, report, readReport, existing, emit, suffix));
    }
    if (attempted === 0 && skippedBusy > 0) return { state: "busy", sent: 0, failed: 0 };
    const counts = { sent: 0, retry: 0, rejected: 0, failed: 0, unknown: 0 };
    for (const o of outcomes) counts[o.status] = (counts[o.status] ?? 0) + 1;
    const state = counts.sent > 0 && counts.failed + counts.unknown + counts.rejected + counts.retry === 0
      ? "sent"
      : counts.sent > 0 ? "partial" : "failed";
    return { state, ...counts, skippedBusy };
  }
}
