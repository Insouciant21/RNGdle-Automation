import crypto from "node:crypto";
import { getDailyRoll, AuthenticationRequiredError } from "../rngdle.js";
import { composeDailyPoem } from "../poem-http.js";
import { isTerminalDay, nextRetryAt, workflowRetryAt } from "../schedule.js";
import { alertErrorSummary, errorSummary, log } from "../logger.js";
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

export function determineWorkflowStage(day, poemEnabled) {
  if (!day?.result) return "rngdle";
  if (poemEnabled && !day.result.poem && !isTerminalDay(day)) return "poem";
  return "complete";
}

function clearRetryFields(day) {
  for (const field of ["nextRetryAt", "nextRngdleRetryAt", "nextPoemRetryAt"]) delete day[field];
}

function clearInFlight(day) {
  delete day.inFlight;
}

const FAILURE_STREAK_FIELDS = ["failureStage", "firstFailureAt", "consecutiveFailures", "failureAlertAttemptedAt", "failureAlertError"];

function clearFailureStreak(day) {
  for (const field of FAILURE_STREAK_FIELDS) delete day[field];
}

function finishStage(day, status) {
  day.status = status;
  day.lastError = null;
  clearInFlight(day);
  clearRetryFields(day);
  clearFailureStreak(day);
}

function trackRetryableFailure(day, stage, nowIso) {
  if (day.failureStage !== stage) {
    day.failureStage = stage;
    day.firstFailureAt = nowIso;
    day.consecutiveFailures = 1;
    delete day.failureAlertAttemptedAt;
  } else {
    day.consecutiveFailures = (Number(day.consecutiveFailures) || 0) + 1;
  }
}

function attemptCountFor(day, stage) {
  return day?.[stage === "rngdle" ? "attempts" : `${stage}Attempts`] ?? 0;
}

function newToken() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Executes ONE workflow stage step against per-day storage with a persisted
// execution lease (`day.inFlight`). Returns { executed, stage?, status?, day, reason? }.
export async function runWorkflowStep(config, store, date, dependencies = {}) {
  const { getRoll = getDailyRoll, composePoem = composeDailyPoem, now = () => new Date() } = dependencies;
  const options = dependencies.options ?? {};

  // 1. Atomic claim: re-read the target day row and check state + existing lease.
  const claim = await store.mutateDay(date, (existing) => {
    const current = existing ? structuredClone(existing) : defaultDayRecord();
    if (isTerminalDay(current)) {
      return { value: { ok: false, reason: `already-${current.status}`, day: current } };
    }
    const stage = determineWorkflowStage(current, config.poem.enabled);
    if (options.expectedStage && stage !== options.expectedStage) {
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
    if (stage === "complete") {
      finishStage(current, "success");
      return { next: current, value: { ok: false, reason: "completed", day: current } };
    }

    const retryField = stage === "rngdle" ? "nextRngdleRetryAt" : "nextPoemRetryAt";
    const retryMinutes = stage === "rngdle" ? config.schedule.retryMinutes : config.poem.retryMinutes;
    const attemptField = stage === "rngdle" ? "attempts" : "poemAttempts";
    const token = options.attemptToken ?? newToken();
    const leaseMs = stage === "poem" ? POEM_LEASE_MS : DEFAULT_LEASE_MS;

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
      value: { ok: true, stage, token, attempt: current[attemptField], retryField, retryMinutes },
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
    if (isTerminalDay(day)) return false;
    return stage === "poem" ? Boolean(day.result) && !day.result.poem : !day.result;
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

  // Pre-commit guard before any external write (roll or poem). Verifies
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
        finishStage(next, config.poem.enabled && !result.poem ? "poem_pending" : "success");
      });
      if (!outcome.committed) return { executed: false, reason: "lease-lost", status: outcome.day?.status, day: outcome.day };
      completed = outcome.day;
    } else {
      const allowed = await guardExternalWrite();
      if (!allowed.allowed) {
        return { executed: false, reason: allowed.reason, status: allowed.day?.status, day: allowed.day };
      }
      const poem = await composePoem(config, allowed.day.result, {
        draft: allowed.day.poemDraft,
        onDraft: persistDraft,
        onBeforeSubmit: async () => {
          const stillAllowed = await guardExternalWrite();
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
        finishStage(next, "success");
      });
      if (!outcome.committed) return { executed: false, reason: "lease-lost", status: outcome.day?.status, day: outcome.day };
      completed = outcome.day;
    }

    const finalDay = completed;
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
    const failureSummary = alertErrorSummary(error);
    const failedAtIso = now().toISOString();
    const outcome = await commit((next) => {
      clearInFlight(next);
      clearRetryFields(next);
      next.lastError = errorSummary(error);
      if (isAuth) {
        next.status = "auth_required";
        clearFailureStreak(next);
      } else {
        next.status = stage === "rngdle" ? "failed" : `${stage}_pending`;
        next[retryField] = nextRetryAt(now(), retryMinutes);
        trackRetryableFailure(next, stage, failedAtIso);
        next.failureAlertError = failureSummary;
      }
    });
    const day = outcome.day ?? null;
    if (isAuth) {
      log("error", "RNGdle workflow requires authentication", {
        event: "workflow_auth_required", retryable: false, date, stage, attempt: attemptCountFor(day, stage),
        status: day?.status ?? "auth_required", consecutiveFailures: 0, nextRetryAt: null, error: failureSummary,
      });
    } else {
      log("error", "RNGdle workflow stage failed", {
        event: "workflow_stage_failed", retryable: true, date, stage, attempt: attemptCountFor(day, stage),
        status: day?.status, consecutiveFailures: Number(day?.consecutiveFailures) || 0,
        firstFailureAt: day?.firstFailureAt ?? null, nextRetryAt: workflowRetryAt(day) ?? null, error: failureSummary,
      });
    }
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
  return { ...result, authRequired: result.status === "auth_required" };
}
