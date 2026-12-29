import crypto from "node:crypto";
import { getDailyRoll, AuthenticationRequiredError } from "../rngdle.js";
import { composeDailyPoem } from "../poem-http.js";
import { sendRollEmail, sendAuthenticationRequiredEmail } from "../mail.js";
import { fetchAchievementsSummary } from "../achievements.js";
import { nextRetryAt, workflowRetryAt } from "../schedule.js";
import { errorSummary, log } from "../logger.js";
import { createCloudStore } from "./store.js";

const wrappedStores = new WeakMap();

function resolveStore(config) {
  const adapter = config.storage?.adapter;
  if (!adapter) throw new Error("config.storage.adapter is required for workflow execution");
  if (typeof adapter.mutateDay === "function") return adapter;
  if (!wrappedStores.has(adapter)) wrappedStores.set(adapter, createCloudStore(adapter));
  return wrappedStores.get(adapter);
}

const DEFAULT_LEASE_MS = 5 * 60_000;
const POEM_LEASE_MS = 30 * 60_000;

export function defaultDayRecord() {
  return { status: "pending", attempts: 0, emailAttempts: 0, poemAttempts: 0 };
}

export function isTerminalDay(day) {
  return Boolean(day) && ["success", "auth_required", "delivery_unknown"].includes(day.status);
}

export function determineWorkflowStage(day, poemEnabled) {
  if (!day?.result) return "rngdle";
  if (poemEnabled && !day.result.poem && day.status !== "email_pending" && day.status !== "delivery_unknown") return "poem";
  return "email";
}

export function retryFieldForStage(stage) {
  return stage === "rngdle" ? "nextRngdleRetryAt" : stage === "poem" ? "nextPoemRetryAt" : "nextEmailRetryAt";
}

function retryMinutesForStage(config, stage) {
  return stage === "rngdle" ? config.schedule.retryMinutes
    : stage === "poem" ? config.poem.retryMinutes : config.schedule.emailRetryMinutes;
}

function clearRetryFields(day) {
  for (const field of ["nextRetryAt", "nextRngdleRetryAt", "nextPoemRetryAt", "nextEmailRetryAt"]) delete day[field];
}

function clearInFlight(day) {
  delete day.inFlight;
}

function newToken() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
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

// Executes ONE workflow stage step against per-day storage with a persisted
// execution lease (`day.inFlight`). Returns { executed, stage?, status?, day, reason? }.
export async function runWorkflowStep(config, store, date, dependencies = {}) {
  const { getRoll = getDailyRoll, composePoem = composeDailyPoem, sendRoll = sendRollEmail,
    fetchAchievements = fetchAchievementsSummary, now = () => new Date() } = dependencies;
  const options = dependencies.options ?? {};
  const forceEmail = options.forceEmail === true;

  // 1. Atomic claim: re-read the target day row and check state + existing lease.
  const claim = await store.mutateDay(date, (existing) => {
    const current = existing ? structuredClone(existing) : defaultDayRecord();
    if (isTerminalDay(current) && !(forceEmail && current.status === "delivery_unknown" && current.result)) {
      return { value: { ok: false, reason: `already-${current.status}`, day: current } };
    }
    if (forceEmail && !current.result) {
      return { value: { ok: false, reason: "no-result", day: current } };
    }
    if (options.expectedStage && determineWorkflowStage(current, config.poem.enabled) !== options.expectedStage) {
      return { value: { ok: false, reason: "stage-mismatch", day: current } };
    }
    if (options.requireDue !== false) {
      const scheduledMs = Date.parse(`${date}T${config.schedule.time}:00Z`);
      if (now().getTime() < scheduledMs) return { value: { ok: false, reason: "before-schedule", day: current } };
      const retryAt = Date.parse(workflowRetryAt(current) ?? "");
      if (Number.isFinite(retryAt) && now().getTime() < retryAt) {
        return { value: { ok: false, reason: "not-due", day: current } };
      }
    }
    const lease = current.inFlight;
    const nowMs = now().getTime();
    if (lease && Number(lease.leaseUntil) > nowMs) {
      return { value: { ok: false, reason: "in-flight", day: current } };
    }
    // A previous attempt persisted `sending` before calling the email binding and
    // never recorded a confirmed outcome (eviction / crash / timeout). Without a
    // live lease we cannot know whether delivery happened: stop automatic retries.
    if (current.deliveryState === "sending") {
      if (!forceEmail) {
        current.deliveryState = "unknown";
        current.status = "delivery_unknown";
        current.deliveryUnknownAt = new Date(nowMs).toISOString();
        clearRetryFields(current);
        clearInFlight(current);
        return { next: current, value: { ok: false, reason: "delivery-unknown-after-interrupt", day: current } };
      }
      delete current.deliveryState;
      delete current.deliveryStartedAt;
    }

    const stage = forceEmail ? "email" : determineWorkflowStage(current, config.poem.enabled);
    const retryField = retryFieldForStage(stage);
    const retryMinutes = retryMinutesForStage(config, stage);
    const attemptField = stage === "rngdle" ? "attempts" : `${stage}Attempts`;
    const token = options.attemptToken ?? newToken();
    const leaseMs = stage === "poem" ? POEM_LEASE_MS : DEFAULT_LEASE_MS;

    if (current.status === "delivery_unknown" && forceEmail) {
      // Manual verified resend: clear delivery_unknown and send again.
      delete current.deliveryUnknownAt;
      current.emailSentAt = null;
    }
    current.status = stage === "rngdle" ? "running" : `${stage}_pending`;
    current.lastAttemptAt = now().toISOString();
    current.lastError = null;
    clearRetryFields(current);
    current[retryField] = nextRetryAt(now(), retryMinutes);
    current[attemptField] = (current[attemptField] ?? 0) + 1;
    current.inFlight = {
      stage,
      attemptKey: options.attemptKey ?? token,
      token,
      startedAt: new Date(nowMs).toISOString(),
      leaseUntil: nowMs + leaseMs,
    };
    return {
      next: current,
      value: { ok: true, stage, token, attempt: current[attemptField], retryField, retryMinutes, previous: existing },
    };
  });

  if (!claim.ok) {
    return { executed: false, reason: claim.reason, status: claim.day?.status, day: claim.day };
  }

  const { stage, token, retryField, retryMinutes } = claim;
  const leaseStillValid = (day) => day?.inFlight?.token === token;

  // Stage ownership for WRITING RESULTS / HANDLING FAILURES: an attempt must
  // not write its failure or submit externally once the day has advanced past
  // this stage (e.g. Settings disabled poems during generation).
  const stageNotSuperseded = (day) => {
    if (day.status === "delivery_unknown" || day.status === "auth_required" || day.status === "success") return false;
    if (stage === "poem" && (day.status === "email_pending" || Boolean(day.result?.poem))) return false;
    if (stage === "rngdle" && day.result && !options.forceEmail) return false;
    return true;
  };

  // Applies `patch` to the latest row ONLY if our lease token is still current.
  // (Our own successful stage transition clears `inFlight` here — lease token
  // ownership is sufficient because superseding stage changes drop the lease.)
  const commit = (patch) => store.mutateDay(date, (existing) => {
    const next = existing ? structuredClone(existing) : defaultDayRecord();
    if (!leaseStillValid(next)) {
      return { value: { committed: false, day: next } };
    }
    patch(next);
    return { next, value: { committed: true, day: next } };
  });

  // Pre-commit guard before any external write (roll, poem, email). Verifies
  // lease token, UTC date, and current stage preconditions in one transaction.
  const enforceDateGuard = options.enforceDateGuard !== undefined ? options.enforceDateGuard : options.requireDue !== false;
  const guardExternalWrite = (stageCheck) => store.mutateDay(date, (existing) => {
    const next = existing ? structuredClone(existing) : defaultDayRecord();
    const release = (reason) => {
      if (leaseStillValid(next)) clearInFlight(next);
      return { next, value: { allowed: false, reason, day: next } };
    };
    if (!leaseStillValid(next)) return { value: { allowed: false, reason: "lease-lost", day: next } };
    if (!stageNotSuperseded(next)) return release("stage-superseded");
    if (enforceDateGuard && utcDateString(now()) !== date) return release("utc-date-changed");
    if (stageCheck && !stageCheck(next)) return release("precondition-changed");
    return { value: { allowed: true, day: next } };
  });

  const persistDraft = (draft) => commit((next) => {
    next.poemDraft = draft;
  }).then((result) => {
    if (!result.committed) {
      throw Object.assign(new Error("Workflow execution lease is no longer valid; discarding stale draft"), { staleLease: true });
    }
  });

  try {
    let completed;
    if (stage === "rngdle") {
      const allowed = await guardExternalWrite((day) => !day.result);
      if (!allowed.allowed) return { executed: false, reason: allowed.reason, status: allowed.day?.status, day: allowed.day };
      const result = await getRoll(config);
      const outcome = await commit((next) => {
        next.result = result;
        next.rolledAt = now().toISOString();
        next.status = config.poem.enabled && !result.poem ? "poem_pending" : "email_pending";
      });
      if (!outcome.committed) return { executed: false, reason: "lease-lost", status: outcome.day?.status, day: outcome.day };
      completed = outcome.day;
    } else if (stage === "poem") {
      const allowed = await guardExternalWrite((day) => Boolean(day.result) && !day.result.poem && day.status !== "email_pending" && day.status !== "delivery_unknown");
      if (!allowed.allowed) {
        return { executed: false, reason: allowed.reason, status: allowed.day?.status, day: allowed.day };
      }
      const poem = await composePoem(config, allowed.day.result, {
        draft: allowed.day.poemDraft,
        onDraft: persistDraft,
        onBeforeSubmit: async () => {
          const stillAllowed = await guardExternalWrite((day) => Boolean(day.result) && !day.result.poem && day.status !== "email_pending" && day.status !== "delivery_unknown");
          if (!stillAllowed.allowed) {
            throw Object.assign(new Error(`Poem submission superseded (${stillAllowed.reason})`), { staleLease: stillAllowed.reason === "lease-lost", superseded: true });
          }
        },
      });
      const outcome = await commit((next) => {
        next.result = { ...next.result, poem: poem.text };
        next.poemSubmittedAt = now().toISOString();
        next.poemModel = poem.model ?? next.poemDraft?.model ?? null;
        delete next.poemDraft;
        delete next.achievements;
        delete next.achievementsCheckedAt;
        next.status = "email_pending";
      });
      if (!outcome.committed) return { executed: false, reason: "lease-lost", status: outcome.day?.status, day: outcome.day };
      completed = outcome.day;
    } else {
      // Email stage: fetch achievements once, then send roll with delivery-uncertainty tracking.
      let achievements = claim.previous?.achievements;
      const checkedBefore = claim.previous?.achievementsCheckedAt;
      if (!achievements && !checkedBefore) {
        try {
          achievements = await fetchAchievements(config, { date });
        } catch (error) {
          log("info", "Achievement snapshot unavailable; continuing result email", { error: errorSummary(error) });
        }
        const saved = await commit((next) => {
          if (achievements) next.achievements = achievements;
          next.achievementsCheckedAt = now().toISOString();
        });
        if (!saved.committed) return { executed: false, reason: "lease-lost", status: saved.day?.status, day: saved.day };
        completed = saved.day;
      } else {
        completed = claim.previous ?? claim.day;
      }

      // Persist `sending` BEFORE invoking the email binding, and verify we are
      // still the holder of the lease right before calling it.
      const sendingOutcome = await store.mutateDay(date, (existing) => {
        const next = existing ? structuredClone(existing) : defaultDayRecord();
        const reject = (reason) => {
          if (leaseStillValid(next)) clearInFlight(next);
          return { next, value: { allowed: false, reason, day: next } };
        };
        if (!leaseStillValid(next)) return { value: { allowed: false, reason: "lease-lost", day: next } };
        if (enforceDateGuard && utcDateString(now()) !== date) return reject("utc-date-changed");
        if (next.emailSentAt && !forceEmail) {
          clearInFlight(next);
          next.status = "success";
          clearRetryFields(next);
          return { next, value: { allowed: false, alreadySent: true, day: next } };
        }
        next.deliveryState = "sending";
        next.deliveryAttemptToken = token;
        next.deliveryStartedAt = now().toISOString();
        return { next, value: { allowed: true, day: next } };
      });
      if (!sendingOutcome.allowed) {
        const resultDay = sendingOutcome.day;
        if (sendingOutcome.alreadySent) {
          completed = resultDay;
        } else {
          return { executed: false, reason: sendingOutcome.reason ?? "lease-lost", status: resultDay?.status, day: resultDay };
        }
      } else {
        let info;
        try {
          info = await sendRoll(config, date, completed.result, { achievements: completed.achievements ?? null });
        } catch (sendError) {
          const rejected = !isAmbiguousSendFailure(sendError);
          const failureOutcome = await commit((next) => {
            clearInFlight(next);
            delete next.deliveryAttemptToken;
            if (rejected) {
              delete next.deliveryState;
              next.status = "email_pending";
              next.lastError = errorSummary(sendError);
              next[retryField] = nextRetryAt(now(), retryMinutes);
            } else {
              // Timeout, reset, or unknown error after entering send(): we cannot
              // know whether Cloudflare accepted the message. Stop automatic retries.
              next.deliveryState = "unknown";
              next.deliveryUnknownAt = now().toISOString();
              next.status = "delivery_unknown";
              next.lastError = errorSummary(sendError);
              for (const field of ["nextRetryAt", "nextRngdleRetryAt", "nextPoemRetryAt", "nextEmailRetryAt"]) next[field] = null;
            }
          });
          log("error", rejected ? "Result email send rejected" : "Result email delivery outcome unknown; automatic retries stopped", {
            date, stage: "email", attempt: sendingOutcome.day?.emailAttempts ?? 0, status: failureOutcome.day?.status, error: errorSummary(sendError),
          });
          return {
            executed: true,
            stage,
            status: failureOutcome.day?.status,
            day: failureOutcome.day ?? null,
            outcome: rejected ? "rejected" : "delivery_unknown",
            staleLease: !failureOutcome.committed,
          };
        }
        const sentOutcome = await commit((next) => {
          clearInFlight(next);
          delete next.deliveryAttemptToken;
          delete next.deliveryUnknownAt;
          next.deliveryState = "sent";
          next.emailSentAt = now().toISOString();
          if (typeof info?.messageId === "string" && info.messageId) next.emailMessageId = info.messageId;
          next.status = "success";
          clearRetryFields(next);
          next.lastError = null;
        });
        if (!sentOutcome.committed) {
          log("error", "Result email accepted by binding but lease was lost before recording emailSentAt", { date, stage: "email" });
          return { executed: true, stage, status: sentOutcome.day?.status, day: sentOutcome.day, outcome: "stale-after-send" };
        }
        log("info", "RNGdle workflow stage completed", { date, stage, attempt: sentOutcome.day.emailAttempts, status: "success" });
        return { executed: true, stage, status: "success", day: sentOutcome.day };
      }
    }

    const finalized = await commit((next) => {
      clearInFlight(next);
      clearRetryFields(next);
      next.lastError = null;
    });
    const finalDay = finalized.day ?? completed;
    log("info", "RNGdle workflow stage completed", {
      date, stage, attempt: finalDay?.[stage === "rngdle" ? "attempts" : `${stage}Attempts`] ?? 0, status: finalDay?.status,
    });
    return { executed: true, stage, status: finalDay?.status, day: finalDay ?? null };
  } catch (error) {
    // If the attempt was superseded (lease lost or stage advanced past this
    // stage) and the error is not a fresh authentication failure from our own
    // attempt, never overwrite the newer stage's status or retry deadlines.
    const isAuthError = error instanceof AuthenticationRequiredError;
    const latest = await store.getDay(date);
    const stillOurs = Boolean(latest) && leaseStillValid(latest) && (isAuthError || stageNotSuperseded(latest));
    if (!stillOurs) {
      await store.mutateDay(date, (existing) => {
        if (!leaseStillValid(existing)) return {};
        const next = { ...existing };
        clearInFlight(next);
        return { next };
      });
      log("info", "Discarded superseded workflow stage result", { date, stage });
      return { executed: false, reason: "superseded", status: latest?.status, day: latest ?? null, staleLease: !latest || !leaseStillValid(latest) };
    }
    const isAuth = error instanceof AuthenticationRequiredError;
    const outcome = await commit((next) => {
      clearInFlight(next);
      clearRetryFields(next);
      next.lastError = errorSummary(error);
      if (isAuth) {
        next.status = "auth_required";
        // Caller handles notification once via notifyAuthentication below.
      } else {
        next.status = stage === "rngdle" ? "failed" : `${stage}_pending`;
        next[retryField] = nextRetryAt(now(), retryMinutes);
      }
    });
    const day = outcome.day ?? null;
    log("error", "RNGdle workflow stage failed", {
      date, stage, attempt: day?.[stage === "rngdle" ? "attempts" : `${stage}Attempts`] ?? 0,
      nextRetryAt: workflowRetryAt(day) ?? null, error: day?.lastError ?? errorSummary(error),
    });
    return {
      executed: true,
      stage,
      status: day?.status ?? (isAuth ? "auth_required" : "failed"),
      day,
      error,
      staleLease: !outcome.committed,
    };
  }
}

function utcDateString(now) {
  return now.toISOString().slice(0, 10);
}

// Pure single-pass helper used by tests/legacy callers that operate on a store
// adapter (`config.storage.adapter`). Always persists into SQLite via runWorkflowStep.
export async function advanceWorkflow(config, stateOrDate, dateOrDeps, maybeDeps) {
  const store = resolveStore(config);
  const targetDate = typeof stateOrDate === "string" ? stateOrDate : dateOrDeps;
  const deps = { ...((typeof stateOrDate === "string" ? dateOrDeps : maybeDeps) ?? {}) };
  deps.options = { requireDue: false, ...(deps.options ?? {}) };
  const result = await runWorkflowStep(config, store, targetDate, deps);
  if (stateOrDate && typeof stateOrDate === "object" && stateOrDate.days) {
    const saved = result.day ?? (await store.getDay(targetDate));
    if (saved) stateOrDate.days[targetDate] = saved;
  }
  if (result.status === "auth_required") {
    await notifyAuthenticationRequired(config, store, targetDate, deps);
  }
  return { ...result, authRequired: result.status === "auth_required" };
}

// Standalone helper to send the one-time authentication alert email after a
// day transitions to `auth_required`. Marked BEFORE sending so retries never repeat.
export async function notifyAuthenticationRequired(config, store, date, dependencies = {}) {
  const sendAuthentication = dependencies.sendAuthentication ?? sendAuthenticationRequiredEmail;
  const now = dependencies.now ?? (() => new Date());
  const notification = await store.mutateDay(date, (existing) => {
    if (!existing || existing.authenticationNotifiedAt) return { value: { shouldSend: false } };
    const next = { ...existing, authenticationNotifiedAt: now().toISOString() };
    return { next, value: { shouldSend: true } };
  });
  if (!notification.shouldSend) return false;
  try {
    await sendAuthentication(config);
  } catch (mailError) {
    log("error", "Authentication alert failed", { error: errorSummary(mailError) });
  }
  return true;
}
