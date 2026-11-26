import PostalMime from "postal-mime";
import { isRngdleUrl } from "./rngdle-http.js";

function extractEmailAddress(value) {
  if (typeof value !== "string") return "";
  const bracketed = value.match(/<([^<>@\s]+@[^<>@\s]+)>/);
  const candidate = bracketed ? bracketed[1] : value.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate.toLowerCase() : "";
}

function decodeBasicHtml(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&#38;", "&")
    .replaceAll("&#x26;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function unwrapOutlookSafeLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase().endsWith(".safelinks.protection.outlook.com")) {
      const inner = parsed.searchParams.get("url");
      if (inner) return inner;
    }
  } catch {}
  return rawUrl;
}

function cleanUrlCandidate(candidate) {
  return candidate.replace(/[),.;>'"\]]+$/, "");
}

function isAuthCandidate(urlString) {
  try {
    const url = new URL(urlString);
    if (url.pathname === "/" && !url.search) return false;
    return /\/(api\/auth|auth|magic-link|verify)|[?&](token|code)=/i.test(`${url.pathname}${url.search}`);
  } catch {
    return false;
  }
}

export function extractMagicLinks(parsed, baseUrl) {
  const bodies = [parsed?.text, parsed?.html ? decodeBasicHtml(parsed.html) : ""].filter(
    (part) => typeof part === "string" && part.length > 0,
  );
  const seen = new Set();
  const authLinks = [];
  const otherLinks = [];
  const expectedProtocol = new URL(baseUrl).protocol;

  for (const body of bodies) {
    for (const match of body.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
      const cleaned = cleanUrlCandidate(match[0]);
      const unwrapped = unwrapOutlookSafeLink(cleaned);
      if (!unwrapped.startsWith(expectedProtocol) || !isRngdleUrl(unwrapped, baseUrl)) continue;
      if (seen.has(unwrapped)) continue;
      seen.add(unwrapped);
      if (isAuthCandidate(unwrapped)) authLinks.push(unwrapped);
      else {
        const pathname = new URL(unwrapped).pathname;
        if (pathname !== "/" || new URL(unwrapped).search) otherLinks.push(unwrapped);
      }
    }
  }

  return authLinks.length ? authLinks : otherLinks;
}

export function validateInboundEnvelope({ from, to, authResults = "" }, config) {
  const configuredTo = config.inboundAuth?.to;
  if (!configuredTo) {
    return { ok: false, reason: "Inbound authentication email is not configured" };
  }
  const actualTo = extractEmailAddress(to);
  if (!actualTo || actualTo !== configuredTo.toLowerCase()) {
    return { ok: false, reason: "Inbound recipient does not match configured address" };
  }
  const rawAllowed = config.inboundAuth?.from ?? config.rngdle.email;
  const allowedSenders = rawAllowed
    .split(",")
    .map((entry) => extractEmailAddress(entry))
    .filter(Boolean);
  const actualFrom = extractEmailAddress(from);
  if (!actualFrom || !allowedSenders.includes(actualFrom)) {
    return { ok: false, reason: "Inbound sender is not authorized" };
  }
  if (authResults && !/\b(?:spf|dkim)=pass\b/i.test(authResults)) {
    return { ok: false, reason: "Inbound email failed SPF/DKIM authentication" };
  }
  return { ok: true };
}

export async function parseInboundAuthEmail(raw, envelope, config) {
  const envelopeCheck = validateInboundEnvelope(envelope, config);
  if (!envelopeCheck.ok) return envelopeCheck;

  const parsed = await PostalMime.parse(raw);
  const links = extractMagicLinks(parsed, config.rngdle.baseUrl);
  if (!links.length) {
    return { ok: false, reason: "No valid RNGdle authentication link was found in the email" };
  }
  return { ok: true, links };
}
