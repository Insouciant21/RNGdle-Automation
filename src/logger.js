import { AsyncLocalStorage } from "node:async_hooks";

const sinks = new AsyncLocalStorage();
export const withLogSink = (sink, operation) => sinks.run(sink, operation);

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
// arbitrary third-party / upstream messages can embed tokens, cookies, emails,
// or URLs — only known application-owned templates and bounded metadata pass.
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

// Dynamic templates must be fully anchored ($) and construct their output from
// code-owned literals plus tightly constrained captures ONLY — never pass through
// free text appended after ":" (e.g. model-generated review.problems or nested
// failure.message inside `LLM poem validation failed after N attempts: ...`).
const KNOWN_TEMPLATES = [
  [/^RNGdle (\/api\/home|login|server action|session endpoint|achievements endpoint) returned HTTP ([1-5]\d\d)$/,
    (m) => `RNGdle ${m[1]} returned HTTP ${m[2]}`],
  [/^(RNGdle (?:notifications|user rolls|activity hearts) endpoint) returned HTTP ([1-5]\d\d)$/,
    (m) => `${m[1]} returned HTTP ${m[2]}`],
  [/^LLM request failed \(HTTP ([1-5]\d\d)\); check model ID and Workers AI availability$/,
    (m) => `LLM request failed (HTTP ${m[1]}); check model ID and Workers AI availability`],
  [/^LLM poem validation failed after ([1-5]) attempts(?:: [^\r\n]*)?$/,
    (m) => `LLM poem validation failed after ${m[1]} attempts`],
  [/^Poem quality review rejected the candidate \(((?:understandable|naturalEnglish|coherentImage)(?:, (?:understandable|naturalEnglish|coherentImage)){0,2})?\): [^\r\n]*$/,
    (m) => `Poem quality review rejected the candidate (${m[1] ?? ""})`],
  [/^Poem submission superseded \((lease-lost|stage-superseded|precondition-changed|utc-date-changed)\)$/,
    (m) => `Poem submission superseded (${m[1]})`],
];

function summarizeSafeFirstLine(firstLine) {
  if (KNOWN_EXACT_MESSAGES.has(firstLine)) return firstLine;
  for (const [pattern, format] of KNOWN_TEMPLATES) {
    const match = pattern.exec(firstLine);
    if (match) return format(match);
  }
  return null;
}

export function alertErrorSummary(error, maxLength = 300) {
  if (error === null || typeof error !== "object") return "Unclassified error";
  if (error?.name === "AuthenticationRequiredError") return "RNGdle authentication is required";
  const raw = error instanceof Error ? error.message : "";
  const firstLine = raw.split(/\r?\n/, 1)[0].trim();
  if (firstLine && firstLine.length <= 400) {
    const known = summarizeSafeFirstLine(firstLine);
    if (known) return known.length > maxLength ? `${known.slice(0, maxLength - 3)}...` : known;
  }
  const emailCode = /(?:^|[^A-Z0-9_])(E_[A-Z0-9_]{2,60})(?:$|[^A-Z0-9_])/.exec(firstLine)?.[1];
  const httpMatch = /\bHTTP(?:\s+status)?\s*([1-5]\d\d)\b/i.exec(firstLine);
  const status = Number(error?.status ?? error?.statusCode);
  const statusText = Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP ${status}`
    : httpMatch ? `HTTP ${httpMatch[1]}` : null;
  const parts = [statusText, emailCode].filter(Boolean);
  if (parts.length > 0) return `Upstream error (${parts.join(", ")})`;
  const name = typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name) ? error.name : "Error";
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
