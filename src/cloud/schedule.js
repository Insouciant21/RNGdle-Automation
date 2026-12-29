import { DAILY_RUN_TIME, utcDate, isWorkflowDue, scheduledRunAt, workflowRetryAt } from "../schedule.js";

function nextWorkflowWake(config, state, now) {
  const date = utcDate(now);
  const scheduleTime = config?.schedule?.time ?? DAILY_RUN_TIME;
  const day = state.days[date];
  const nowMs = now.getTime();
  const dayEnd = Date.parse(date) + 24 * 60 * 60 * 1000;
  const finished = day?.status === "success" || day?.status === "auth_required" || day?.status === "delivery_unknown";
  const leaseUntil = Number(day?.inFlight?.leaseUntil);
  const hasLiveLease = Number.isFinite(leaseUntil) && leaseUntil > nowMs;

  // A live lease is being worked on (or abandoned until expiry); never spin on
  // a past retry deadline while the lease is still active.
  if (!finished && hasLiveLease && nowMs < dayEnd) {
    return leaseUntil;
  }
  if (!finished && nowMs < dayEnd && isWorkflowDue({ now, dayState: day, scheduleTime })) return nowMs + 1000;
  const todayRun = scheduledRunAt(date, scheduleTime);
  const tomorrowRun = todayRun + 24 * 60 * 60 * 1000;
  const nextScheduled = !finished && nowMs < todayRun ? todayRun : tomorrowRun;
  const retry = Date.parse(workflowRetryAt(day));
  return !finished && Number.isFinite(retry) && retry < dayEnd && retry > nowMs
    ? Math.min(retry, nextScheduled)
    : nextScheduled;
}

function nextReturnLikeWake(config, social, now = new Date()) {
  if (!config.likes?.enabled) return Infinity;
  const interval = (config.likes.pollMinutes ?? 60) * 60_000;
  const last = Date.parse(social?.lastCheckedAt);
  if (!Number.isFinite(last)) return now.getTime() + 1000;
  return Math.max(now.getTime() + 1000, last + interval);
}

export function nextWake(config, state, now = new Date(), social = null) {
  return Math.min(nextWorkflowWake(config, state, now), nextReturnLikeWake(config, social, now));
}

// Daily workflow stages are driven by Cloudflare Workflows (DailyWorkflow),
// never by the DO alarm. The DO alarm is dedicated to return-likes, polling at
// `pollMinutes` (floored at 10 minutes) after `lastCheckedAt`, or ~1s after an
// eligible settings/resume/login change when overdue or never baselined.
export function nextReturnLikeAlarmAt(config, social, now = new Date()) {
  if (!config?.likes?.enabled) return null;
  const pollMinutes = Math.max(10, Number(config.likes.pollMinutes) || 60);
  const interval = pollMinutes * 60_000;
  const nowMs = now.getTime();
  const last = Date.parse(social?.lastCheckedAt);
  if (!Number.isFinite(last)) return nowMs + 1000;
  return Math.max(nowMs + 1000, last + interval);
}
