import { utcDate } from "../schedule.js";
import { errorSummary, log } from "../logger.js";

export const DAILY_WORKFLOW_NAME = "rngdle-daily";
export const DAILY_CRON = "0 1 * * *";
export const WATCHDOG_CRON = "5 * * * *";
export const WAKE_EVENT_TYPE = "wake";
export const MAX_WAIT_MS = 15 * 60_000;

export function dailyInstanceId(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid workflow date: ${String(date)}`);
  }
  return `daily-${date}`;
}

export function clampWaitTimeoutMs(timeoutMs) {
  const value = Number(timeoutMs);
  if (!Number.isFinite(value) || value <= 0) return MAX_WAIT_MS;
  // Always >= 1000ms (step.waitForEvent treats timeout 0 as 24 hours!) and
  // capped at 15 minutes so a lost wake event self-heals on the next wakeup.
  return Math.max(1000, Math.min(MAX_WAIT_MS, Math.floor(value)));
}

/**
 * Creates today's daily Workflow instance idempotently via createBatch.
 * Treats error codes 10405 (already exists) and 10415 (duplicate in batch) as benign.
 */
export async function createDailyInstanceBinding(workflowBinding, date) {
  const id = dailyInstanceId(date);
  const result = await workflowBinding.createBatch({
    instances: [{ id, params: { date } }],
  });
  if (Array.isArray(result)) {
    // Legacy deprecated array return shape.
    return { created: result.length > 0, id };
  }
  const BENIGN_CODES = new Set([10405, 10415, "10405", "10415", "instance.already_exists", "instance.duplicate_in_batch"]);
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const fatal = errors.filter((err) => !BENIGN_CODES.has(err?.code));
  if (fatal.length > 0) {
    throw new Error(`Failed to create daily workflow instance (${fatal.map((e) => e.code).join(",")})`);
  }
  return { created: Array.isArray(result?.created) && result.created.length > 0, id };
}

/**
 * Ensures the `daily-${date}` instance exists and is not stranded in
 * `errored` / `terminated` state. When `restartComplete` is true (only allowed
 * from callers that already verified today's DO task is non-terminal and
 * actionable, or from the watchdog's `ensureWorkflow` gate), a `complete`
 * instance is also restarted so tasks that re-enter a pending stage after
 * `auth_required` (re-login) or `delivery_unknown` (manual resend explicitly
 * rejected) resume automatically.
 * Never throws — all failures are logged so best-effort wakeups and watchdogs
 * cannot break settings/auth/API operations.
 */
export async function ensureDailyWorkflowForDate(workflowBinding, date, { restartFailed = true, restartComplete = false } = {}) {
  if (!workflowBinding || typeof workflowBinding.createBatch !== "function") {
    return { skipped: true, reason: "no-binding" };
  }
  let id;
  try {
    id = dailyInstanceId(date);
  } catch (error) {
    log("error", "Invalid date for daily workflow ensure", { error: errorSummary(error) });
    return { skipped: true, reason: "invalid-date" };
  }

  let created = false;
  try {
    const outcome = await createDailyInstanceBinding(workflowBinding, date);
    created = outcome.created;
    if (created) return { created: true, restarted: false, id };
  } catch (error) {
    log("warn", "Workflow createBatch failed; checking existing instance", { id, error: errorSummary(error) });
  }

  if (!restartFailed) return { created: false, restarted: false, id };

  try {
    const instance = await workflowBinding.get(id);
    const statusResult = await instance.status();
    const status = statusResult?.status ?? statusResult;
    const shouldRestart = status === "errored" || status === "terminated" || (restartComplete && status === "complete");
    if (shouldRestart) {
      try {
        await instance.restart();
        log("info", "Restarted stopped daily workflow instance", { id, previousStatus: status });
        return { created: false, restarted: true, id };
      } catch (restartError) {
        log("warn", "Workflow instance restart failed; trying fresh create", { id, error: errorSummary(restartError) });
        try {
          const outcome = await createDailyInstanceBinding(workflowBinding, date);
          return { created: outcome.created, restarted: outcome.created, id };
        } catch (createError) {
          log("error", "Fallback daily workflow create failed", { id, error: errorSummary(createError) });
        }
      }
    }
  } catch (error) {
    // get/status may fail if instance was never actually created (e.g. createBatch
    // had a transient API error). Try one more direct create as a safety net.
    log("warn", "Workflow instance status check failed; retrying create", { id, error: errorSummary(error) });
    try {
      const outcome = await createDailyInstanceBinding(workflowBinding, date);
      return { created: outcome.created, restarted: false, id };
    } catch (retryError) {
      log("warn", "Fallback daily workflow create failed", { id, error: errorSummary(retryError) });
    }
  }
  return { created, restarted: false, id };
}

/**
 * Best-effort wake event to today's daily workflow instance. Never throws.
 */
export async function wakeDailyWorkflow(workflowBinding, date, reason) {
  if (!workflowBinding || typeof workflowBinding.get !== "function") return { sent: false };
  try {
    const instance = await workflowBinding.get(dailyInstanceId(date));
    await instance.sendEvent({ type: WAKE_EVENT_TYPE, payload: { reason: String(reason ?? "update") } });
    return { sent: true };
  } catch (error) {
    // Missing/complete instance is benign (watchdog or next cron creates one).
    log("info", "Daily workflow wake event skipped", { reason: String(reason ?? "update"), error: errorSummary(error) });
    return { sent: false };
  }
}

/**
 * Cron `0 1 * * *`: create today's deterministic `daily-${YYYY-MM-DD}` instance.
 */
export async function runDailyCreateCron(env, now = new Date()) {
  const date = utcDate(now);
  // Never create a fresh daily workflow instance while PITR guard is active or
  // cannot be verified (fail-closed). Individual stage execution also checks
  // the guard on the DO itself.
  const stub = env?.AUTOMATION?.getByName?.("primary");
  if (stub && typeof stub.pitrGuardActive === "function") {
    try {
      if (await stub.pitrGuardActive()) {
        log("info", "Daily workflow cron skipped due to active PITR guard", { date });
        return { date, skipped: true, reason: "pitr-guard" };
      }
    } catch {
      log("warn", "Daily workflow cron skipped: unable to verify guard state", { date });
      return { date, skipped: true, reason: "guard-snapshot-unavailable" };
    }
  }
  const outcome = await ensureDailyWorkflowForDate(env?.DAILY_WORKFLOW, date, { restartFailed: true });
  log("info", "Daily workflow cron create processed", { date, ...outcome });
  return { date, ...outcome };
}

/**
 * Cron `5 * * * *` watchdog (runs at minute 5 of every hour, i.e. HH:05, NOT every
 * 5 minutes): keep today's workflow instance alive if due and not
 * finished/paused/unauthenticated (restarting `errored`/`terminated`, and
 * restarting `complete` only while `ensureWorkflow` confirms the day is still
 * non-terminal), and re-align the return-like DO alarm. Never throws.
 */
export async function runWatchdogCron(env, now = new Date()) {
  const stub = env?.AUTOMATION?.getByName?.("primary");
  const date = utcDate(now);
  const summary = { date, workflow: null, alarmChecked: false };

  if (stub && typeof stub.workflowWatchdogSnapshot === "function") {
    try {
      const snapshot = await stub.workflowWatchdogSnapshot(date);
      summary.alarmChecked = true;
      if (snapshot?.ensureWorkflow && env?.DAILY_WORKFLOW) {
        summary.workflow = await ensureDailyWorkflowForDate(env.DAILY_WORKFLOW, date, { restartFailed: true, restartComplete: true });
      }
      // Re-arm or clear the return-like DO alarm to match current settings/pause state.
      if (typeof stub.ensureLikesAlarm === "function") {
        await stub.ensureLikesAlarm();
      }
    } catch (error) {
      log("error", "Workflow watchdog check failed", { error: errorSummary(error) });
    }
  }

  log("info", "Workflow watchdog cron processed", {
    date,
    workflowCreated: summary.workflow?.created ?? null,
    workflowRestarted: summary.workflow?.restarted ?? null,
  });
  return summary;
}

/**
 * Entry point for Worker `scheduled(controller, env, ctx)`.
 */
export function handleScheduledCron(cron, env, now = new Date()) {
  if (cron === DAILY_CRON) return runDailyCreateCron(env, now);
  // Both WATCHDOG_CRON ("5 * * * *") and any future cron schedules run the watchdog.
  return runWatchdogCron(env, now);
}
