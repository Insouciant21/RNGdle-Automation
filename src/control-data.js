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

function summarizeDay(date, day, mail, now) {
  const result = summarizeResult(date, day.result);
  return {
    date,
    status: isCompletedDay(day) ? "success" : day.status,
    ...summarizeEmail(day, date, mail, now),
    poemModel: day.poemModel ?? null,
    result,
    achievements: result ? day.achievements ?? null : null,
  };
}

export function overviewPayload(config, status, state, social = null, now = new Date()) {
  const latest = newestDay(state);
  const latestResult = newestDay(state, (day) => Boolean(day.result));
  const today = utcDate(now);
  const mail = { from: config.mail.from, to: [...config.mail.to], enabled: config.notifications?.emailEnabled ?? true,
    configured: emailConfigured(config) };
  const history = Object.keys(state.days)
    .sort()
    .reverse()
    .slice(0, 14)
    .map((date) => summarizeDay(date, state.days[date], mail, now));
  const likesConfig = config.likes ?? {};
  const resultSummary = latestResult ? summarizeResult(latestResult.date, latestResult.day.result) : null;
  if (resultSummary) Object.assign(resultSummary, summarizeEmail(latestResult.day, latestResult.date, mail, now));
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
