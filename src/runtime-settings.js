// Plain-text Worker variables that live in Durable Object storage instead of
// cloudflare.config.ts. These are the only runtime parameters editable from
// the Control Settings page.

export const SETTINGS_STORAGE_KEY = "settings_overrides";

export const RUNTIME_SETTING_SPECS = [
  { name: "POEM_ENABLED", path: ["poem", "enabled"], type: "boolean", group: "poem",
    label: "Poem generation", description: "Generate and submit a daily poem after each roll. Turning this off saves model quota immediately." },
  { name: "POEM_RETRY_MINUTES", path: ["poem", "retryMinutes"], type: "integer", min: 5, max: 180, group: "poem",
    label: "Poem retry interval", unit: "minutes", description: "Minutes between poem generation retries after a failure." },
  { name: "LLM_THINKING", path: ["llm", "thinking"], type: "enum", options: ["none", "low", "high", "max"], group: "poem",
    label: "Reasoning effort", description: "Thinking budget for Workers AI poem and review calls. Lower effort uses fewer Neurons and finishes faster." },
  { name: "LLM_MAX_TOKENS", path: ["llm", "maxTokens"], type: "integer", min: 2048, max: 16384, group: "poem",
    label: "Max completion tokens", unit: "tokens", description: "Token budget per model call, including reasoning tokens. High or max effort may need a larger budget." },

  { name: "RETRY_MINUTES", path: ["schedule", "retryMinutes"], type: "integer", min: 1, max: 180, group: "workflow",
    label: "RNGdle retry interval", unit: "minutes", description: "Minutes between daily roll retries after a failure." },
  { name: "EMAIL_RETRY_MINUTES", path: ["schedule", "emailRetryMinutes"], type: "integer", min: 1, max: 60, group: "workflow",
    label: "Email retry interval", unit: "minutes", description: "Minutes between result email delivery retries." },

  { name: "RETURN_LIKES_ENABLED", path: ["likes", "enabled"], type: "boolean", group: "likes",
    label: "Return likes", description: "Heart back new heart notifications from other players. Existing like history is kept when paused." },
  { name: "RETURN_LIKES_POLL_MINUTES", path: ["likes", "pollMinutes"], type: "integer", min: 10, max: 1440, group: "likes",
    label: "Poll interval", unit: "minutes", description: "Minutes between checks for new heart notifications." },
  { name: "RETURN_LIKES_MAX_PER_DAY", path: ["likes", "maxPerDay"], type: "integer", min: 1, max: 30, group: "likes",
    label: "Daily return-like cap", unit: "likes", description: "Maximum number of hearts to return per UTC day." },
  { name: "RETURN_LIKES_LOOKBACK_DAYS", path: ["likes", "lookbackDays"], type: "integer", min: 1, max: 30, group: "likes",
    label: "Lookback window", unit: "days", description: "Only return hearts on rolls made within this many days." },
];

const SPEC_BY_NAME = new Map(RUNTIME_SETTING_SPECS.map((spec) => [spec.name, spec]));

export function isRuntimeSettingKey(name) {
  return SPEC_BY_NAME.has(name);
}

function failValue(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

// Strictly validates one candidate value from the API, backup import, or
// storage. Returns the canonical runtime value (boolean, integer, or string).
export function validateSettingValue(name, value) {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) failValue(`Unknown runtime setting: ${name}`);
  if (spec.type === "boolean") {
    if (typeof value !== "boolean") failValue(`${name} must be true or false`);
    return value;
  }
  if (spec.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) failValue(`${name} must be an integer`);
    if (value < spec.min || value > spec.max) failValue(`${name} must be between ${spec.min} and ${spec.max}`);
    return value;
  }
  if (spec.type === "enum") {
    const normalized = value === "disabled" ? "none" : value;
    if (typeof normalized !== "string" || !spec.options.includes(normalized)) {
      failValue(`${name} must be one of ${spec.options.join(", ")}`);
    }
    return normalized;
  }
  failValue(`${name} has an unsupported setting type`);
}

// Parses a settings_overrides JSON blob stored in DO SQLite. Never throws on
// malformed persisted data: unknown or invalid entries are ignored so a bad
// record can never lock the Control console or delete the alarm.
export function sanitizeStoredOverrides(raw) {
  const clean = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  for (const [key, value] of Object.entries(raw)) {
    if (!SPEC_BY_NAME.has(key) || value === null || value === undefined) continue;
    try { clean[key] = validateSettingValue(key, value); } catch {}
  }
  return clean;
}

// Validates a full overrides object coming from a backup import (strict: any
// invalid field rejects the whole import).
export function validateOverridesObject(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) failValue("runtimeOverrides must be an object");
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    clean[key] = validateSettingValue(key, value);
  }
  return clean;
}

// Applies a partial PATCH payload onto current overrides. `null` clears a key.
export function applySettingsPatch(currentOverrides, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) failValue("Settings update must be a JSON object");
  const keys = Object.keys(patch);
  if (keys.length === 0) failValue("Settings update must include at least one field");
  const next = { ...sanitizeStoredOverrides(currentOverrides) };
  for (const key of keys) {
    if (!SPEC_BY_NAME.has(key)) failValue(`Unknown runtime setting: ${key}`);
    const value = patch[key];
    if (value === null) delete next[key];
    else next[key] = validateSettingValue(key, value);
  }
  return next;
}

// Writes validated native overrides onto the raw config tree before
// normalizeConfig runs (normalizeConfig already accepts native booleans and
// integers and re-checks bounds).
export function applyOverridesToRaw(raw, overrides) {
  const clean = sanitizeStoredOverrides(overrides);
  for (const spec of RUNTIME_SETTING_SPECS) {
    if (!Object.hasOwn(clean, spec.name)) continue;
    let node = raw;
    for (const key of spec.path.slice(0, -1)) node = node[key] ??= {};
    node[spec.path.at(-1)] = clean[spec.name];
  }
  return raw;
}

function valueAtPath(config, path) {
  let node = config;
  for (const key of path) node = node?.[key];
  return node;
}

// Builds the Control-facing settings snapshot: effective value, underlying
// base value (Worker var if set, else built-in default), and source.
export function settingsSnapshot(effectiveConfig, baseConfig, overrides) {
  const clean = sanitizeStoredOverrides(overrides);
  const fields = {};
  for (const spec of RUNTIME_SETTING_SPECS) {
    const normalizeDisplay = (val) => (spec.type === "enum" && val === "disabled" ? "none" : val);
    const value = normalizeDisplay(valueAtPath(effectiveConfig, spec.path));
    const baseValue = normalizeDisplay(valueAtPath(baseConfig, spec.path));
    fields[spec.name] = {
      value,
      baseValue,
      source: Object.hasOwn(clean, spec.name) ? "override" : "default",
      type: spec.type,
      group: spec.group,
      label: spec.label,
      description: spec.description,
      ...(spec.unit ? { unit: spec.unit } : {}),
      ...(spec.min !== undefined ? { min: spec.min } : {}),
      ...(spec.max !== undefined ? { max: spec.max } : {}),
      ...(spec.options ? { options: spec.options } : {}),
    };
  }
  return { fields };
}

const RETRY_FIELDS = ["nextRetryAt", "nextRngdleRetryAt", "nextPoemRetryAt", "nextEmailRetryAt"];

// Reconciles today's unfinished workflow state after runtime settings change
// so that saved settings take effect on the very next alarm rather than
// waiting on retry deadlines computed from the previous settings.
export function reconcileDayStateForSettings(state, previousConfig, nextConfig, date, now = new Date()) {
  const day = state?.days?.[date];
  if (!day || day.status === "success" || day.status === "auth_required") return false;
  const prev = previousConfig ?? nextConfig;

  const clearRetries = () => {
    for (const key of RETRY_FIELDS) day[key] = null;
  };
  // UTC-day workflow retries never cross midnight into the next UTC day:
  // clamp deadlines to just before 00:00 UTC so today's email/stage cannot be
  // silently skipped by nextWorkflowWake rolling over to tomorrow.
  const dayEnd = Date.parse(date) + 24 * 60 * 60 * 1000;
  const clampToday = (timestampMs) => Math.min(timestampMs, dayEnd - 60_000);

  if (!nextConfig.poem.enabled && day.status === "poem_pending") {
    day.status = "email_pending";
    clearRetries();
    // Proceed to result delivery shortly after (still a separate I/O stage,
    // never inside this storage transaction) and never past UTC midnight.
    day.nextRetryAt = day.nextEmailRetryAt = new Date(clampToday(now.getTime() + nextConfig.schedule.emailRetryMinutes * 60_000)).toISOString();
    return true;
  }
  // Intentionally one-way for `email_pending`: once a day has reached result
  // delivery, re-enabling poems does NOT move it back to model generation
  // (which could fail and block pending email retries). It takes effect on
  // subsequent days or today's stages that have not entered email delivery yet.

  // Recompute pending retry deadlines for the active retry stage when its
  // interval changed: keep last-attempt + new interval if earlier than before,
  // and never postpone an already scheduled attempt or cross UTC midnight.
  let stage = null, interval = null, prevInterval = null, field = null;
  if ((day.status === "failed" || day.status === "pending" || day.status === "running") && !day.result) {
    stage = "rngdle"; field = "nextRngdleRetryAt";
    interval = nextConfig.schedule.retryMinutes; prevInterval = prev.schedule.retryMinutes;
  } else if (day.status === "poem_pending") {
    stage = "poem"; field = "nextPoemRetryAt";
    interval = nextConfig.poem.retryMinutes; prevInterval = prev.poem.retryMinutes;
  } else if (day.status === "email_pending") {
    stage = "email"; field = "nextEmailRetryAt";
    interval = nextConfig.schedule.emailRetryMinutes; prevInterval = prev.schedule.emailRetryMinutes;
  }
  if (stage && interval !== prevInterval) {
    day.status = stage === "rngdle" ? "failed" : `${stage}_pending`;
    const nowMs = now.getTime();
    const prevDeadline = Date.parse(day[field] ?? day.nextRetryAt);
    const anchor = Number.isFinite(Date.parse(day.lastAttemptAt)) ? Date.parse(day.lastAttemptAt) : nowMs;
    const latestToday = clampToday(nowMs);
    const recomputed = clampToday(anchor + interval * 60_000);
    const target = Number.isFinite(prevDeadline)
      ? Math.min(prevDeadline, Math.max(latestToday, recomputed))
      : Math.max(latestToday, recomputed);
    clearRetries();
    day.nextRetryAt = day[field] = new Date(target).toISOString();
    return true;
  }
  return false;
}
