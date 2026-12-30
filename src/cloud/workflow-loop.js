import { WAKE_EVENT_TYPE, clampWaitTimeoutMs } from "./workflow-scheduler.js";

export function isWorkflowTimeoutError(error) {
  return Boolean(error && typeof error === "object" && error.name === "WorkflowTimeoutError");
}

// Engine control signals (pause, terminate, restart, delete, non-retryable fatal
// errors) must propagate so operators can control instances and instances can
// replay cleanly after restart. Only operational/infra errors (RPC disconnects,
// transient timeouts, non-engine error steps) are absorbed and retried via loop.
export function isEngineControlError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.name === "WorkflowFatalError" || error.name === "NonRetryableError") return true;
  const message = typeof error.message === "string" ? error.message : "";
  return message.startsWith("Aborting engine:") || message.startsWith("NonRetryableError");
}

function normalizeStage(stage) {
  // Keep the old email step name when replaying a plan memoized before deploy.
  return ["poem", "complete", "email"].includes(stage) ? stage : "rngdle";
}

function normalizeStepTimeout(stepTimeout) {
  const value = Number(stepTimeout);
  if (!Number.isFinite(value) || value <= 0) return 5 * 60_000;
  return Math.max(60_000, Math.min(30 * 60_000, Math.floor(value)));
}

/**
 * Deterministic loop driving one UTC date's workflow via `readWorkflowState`
 * and `runWorkflowStageStep` DO RPCs.
 *
 * Replay-determinism rules:
 * - Never calls Date.now()/new Date()/Math.random() outside `step.do`.
 * - Step names are functions ONLY of `iteration` and memoized `plan` outputs,
 *   so replaying `run()` produces the exact same sequence of step names.
 * - All catches ignore engine control errors (re-thrown) and catch ordinary
 *   operational failures so transient infra errors never leave the instance
 *   permanently `errored`; backoffs use `step.sleep` (memoized, never tight CPU).
 */
export async function runDailyWorkflowLoop(event, step, resolveStub) {
  const date = event?.payload?.date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("DailyWorkflow requires event.payload.date in YYYY-MM-DD format");
  }
  const instanceId = String(event.instanceId ?? `daily-${date}`);

  for (let iteration = 0; ; iteration++) {
    let plan = null;
    let planFailed = false;
    try {
      plan = await step.do(
        `plan-${iteration}`,
        { retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
        async () => {
          const state = await resolveStub().readWorkflowState(date);
          return {
            action: state.action,
            stage: state.stage,
            timeoutMs: state.timeoutMs,
            stepTimeout: state.stepTimeout,
          };
        },
      );
    } catch (error) {
      if (isEngineControlError(error)) throw error;
      planFailed = true;
    }

    if (planFailed) {
      // Never catch step.sleep errors: sleep only throws engine control signals
      // (pause/restart/terminate) or fatal storage errors, and swallowing them
      // would spin a tight loop without sleeping. Backoff completion is memoized
      // by the Workflows engine, so replay skips straight past it.
      await step.sleep(`plan-backoff-${iteration}`, "30 seconds");
      continue;
    }

    if (plan?.action === "finish") {
      return { ok: true, date, iterations: iteration + 1 };
    }

    if (plan?.action === "wait") {
      try {
        await step.waitForEvent(`wake-${iteration}`, {
          type: WAKE_EVENT_TYPE,
          timeout: clampWaitTimeoutMs(plan.timeoutMs),
        });
      } catch (error) {
        // Timeout expiry is normal; transient non-control errors also re-plan.
        if (!isEngineControlError(error)) continue;
        throw error;
      }
      continue;
    }

    if (plan?.action === "execute") {
      const stage = normalizeStage(plan.stage);
      try {
        await step.do(
          `execute-${iteration}-${stage}`,
          {
            retries: { limit: 2, delay: "10 seconds" },
            timeout: normalizeStepTimeout(plan.stepTimeout),
          },
          async () => {
            await resolveStub().runWorkflowStageStep(date, stage, `${instanceId}-${iteration}`);
            return { ok: true, stage };
          },
        );
      } catch (error) {
        if (isEngineControlError(error)) throw error;
        await step.sleep(`execute-backoff-${iteration}-${stage}`, "30 seconds");
      }
      continue;
    }

    // Unknown action from a mismatched deployment: bounded backoff and re-read.
    await step.sleep(`unknown-action-backoff-${iteration}`, "30 seconds");
  }
}
