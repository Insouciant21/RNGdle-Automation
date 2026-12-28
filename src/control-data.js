import { cardRarity } from "./rarity.js";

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

function summarizeDay(date, day) {
  const result = summarizeResult(date, day.result);
  return {
    date,
    status: day.status,
    emailSent: Boolean(day.emailSentAt),
    attempts: day.attempts ?? 0,
    poemAttempts: day.poemAttempts ?? 0,
    emailAttempts: day.emailAttempts ?? 0,
    rolledAt: day.rolledAt ?? null,
    poemSubmittedAt: day.poemSubmittedAt ?? null,
    emailSentAt: day.emailSentAt ?? null,
    completedAt: day.completedAt ?? null,
    lastError: day.lastError ?? null,
    poemModel: day.poemModel ?? null,
    result,
    achievements: result ? day.achievements ?? null : null,
  };
}

export function overviewPayload(config, status, state, social = null) {
  const latest = newestDay(state);
  const latestResult = newestDay(state, (day) => Boolean(day.result));
  const splitRetryState = latest
    ? ["nextRngdleRetryAt", "nextPoemRetryAt", "nextEmailRetryAt"].some((key) => Object.hasOwn(latest.day, key))
    : false;
  const legacyRetryAt = splitRetryState ? null : latest?.day.nextRetryAt ?? null;
  const history = Object.keys(state.days)
    .sort()
    .reverse()
    .slice(0, 14)
    .map((date) => summarizeDay(date, state.days[date]));
  const today = new Date().toISOString().slice(0, 10);
  const likesConfig = config.likes ?? {};
  const resultSummary = latestResult ? summarizeResult(latestResult.date, latestResult.day.result) : null;
  if (resultSummary && latestResult.day.poemModel) {
    resultSummary.poemModel = latestResult.day.poemModel;
  }

  return {
    status,
    generatedAt: new Date().toISOString(),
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
    mail: { from: config.mail.from, to: [...config.mail.to] },
    latest: latest
      ? {
          date: latest.date,
          status: latest.day.status,
          attempts: latest.day.attempts ?? 0,
          emailAttempts: latest.day.emailAttempts ?? 0,
          poemAttempts: latest.day.poemAttempts ?? 0,
          nextPoemRetryAt: latest.day.nextPoemRetryAt ?? null,
          nextRngdleRetryAt: splitRetryState ? latest.day.nextRngdleRetryAt ?? null : legacyRetryAt,
          nextEmailRetryAt: splitRetryState
            ? latest.day.nextEmailRetryAt ?? null
            : latest.day.status === "email_pending"
              ? legacyRetryAt
              : null,
          nextRetryAt: splitRetryState
            ? latest.day.status === "poem_pending"
              ? latest.day.nextPoemRetryAt ?? null
              : latest.day.status === "email_pending"
              ? latest.day.nextEmailRetryAt ?? null
              : latest.day.nextRngdleRetryAt ?? null
            : legacyRetryAt,
          rolledAt: latest.day.rolledAt ?? null,
          poemSubmittedAt: latest.day.poemSubmittedAt ?? null,
          emailSentAt: latest.day.emailSentAt ?? null,
          completedAt: latest.day.completedAt ?? null,
          poemModel: latest.day.poemModel ?? null,
          hasPoemDraft: Boolean(latest.day.poemDraft),
          lastError: latest.day.lastError ?? null,
          emailSent: Boolean(latest.day.emailSentAt),
        }
      : null,
    result: resultSummary,
    achievements: latestResult ? latestResult.day.achievements ?? null : null,
    history,
    likes: {
      enabled: likesConfig.enabled ?? false,
      pollMinutes: likesConfig.pollMinutes ?? 60,
      maxPerDay: likesConfig.maxPerDay ?? 10,
      todayCount: social?.actionsByDate?.[today] ?? 0,
      lastCheckedAt: social?.lastCheckedAt ?? null,
      lastActionAt: social?.lastActionAt ?? null,
      lastActor: social?.lastActor ?? null,
      baselineCompleted: Boolean(social?.baselineCompleted),
      lastError: social?.lastError ?? null,
    },
  };
}
