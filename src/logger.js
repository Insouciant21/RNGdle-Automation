import { AsyncLocalStorage } from "node:async_hooks";

const sinks = new AsyncLocalStorage();
export const withLogSink = (sink, operation) => sinks.run(sink, operation);

export async function captureLog(entries, operation) {
  return withLogSink((entry) => entries.push(entry), operation);
}

function sanitizedValue(value) {
  if (Array.isArray(value)) return value.map(sanitizedValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => [
      key,
      /password|secret|token|cookie|authorization|api[_-]?key/i.test(key) ? "[redacted]" : sanitizedValue(nestedValue),
    ]),
  );
}

function sanitizedFields(fields) {
  if (!fields || typeof fields !== "object") return {};
  return sanitizedValue(fields);
}

export function errorSummary(error, maxLength = 500) {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/, 1)[0].trim() || "Unknown error";
  return firstLine.length > maxLength ? `${firstLine.slice(0, maxLength - 3)}...` : firstLine;
}

// Safe summary for external alert emails and Monitor-indexed structured fields.
// Unlike errorSummary() (which keeps a first line for the operator dashboard),
// arbitrary third-party / model / upstream messages can embed tokens, cookies,
// emails, or URLs — ONLY fixed code-owned literals plus tightly constrained
// captures or structured error properties ever leave this function.
const KNOWN_EXACT_MESSAGES = new Set([
  "RNGdle authentication is required",
  "RNGdle returned an invalid daily roll payload",
  "RNGdle did not expose the generated roll before the timeout",
  "RNGdle game day changed during the request; retry for the current day",
  "RNGdle game day changed before rolling",
  "RNGdle HTTP request failed or timed out",
  "RNGdle response exceeded the expected size",
  "RNGdle request tried to leave the trusted origin",
  "RNGdle server action returned an unrecognized result",
  "RNGdle did not retain the return-like",
  "RNGdle daily roll changed; refusing to submit a poem for a different roll/day",
  "Saved RNGdle poem differs from the selected draft; check the website",
  "Poem submission could not be confirmed; the next attempt will check the saved poem first",
  "RNGdle achievements payload is invalid",
  "LLM output was incomplete or refused",
  "LLM output must be a nonempty JSON object",
  "Workers AI stream returned an error event",
  "Workers AI stream ended without a completion marker",
  "Workers AI binding AI is not available",
  "Poem quality review was malformed; approval is required before submission",
  "Poem must contain between 1 and 10 tiles (including punctuation)",
  "Poem contains an unknown tile ID",
  "Poem uses the same tile ID more than once",
  "Poem contains a word form absent from the tile's allowed variants",
  "Poem must provide 1–10 exact words in a words array (including punctuation)",
  "Poem uses an unavailable word, variant, or more copies than the tiles permit",
  "Workflow execution lease is no longer valid; discarding stale draft",
  "EMAIL send_email binding is required",
  "LLM request failed; check model ID and Workers AI availability",
]);

const KNOWN_TEMPLATES = [
  [/^RNGdle (\/api\/home|login|server action|session endpoint|achievements endpoint) returned HTTP ([1-5]\d\d)$/,
    (m) => `RNGdle ${m[1]} returned HTTP ${m[2]}`],
  [/^(RNGdle (?:notifications|user rolls|activity hearts) endpoint) returned HTTP ([1-5]\d\d)$/,
    (m) => `${m[1]} returned HTTP ${m[2]}`],
  [/^LLM request failed \(HTTP ([1-5]\d\d)\); check model ID and Workers AI availability$/,
    (m) => `LLM request failed (HTTP ${m[1]}); check model ID and Workers AI availability`],
  [/^Poem submission superseded \((lease-lost|stage-superseded|precondition-changed|utc-date-changed)\)$/,
    (m) => `Poem submission superseded (${m[1]})`],
];

export function alertErrorSummary(error, maxLength = 300) {
  const summary = alertErrorSummaryInner(error);
  return summary.length > maxLength && maxLength > 3 ? `${summary.slice(0, maxLength - 3)}...` : summary;
}

function alertErrorSummaryInner(error) {
  if (error === null || typeof error !== "object") return "Unclassified error";
  if (error?.name === "AuthenticationRequiredError") return "RNGdle authentication is required";

  const raw = error instanceof Error && typeof error.message === "string" ? error.message : "";

  // Model-controlled text enters error.message ONLY via these two poem errors.
  // Handle them by prefix EXCLUSIVELY and return fixed literals + bounded numeric
  // or enum captures — NEVER fall through to generic code/message extraction,
  // regardless of length, newlines (\n or \r), or embedded E_/HTTP substrings.
  if (raw.startsWith("LLM poem validation failed after ")) {
    const match = /^LLM poem validation failed after ([1-9]\d{0,2}) attempts(?=$|:)/.exec(raw);
    return match ? `LLM poem validation failed after ${match[1]} attempts` : "LLM poem validation failed";
  }
  if (raw.startsWith("Poem quality review rejected the candidate")) {
    const dims = [];
    if (/^Poem quality review rejected the candidate \([a-zA-Z, ]*\):/.test(raw)) {
      const inner = /^Poem quality review rejected the candidate \(([a-zA-Z, ]*)\):/.exec(raw)?.[1] ?? "";
      for (const part of inner.split(", ")) {
        if (["understandable", "naturalEnglish", "coherentImage"].includes(part) && dims.length < 3) dims.push(part);
      }
    }
    return dims.length
      ? `Poem quality review rejected the candidate (${dims.join(", ")})`
      : "Poem quality review rejected the candidate";
  }

  // Exact full-string equality only (no trimming or line-slicing of input).
  if (KNOWN_EXACT_MESSAGES.has(raw)) return raw;

  // Dynamic fixed templates: regex must consume 100% of raw (including any
  // trailing newline, which JS `$` alone would otherwise accept).
  for (const [pattern, format] of KNOWN_TEMPLATES) {
    const match = pattern.exec(raw);
    if (match && match[0].length === raw.length) return format(match);
  }

  // Generic fallback: do NOT scan free-text messages for status/code substrings.
  // Structured numeric status and code properties are safe by construction.
  const rawStatus = error?.status ?? error?.statusCode;
  const status = typeof rawStatus === "number" || typeof rawStatus === "string" ? Number(rawStatus) : NaN;
  const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : null;
  // Email Service codes are uppercase identifier tokens (E_VALIDATION_ERROR, ...).
  // Accept from error.code, or at the very start of the message (index 0).
  const leadingCode = /^E_[A-Z][A-Z0-9_]{1,50}(?=$|:|\s)/.exec(raw)?.[0] ?? null;
  const SAFE_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND"]);
  const propCode = typeof error?.code === "string" &&
    (/^E_[A-Z][A-Z0-9_]{1,50}$/.test(error.code) || SAFE_NETWORK_CODES.has(error.code)) ? error.code : null;
  const code = propCode ?? leadingCode;
  const parts = [statusText, code].filter(Boolean);
  if (parts.length > 0) return `Upstream error (${parts.join(", ")})`;
  const name = typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,30}$/.test(error.name) ? error.name : "Error";
  return `${name}: unclassified error`;
}

export function log(level, message, fields = {}) {
  const timestamp = new Date().toISOString();
  const safeFields = sanitizedFields(fields);
  const entry = { timestamp, level, message, fields: safeFields };
  sinks.getStore()?.(entry);
  // Pass the redacted object so Workers Logs indexes level/message/fields directly.
  // Never pass a raw Error/stack: it may contain unredacted request details.
  const output = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  output(entry);
}
