import { randomUUID } from "node:crypto";
import { hasResultEmailReceipt, sendAuthenticationRequiredEmail, sendFailureAlertEmail, sendRollEmail } from "../mail.js";
import { alertErrorSummary, errorSummary, log } from "../logger.js";
import { isCompletedDay, nextRetryAt, utcDate } from "../schedule.js";

export const EMAIL_NOTIFICATIONS_NAME = "email-notifications";

const SEND_TIMEOUT_MS = 30_000;
const SEND_LEASE_MS = 60_000;
const FAILURE_ALERT_MIN_AGE_MS = 30 * 60_000;

export async function withNotificationTimeout(promise, ms = SEND_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Notification request timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Returns true when we CANNOT know whether the email subsystem accepted and
// queued the message (timeout, abort, socket/RPC reset, DO eviction, 5xx). Such
// failures become `delivery_unknown` and stop automatic retries.
// All other synchronous exceptions from send() are treated as explicit
// rejections before acceptance and follow normal delivery retry rules.
const AMBIGUOUS_EMAIL_CODES = new Set([
  "E_INTERNAL_SERVER_ERROR",
  "E_INTERNAL_ERROR",
  "E_SERVICE_UNAVAILABLE",
  "E_TIMEOUT",
  "E_UPSTREAM_ERROR",
]);

export function isAmbiguousSendFailure(error) {
  const code = String(error?.code ?? "").toUpperCase();
  const name = String(error?.name ?? "");
  const message = String(error?.message ?? "");
  const embeddedCode = /^E_[A-Z0-9_]+/.exec(message)?.[0] ?? "";
  if (AMBIGUOUS_EMAIL_CODES.has(code) || AMBIGUOUS_EMAIL_CODES.has(embeddedCode)) return true;
  if (/^E_/.test(code) || embeddedCode.startsWith("E_")) {
    // Any other structured Email Service error code (validation, sender/recipient
    // not allowed, quota/rate limit, domain not ready, header rules) is an
    // explicit pre-acceptance rejection and follows normal retry rules.
    if (!/^(?:E_TIMEOUT|E_SERVICE_UNAVAILABLE)/.test(code || embeddedCode)) return false;
  }
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status >= 500 && status < 600) return true;
  if (/TimeoutError|AbortError/i.test(name)) return true;
  if (/\b(ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/i.test(`${code} ${message}`)) return true;
  if (/timed out|timeout|aborted|socket hang up|connection (?:reset|closed|lost)|network connection lost|fetch failed|disconnected|internal (?:service )?error|service unavailable|durable object.*(?:reset|restarted|overloaded|broken)/i.test(message)) return true;
  if (/\bHTTP(?:\s+status)?\s*5\d{2}\b/i.test(message)) return true;
  return false;
}

export function resultEmailLeaseUntil(day) {
  if (day.inFlight?.stage === "email") return Number(day.inFlight.leaseUntil);
  return day.deliveryState === "sending" ? Date.parse(day.deliveryStartedAt) + SEND_LEASE_MS : NaN;
}

export function resultEmailPlan(day, nowMs, manual = false) {
  if (!day?.result || (!manual && !isCompletedDay(day))) return { state: "skip" };
  const leaseUntil = resultEmailLeaseUntil(day);
  if (leaseUntil > nowMs) return { state: "busy", retryAt: leaseUntil };
  if (manual) return { state: "send" };
  if (day.deliveryState === "sending") return { state: "interrupted" };
  if (hasResultEmailReceipt(day) || day.deliveryState === "unknown" || day.status === "delivery_unknown") return { state: "skip" };
  const retryAt = Date.parse(day.nextEmailRetryAt);
  return retryAt > nowMs ? { state: "wait", retryAt } : { state: "send" };
}

function upgradeLegacyEmailDay(day) {
  if (!["email_pending", "delivery_unknown"].includes(day.status)) return false;
  if (day.status === "delivery_unknown") day.deliveryState = "unknown";
  day.status = "success";
  if (day.lastError) day.emailLastError = day.lastError;
  if (day.emailAttempts && day.lastAttemptAt) day.emailLastAttemptAt = day.lastAttemptAt;
  if (day.deliveryState !== "unknown" && day.failureStage === "email" && day.firstFailureAt) {
    day.emailFailure = {
      firstFailureAt: day.firstFailureAt,
      consecutiveFailures: day.consecutiveFailures ?? 0,
      failureAlertAttemptedAt: day.failureAlertAttemptedAt,
      lastError: alertErrorSummary(new Error(day.lastError)),
    };
  }
  day.lastError = null;
  delete day.inFlight;
  for (const field of ["nextRetryAt", "nextRngdleRetryAt", "nextPoemRetryAt", "failureStage",
    "firstFailureAt", "consecutiveFailures", "failureAlertAttemptedAt"]) delete day[field];
  return true;
}

// Claim and record delivery independently of the day's roll and poem. Legacy
// email leases are respected until they expire. A send that may have reached
// the provider is retried only after an explicit operator request.
export async function deliverResultEmail(config, store, date, {
  now = () => new Date(), sendRoll = sendRollEmail, manual = false,
} = {}) {
  const attemptToken = randomUUID();
  const claim = await store.mutateDay(date, (day) => {
    if (!manual && utcDate(now()) !== date) return { value: { state: "skip" } };
    const plan = resultEmailPlan(day, now().getTime(), manual);
    if (!day?.result || plan.state === "busy") return { value: plan };

    const upgraded = upgradeLegacyEmailDay(day);
    if (plan.state === "interrupted") {
      day.deliveryState = "unknown";
      day.deliveryUnknownAt = now().toISOString();
      delete day.deliveryAttemptToken;
      delete day.nextEmailRetryAt;
      delete day.emailFailure;
      return { next: day, value: { state: "unknown" } };
    }
    if (plan.state !== "send") return { ...(upgraded ? { next: day } : {}), value: plan };

    const startedAt = now().toISOString();
    day.emailAttempts = (day.emailAttempts ?? 0) + 1;
    day.emailLastAttemptAt = startedAt;
    day.deliveryState = "sending";
    day.deliveryStartedAt = startedAt;
    day.deliveryAttemptToken = attemptToken;
    delete day.nextEmailRetryAt;
    return { next: day, value: { ...plan, day } };
  });

  if (claim.state === "unknown") {
    log("error", "Result email interrupted with an unknown outcome", {
      event: "workflow_delivery_unknown", date, stage: "email", retryable: false,
    });
  }
  if (claim.state !== "send") return claim;

  let info;
  let error;
  try {
    info = await withNotificationTimeout(sendRoll(config, date, claim.day.result, { achievements: claim.day.achievements ?? null }));
  } catch (cause) {
    error = cause instanceof Error ? cause : new Error(String(cause));
  }
  const outcome = await store.mutateDay(date, (day) => {
    if (day?.deliveryAttemptToken !== attemptToken) return { value: { state: "unknown" } };
    delete day.deliveryAttemptToken;
    delete day.deliveryUnknownAt;
    if (!error) {
      day.deliveryState = "sent";
      day.emailSentAt = now().toISOString();
      day.emailSentWithPoem = Boolean(claim.day.result.poem);
      day.emailMessageId = info?.messageId ?? null;
      day.emailLastError = null;
      delete day.emailFailure;
      return { next: day, value: { state: "sent", messageId: day.emailMessageId } };
    }

    day.emailLastError = errorSummary(error);
    if (isAmbiguousSendFailure(error)) {
      day.deliveryState = "unknown";
      day.deliveryUnknownAt = now().toISOString();
      delete day.emailFailure;
      return { next: day, value: { state: "unknown" } };
    }

    // A rejected optional resend does not cancel a receipt already on file.
    if (hasResultEmailReceipt(day)) {
      day.deliveryState = "sent";
      return { next: day, value: { state: "rejected" } };
    }
    delete day.deliveryState;
    day.nextEmailRetryAt = nextRetryAt(now(), config.schedule.emailRetryMinutes);
    day.emailFailure ??= { firstFailureAt: now().toISOString(), consecutiveFailures: 0 };
    day.emailFailure.consecutiveFailures++;
    day.emailFailure.lastError = alertErrorSummary(error);
    return { next: day, value: { state: "retry", retryAt: Date.parse(day.nextEmailRetryAt) } };
  });
  if (error || outcome.state === "unknown") {
    const retryable = outcome.state === "retry";
    log("error", outcome.state === "unknown" ? "Result email delivery outcome unknown" : "Result email send rejected", {
      event: outcome.state === "unknown" ? "workflow_delivery_unknown" : "workflow_stage_failed",
      date, stage: "email", retryable, attempt: claim.day.emailAttempts,
      nextRetryAt: retryable ? new Date(outcome.retryAt).toISOString() : null,
      error: error ? alertErrorSummary(error) : "Unable to record the delivery receipt",
    });
  } else {
    log("info", "Result email sent", { date, attempt: claim.day.emailAttempts });
  }
  return { ...outcome, ...(error ? { error: errorSummary(error) } : {}) };
}

export async function sendDayAlert(config, store, date, {
  now = () => new Date(), sendAuthentication = sendAuthenticationRequiredEmail, sendFailureAlert = sendFailureAlertEmail,
} = {}) {
  const alert = await store.mutateDay(date, (day) => {
    if (!day || utcDate(now()) !== date) return {};
    if (day.status === "auth_required") {
      if (day.authenticationNotifiedAt) return {};
      day.authenticationNotifiedAt = now().toISOString();
      return { next: day, value: { type: "authentication" } };
    }

    const completed = isCompletedDay(day);
    const streak = completed ? day.emailFailure : day;
    const stage = completed ? "email" : day.failureStage;
    if (!streak || !stage || streak.failureAlertAttemptedAt || streak.consecutiveFailures < 2 ||
        !(now().getTime() - Date.parse(streak.firstFailureAt) >= FAILURE_ALERT_MIN_AGE_MS)) return {};
    streak.failureAlertAttemptedAt = now().toISOString();
    return {
      next: day,
      value: {
        type: "failure",
        details: {
          date, stage, firstFailureAt: streak.firstFailureAt, consecutiveFailures: streak.consecutiveFailures,
          lastError: completed ? streak.lastError : day.failureAlertError ?? alertErrorSummary(new Error(day.lastError)),
        },
      },
    };
  });
  if (!alert) return;
  try {
    const send = alert.type === "authentication" ? sendAuthentication(config) : sendFailureAlert(config, alert.details);
    await withNotificationTimeout(send);
    log("info", "Notification email sent", {
      event: alert.type === "failure" ? "workflow_failure_alert_sent" : "workflow_auth_alert_sent", date, stage: alert.details?.stage,
    });
  } catch (error) {
    log("error", "Notification email failed", {
      event: alert.type === "failure" ? "workflow_failure_alert_error" : "workflow_auth_alert_error", date, error: alertErrorSummary(error),
    });
  }
}
