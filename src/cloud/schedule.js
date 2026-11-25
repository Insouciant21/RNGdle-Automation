import { DAILY_RUN_TIME, utcDate, isWorkflowDue, scheduledRunAt, workflowRetryAt } from "../schedule.js";

function nextWorkflowWake(config, state, now) {
  const date = utcDate(now);
  const scheduleTime = config?.schedule?.time ?? DAILY_RUN_TIME;
  const day = state.days[date];
  if (isWorkflowDue({ now, dayState: day, scheduleTime })) return now.getTime() + 1000;
  const todayRun = scheduledRunAt(date, scheduleTime);
  const tomorrowRun = todayRun + 24 * 60 * 60 * 1000;
  const dayEnd = Date.parse(date) + 24 * 60 * 60 * 1000;
  const finished = day?.status === "success" || day?.status === "auth_required";
  const nextScheduled = !finished && now.getTime() < todayRun ? todayRun : tomorrowRun;
  const retry = Date.parse(workflowRetryAt(day));
  return !finished && Number.isFinite(retry) && retry < dayEnd
    ? Math.min(retry, nextScheduled)
    : nextScheduled;
}

export function nextReturnLikeWake(config, social, now = new Date()) {
  if (!config.likes?.enabled) return Infinity;
  const interval = (config.likes.pollMinutes ?? 60) * 60_000;
  const last = Date.parse(social?.lastCheckedAt);
  if (!Number.isFinite(last)) return now.getTime() + 1000;
  return Math.max(now.getTime() + 1000, last + interval);
}

export function nextWake(config, state, now = new Date(), social = null) {
  return Math.min(nextWorkflowWake(config, state, now), nextReturnLikeWake(config, social, now));
}
