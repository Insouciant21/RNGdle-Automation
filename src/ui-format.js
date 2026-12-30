import { badgeRarity, normalizeRarity, rarityLabel } from "./rarity.js";
import { DAILY_RUN_TIME } from "./schedule.js";

export { rarityLabel };

const RUN_STATUS_META = {
  success: { label: "Completed", tone: "success" },
  pending: { label: "Scheduled", tone: "neutral" },
  running: { label: "Rolling", tone: "active" },
  poem_pending: { label: "Poem pending", tone: "active" },
  failed: { label: "Retrying", tone: "warning" },
  auth_required: { label: "Auth required", tone: "danger" },
};

export function resolveRarity(value) {
  return normalizeRarity(value);
}

export function resolveBadgeRarity(badge) {
  const explicit = normalizeRarity(badge?.rarity);
  return explicit !== "unknown" ? explicit : badgeRarity(badge?.score);
}

export function formatCount(value) {
  if (value === null || value === undefined || value === "") return "-";
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric.toLocaleString("en-US") : "-";
}

export function formatUtcTimestamp(value, { seconds = false } = {}) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${seconds ? iso.slice(11, 19) : iso.slice(11, 16)} UTC`;
}

export function formatLocalTooltip(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `Local: ${date.toLocaleString()}`;
}

export function formatRelativeHint(value, nowMs = Date.now()) {
  if (!value) return "";
  const target = Date.parse(value);
  if (!Number.isFinite(target)) return "";
  const diffMinutes = Math.round((target - nowMs) / 60_000);
  if (Math.abs(diffMinutes) < 1) return target >= nowMs ? "due now" : "just now";
  if (diffMinutes > 0) {
    if (diffMinutes < 60) return `in ${diffMinutes}m`;
    const hours = Math.floor(diffMinutes / 60);
    const mins = diffMinutes % 60;
    return mins ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  }
  const abs = Math.abs(diffMinutes);
  if (abs < 60) return `${abs}m ago`;
  const hours = Math.floor(abs / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export function nextScheduledUtcIso(scheduleTime = "01:00", nowMs = Date.now()) {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  const todayTarget = Date.parse(`${date}T${scheduleTime}:00Z`);
  if (Number.isFinite(todayTarget) && nowMs < todayTarget) {
    return new Date(todayTarget).toISOString();
  }
  const tomorrowDate = new Date(Date.parse(date) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return `${tomorrowDate}T${scheduleTime}:00.000Z`;
}

export function runStatusInfo(status) {
  return RUN_STATUS_META[status] ?? { label: status || "No runs", tone: "neutral" };
}

const EMAIL_STATUS_META = {
  sent: { label: "Sent", tone: "is-sent", state: "done", note: "Sent" },
  delivery_unknown: { label: "Check", tone: "is-warning", state: "failed", note: "Unconfirmed · verify before resending" },
  sending: { label: "Sending", tone: "is-pending", state: "active", note: "Sending…" },
  retry: { label: "Retry", tone: "is-pending", state: "failed", note: "Retry scheduled" },
  disabled: { label: "Off", tone: "", state: "disabled", note: "Automatic email off" },
  unconfigured: { label: "Not set", tone: "", state: "disabled", note: "Email delivery is not configured" },
  not_sent: { label: "Not sent", tone: "", state: "disabled", note: "Not sent" },
  pending: { label: "Pending", tone: "is-pending", state: "pending", note: "Pending" },
};

export function emailStatusInfo(delivery, mail) {
  const status = delivery?.emailState ?? (mail?.enabled === false ? "disabled" : mail?.configured === false ? "unconfigured" : null);
  const entry = EMAIL_STATUS_META[status] ?? { label: "-", tone: "", state: "pending", note: "After daily run" };
  const note = status === "sent" && delivery.emailSentAt ? formatUtcTimestamp(delivery.emailSentAt) : entry.note;
  return { ...entry, note };
}

export function stepSymbol(state) {
  return state === "done" ? "✓" : state === "active" ? "●" : state === "failed" || state === "waiting" ? "!" : state === "disabled" ? "–" : "○";
}

function retryTargetIso(statusState, nextRetryAt, scheduleTime, nowMs = Date.now()) {
  if (statusState !== "authenticated") return null;
  return nextRetryAt ?? nextScheduledUtcIso(scheduleTime, nowMs);
}

export function scheduleHint(statusState, nextRetryAt, scheduleTime, nowMs = Date.now()) {
  if (statusState === "idle") return "Paused";
  if (statusState === "waiting") return "Paused for login";
  const target = retryTargetIso(statusState, nextRetryAt, scheduleTime, nowMs);
  return target ? `Next ${formatRelativeHint(target, nowMs)}` : "";
}

/**
 * Computes visual step state (`done` | `active` | `failed` | `waiting` | `disabled` | `pending`)
 * for the workflow so SSR and client polling render identically.
 */
export function pipelineStages(latest, schedule) {
  const poemEnabled = Boolean(schedule?.poemEnabled);
  const scheduleLabel = `${schedule?.time ?? DAILY_RUN_TIME} ${schedule?.timezone ?? "UTC"}`;
  if (!latest) {
    return {
      roll: { state: "pending", note: `Awaiting ${scheduleLabel}` },
      poem: { state: poemEnabled ? "pending" : "disabled", note: poemEnabled ? "Queued after roll" : "Disabled" },
    };
  }

  const isAuth = latest.status === "auth_required";
  const rollDone = Boolean(latest.rolledAt) || ["poem_pending", "success"].includes(latest.status);
  const rollState = rollDone
    ? "done"
    : isAuth
      ? "waiting"
      : latest.status === "failed"
        ? "failed"
        : latest.status === "running"
          ? "active"
          : "pending";
  const rollNote = rollDone
    ? latest.rolledAt ? formatUtcTimestamp(latest.rolledAt) : "Done"
    : latest.nextRngdleRetryAt
      ? `Retry ${formatUtcTimestamp(latest.nextRngdleRetryAt)}`
      : isAuth
        ? "Paused for login"
        : "Pending";

  let poemState = "disabled";
  let poemNote = "Disabled";
  const poemDone = Boolean(latest.hasPoem || latest.poemSubmittedAt);
  if (poemDone || (poemEnabled && latest.status !== "success")) {
    poemState = poemDone
      ? "done"
      : !rollDone
        ? "pending"
        : isAuth
          ? "waiting"
          : latest.status === "poem_pending"
            ? latest.nextPoemRetryAt ? "failed" : "active"
            : "pending";
    poemNote = poemDone
      ? latest.poemModel
        ? `${latest.poemModel} · ${latest.poemSubmittedAt ? formatUtcTimestamp(latest.poemSubmittedAt) : "Done"}`
        : latest.poemSubmittedAt ? formatUtcTimestamp(latest.poemSubmittedAt) : "Done"
      : latest.nextPoemRetryAt
        ? `Retry ${formatUtcTimestamp(latest.nextPoemRetryAt)}`
        : latest.hasPoemDraft
          ? "Draft saved"
          : isAuth && rollDone
            ? "Paused for login"
            : "After roll";
  }

  return {
    roll: { state: rollState, note: rollNote },
    poem: { state: poemState, note: poemNote },
  };
}
