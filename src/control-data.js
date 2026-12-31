import { cardRarity } from "./rarity.js";
import { emailConfigured, hasResultEmailReceipt } from "./mail.js";
import { resultEmailLeaseUntil } from "./cloud/email-notifications.js";
import { isCompletedDay, utcDate, workflowRetryAt } from "./schedule.js";

export function newestDay(state, predicate = () => true) {
  const date = Object.keys(state.days)
    .sort()
    .reverse()
    .find((candidate) => predicate(state.days[candidate]));
  return date ? { date, day: state.days[date] } : null;
}

function maskEmail(address) {
  if (typeof address !== "string" || !address.includes("@")) return null;
  const [local, domain] = address.split("@");
  if (local.length <= 4) return `${local[0] ?? "*"}***@${domain}`;
  return `${local.slice(0, 3)}***${local.slice(-3)}@${domain}`;
}

function summarizeResult(date, result) {
  if (!result) return null;
  return {
    date,
    number: result.number,
    earnedEp: result.earnedEp,
    totalEp: result.totalEp,
    rarity: result.rarity ?? cardRarity(result.earnedEp),
    badges: Array.isArray(result.badges) ? result.badges : [],
    poem: result.poem ?? null,
  };
}

function emailState(day, date, mail, now) {
  if (day.status === "delivery_unknown" || day.deliveryState === "unknown") return "delivery_unknown";
  if (day.deliveryState === "sending") return resultEmailLeaseUntil(day) > now.getTime() ? "sending" : "delivery_unknown";
  if (hasResultEmailReceipt(day)) return "sent";
  const today = utcDate(now);
  if (date !== today) return "not_sent";
  if (!mail.enabled) return "disabled";
  if (!mail.configured) return "unconfigured";
  if (day.nextEmailRetryAt?.slice(0, 10) === today) return "retry";
  return "pending";
}

function summarizeEmail(day, date, mail, now) {
  const state = emailState(day, date, mail, now);
  return {
    emailState: state,
    emailSent: hasResultEmailReceipt(day),
    emailSentAt: day.emailSentAt ?? null,
    emailAttempts: day.emailAttempts ?? 0,
    nextEmailRetryAt: state === "retry" ? day.nextEmailRetryAt : null,
    deliveryUnknownAt: day.deliveryUnknownAt ?? null,
  };
}

function botStateFromEntries(entries, { enabled, today, date }) {
  if (entries.some((item) => item.inFlight)) return "sending";
  const statuses = entries.map((item) => item.entry?.status ?? null);
  if (statuses.includes("unknown")) return "unknown";
  if (statuses.includes("retry")) return "retry";
  if (statuses.includes("failed") || statuses.includes("rejected")) return "failed";
  const sentCount = statuses.filter((status) => status === "sent").length;
  const noneYet = statuses.every((status) => status === null);
  if (sentCount === statuses.length && statuses.length > 0) return "sent";
  if (sentCount > 0) return "partial";
  if (date !== today) return "not_sent";
  if (!enabled) return "disabled";
  return noneYet ? "pending" : "pending";
}

function summarizeBotPlatform(entries, platform, context) {
  const list = entries.filter((entry) => entry.platform === platform);
  if (!list.length) return null;
  const nextAfter = Math.min(
    ...list.filter((item) => item.entry?.status === "retry" && Number.isFinite(item.entry.after)).map((item) => item.entry.after),
  );
  return {
    state: botStateFromEntries(list, context),
    count: list.length,
    sentCount: list.filter((item) => item.entry?.status === "sent").length,
    nextRetryAt: Number.isFinite(nextAfter) ? new Date(nextAfter).toISOString() : null,
  };
}

function summarizeBotDelivery(date, day, bot, now) {
  if (!bot.configured) return { state: "unconfigured", sentCount: 0, totalCount: bot.boundCount, nextRetryAt: null, platforms: {} };
  if (bot.unavailable) return { state: "unknown_store", sentCount: 0, totalCount: bot.boundCount, nextRetryAt: null, platforms: {} };
  if (!day.result || !isCompletedDay(day)) return { state: "no_result", sentCount: 0, totalCount: bot.boundCount, nextRetryAt: null, platforms: {} };
  if (bot.boundCount === 0) return { state: "no_bindings", sentCount: 0, totalCount: 0, nextRetryAt: null, platforms: {} };
  const rolledAt = Date.parse(day.rolledAt ?? "") || 0;
  const snapshotDateMatch = bot.deliveryDate === date;
  const recipients = bot.bindings.map((binding) => {
    const entry = snapshotDateMatch ? binding.delivery : null;
    const boundAfterRoll = rolledAt > 0 && binding.boundAt > rolledAt;
    return { platform: binding.platform, entry, inFlight: Boolean(binding.inFlight), skippedRebound: !entry && boundAfterRoll };
  }).filter((item) => !item.skippedRebound);
  if (!recipients.length) {
    const context = { enabled: bot.enabled, today: utcDate(now), date };
    return { state: botStateFromEntries([], context), sentCount: 0, totalCount: 0, nextRetryAt: null, platforms: {} };
  }
  const context = { enabled: bot.enabled, today: utcDate(now), date };
  const platforms = {};
  for (const platform of ["qq", "telegram"]) {
    const summary = summarizeBotPlatform(recipients, platform, context);
    if (summary) platforms[platform] = summary;
  }
  return {
    state: botStateFromEntries(recipients, context),
    sentCount: recipients.filter((r) => r.entry?.status === "sent").length,
    totalCount: recipients.length,
    nextRetryAt: Object.values(platforms).reduce((min, p) => p.nextRetryAt && (!min || p.nextRetryAt < min) ? p.nextRetryAt : min, null),
    platforms,
  };
}

function summarizeDay(date, day, mail, bot, now) {
  const result = summarizeResult(date, day.result);
  return {
    date,
    status: isCompletedDay(day) ? "success" : day.status,
    ...summarizeEmail(day, date, mail, now),
    botDelivery: summarizeBotDelivery(date, day, bot, now),
    poemModel: day.poemModel ?? null,
    result,
    achievements: result ? day.achievements ?? null : null,
  };
}

export function overviewPayload(config, status, state, social = null, now = new Date(), botOptions = {}) {
  const latest = newestDay(state);
  const latestResult = newestDay(state, (day) => Boolean(day.result));
  const today = utcDate(now);
  const mail = { from: config.mail.from, to: [...config.mail.to], enabled: config.notifications?.emailEnabled ?? true,
    configured: emailConfigured(config) };
  const snap = botOptions.botSnapshot ?? null;
  const bot = {
    enabled: config.notifications?.botEnabled ?? true,
    configured: Boolean(botOptions.botConfigured),
    unavailable: Boolean(snap?.unavailable),
    boundCount: snap?.boundCount ?? 0,
    byPlatform: snap?.byPlatform ?? { qq: 0, telegram: 0 },
    deliveryDate: snap?.date ?? null,
    bindings: Array.isArray(snap?.bindings) ? snap.bindings : [],
  };
  const history = Object.keys(state.days)
    .sort()
    .reverse()
    .slice(0, 14)
    .map((date) => summarizeDay(date, state.days[date], mail, bot, now));
  const likesConfig = config.likes ?? {};
  const resultSummary = latestResult ? summarizeResult(latestResult.date, latestResult.day.result) : null;
  if (resultSummary) Object.assign(resultSummary, summarizeEmail(latestResult.day, latestResult.date, mail, now), { botDelivery: summarizeBotDelivery(latestResult.date, latestResult.day, bot, now) });
  if (resultSummary && latestResult.day.poemModel) {
    resultSummary.poemModel = latestResult.day.poemModel;
  }

  return {
    status,
    generatedAt: now.toISOString(),
    schedule: {
      timezone: config.timezone,
      time: config.schedule.time,
      poemEnabled: config.poem?.enabled ?? false,
      likesEnabled: likesConfig.enabled ?? false,
    },
    rngdle: { email: config.rngdle.email, baseUrl: config.rngdle.baseUrl },
    inboundAuth: {
      configured: Boolean(config.inboundAuth?.to),
      maskedTo: maskEmail(config.inboundAuth?.to),
      allowedFrom: config.inboundAuth?.from ?? config.rngdle.email,
    },
    mail,
    bot: {
      enabled: bot.enabled,
      configured: bot.configured,
      unavailable: bot.unavailable,
      boundCount: bot.boundCount,
      byPlatform: bot.byPlatform,
    },
    latest: latest
      ? {
          date: latest.date,
          status: isCompletedDay(latest.day) ? "success" : latest.day.status,
          attempts: latest.day.attempts ?? 0,
          poemAttempts: latest.day.poemAttempts ?? 0,
          nextPoemRetryAt: latest.day.nextPoemRetryAt ?? null,
          nextRngdleRetryAt: latest.day.nextRngdleRetryAt ?? null,
          nextRetryAt: workflowRetryAt(latest.day) ?? null,
          rolledAt: latest.day.rolledAt ?? null,
          poemSubmittedAt: latest.day.poemSubmittedAt ?? null,
          poemModel: latest.day.poemModel ?? null,
          hasPoem: Boolean(latest.day.result?.poem),
          hasPoemDraft: Boolean(latest.day.poemDraft),
          lastError: isCompletedDay(latest.day) ? null : latest.day.lastError ?? null,
          ...summarizeEmail(latest.day, latest.date, mail, now),
          botDelivery: summarizeBotDelivery(latest.date, latest.day, bot, now),
        }
      : null,
    result: resultSummary,
    achievements: latestResult ? latestResult.day.achievements ?? null : null,
    history,
    likes: {
      enabled: likesConfig.enabled ?? false,
      maxPerDay: likesConfig.maxPerDay ?? 10,
      todayCount: social?.actionsByDate?.[today] ?? 0,
      lastCheckedAt: social?.lastCheckedAt ?? null,
      lastActor: social?.lastActor ?? null,
      baselineCompleted: Boolean(social?.baselineCompleted),
      lastError: social?.lastError ?? null,
    },
  };
}
