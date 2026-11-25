export const DAILY_RUN_TIME = "01:00";

export function utcDate(now) {
  return now.toISOString().slice(0, 10);
}

export function scheduledRunAt(date, scheduleTime = DAILY_RUN_TIME) {
  return Date.parse(`${date}T${scheduleTime}:00Z`);
}

export function workflowRetryAt(dayState) {
  return dayState?.status === "poem_pending"
    ? dayState.nextPoemRetryAt ?? dayState.nextRetryAt
    : dayState?.status === "email_pending"
    ? dayState.nextEmailRetryAt ?? dayState.nextRetryAt
    : dayState?.nextRngdleRetryAt ?? dayState?.nextRetryAt;
}

export function isWorkflowDue({ now, dayState, scheduleTime = DAILY_RUN_TIME }) {
  if (dayState?.status === "success" || dayState?.status === "auth_required") {
    return false;
  }
  if (now.getTime() < scheduledRunAt(utcDate(now), scheduleTime)) {
    return false;
  }
  if (!dayState?.lastAttemptAt) {
    return true;
  }
  const retryAt = workflowRetryAt(dayState);
  return !retryAt || now >= new Date(retryAt);
}

export function nextRetryAt(now, retryMinutes) {
  return new Date(now.getTime() + retryMinutes * 60_000).toISOString();
}
