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
const KNOWN_ERROR_PATTERNS = [
  /^RNGdle authentication is required$/,
  /^RNGdle returned an invalid daily roll payload$/,
  /^RNGdle did not expose the generated roll before the timeout$/,
  /^RNGdle game day changed (?:during the request; retry for the current day|before rolling)$/,
  /^RNGdle (?:\/api\/home|login|server action|session endpoint|achievements endpoint|action poll|likes endpoint) returned HTTP [1-5]\d\d$/,
  /^[A-Za-z0-9 _/-]{1,60} returned HTTP [1-5]\d\d$/,
  /^RNGdle HTTP request failed or timed out$/,
  /^RNGdle response exceeded the expected size$/,
  /^RNGdle request tried to leave the trusted origin$/,
  /^RNGdle server action returned an unrecognized result$/,
  /^RNGdle did not retain the return-like$/,
  /^RNGdle daily roll changed; refusing to submit a poem for a different roll\/day$/,
  /^Saved RNGdle poem differs from the selected draft; check the website$/,
  /^Poem submission could not be confirmed; the next attempt will check the saved poem first$/,
  /^RNGdle achievements payload is invalid$/,
  /^LLM request failed(?: \(HTTP [1-5]\d\d\))?; check model ID and Workers AI availability$/,
  /^LLM output was incomplete or refused$/,
  /^LLM output must be a nonempty JSON object$/,
  /^Workers AI stream (?:returned an error event|ended without a completion marker)$/,
  /^Workers AI binding AI is not available$/,
  /^LLM poem validation failed after [1-9]\d? attempts: /,
  /^Poem quality review was malformed; approval is required before submission$/,
  /^Poem quality review rejected the candidate \([a-z, ]*\):/,
  /^Poem (?:must contain between 1 and 10 tiles \(including punctuation\)|contains an unknown tile ID|uses the same tile ID more than once|contains a word form absent from the tile's allowed variants|must provide 1–10 exact words in a words array \(including punctuation\)|uses an unavailable word, variant, or more copies than the tiles permit)$/,
  /^Poem submission superseded \([a-z-]+\)$/,
  /^Workflow execution lease is no longer valid; discarding stale draft$/,
  /^EMAIL send_email binding is required$/,
];

export function alertErrorSummary(error, maxLength = 300) {
  if (error === null || typeof error !== "object") return "Unclassified error";
  if (error?.name === "AuthenticationRequiredError") return "RNGdle authentication is required";
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const firstLine = raw.split(/\r?\n/, 1)[0].trim();
  if (!firstLine || firstLine.length > 240) return "Unclassified error";
  if (KNOWN_ERROR_PATTERNS.some((pattern) => pattern.test(firstLine))) {
    const safe = firstLine.replace(/https?:\/\/\S+/gi, "[url]");
    return safe.length > maxLength ? `${safe.slice(0, maxLength - 3)}...` : safe;
  }
  const emailCode = /\b(E_[A-Z0-9_]{2,60})\b/.exec(firstLine)?.[1];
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
