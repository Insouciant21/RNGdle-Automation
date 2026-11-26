import assert from "node:assert/strict";
import test from "node:test";
import { extractMagicLinks, parseInboundAuthEmail, validateInboundEnvelope } from "../src/inbound-auth.js";

const config = {
  rngdle: { baseUrl: "https://www.rngdle.com", email: "user@outlook.com" },
  inboundAuth: { to: "rngdle-auth@inbox.moeblue.top", from: "user@outlook.com" },
};

test("validateInboundEnvelope enforces configured recipient, sender allowlist, and SPF/DKIM", () => {
  assert.equal(validateInboundEnvelope({ from: "user@outlook.com", to: "rngdle-auth@inbox.moeblue.top" }, { ...config, inboundAuth: {} }).ok, false);
  assert.equal(validateInboundEnvelope({ from: "user@outlook.com", to: "other@inbox.moeblue.top" }, config).ok, false);
  assert.equal(validateInboundEnvelope({ from: "spoof@evil.invalid", to: "rngdle-auth@inbox.moeblue.top" }, config).ok, false);
  assert.equal(validateInboundEnvelope({ from: "user@outlook.com", to: "rngdle-auth@inbox.moeblue.top", authResults: "spf=fail dkim=fail" }, config).ok, false);
  assert.equal(validateInboundEnvelope({ from: "User <user@outlook.com>", to: "<rngdle-auth@inbox.moeblue.top>", authResults: "dkim=pass" }, config).ok, true);
});

test("extractMagicLinks unwraps Outlook Safe Links, decodes HTML, and prioritizes auth URLs", () => {
  const links = extractMagicLinks({
    text: "Home https://www.rngdle.com/ and https://evil.invalid/phish?token=1",
    html: '<a href="https://nam12.safelinks.protection.outlook.com/?url=https%3A%2F%2Fwww.rngdle.com%2Fapi%2Fauth%2Fmagic-link%2Fverify%3Ftoken%3Dxyz%26callbackURL%3D%252F&amp;data=05">Verify</a>',
  }, "https://www.rngdle.com");

  assert.deepEqual(links, ["https://www.rngdle.com/api/auth/magic-link/verify?token=xyz&callbackURL=%2F"]);
});

test("parseInboundAuthEmail parses multipart MIME forwarded by Outlook", async () => {
  const raw = new TextEncoder().encode([
    "From: user@outlook.com",
    "To: rngdle-auth@inbox.moeblue.top",
    "Subject: Fwd: Sign in to RNGdle",
    "MIME-Version: 1.0",
    "Content-Type: multipart/alternative; boundary=\"b1\"",
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Click here: https://www.rngdle.com/api/auth/magic-link/verify?token=mime123",
    "--b1--",
  ].join("\r\n"));

  const parsed = await parseInboundAuthEmail(raw, {
    from: "user@outlook.com",
    to: "rngdle-auth@inbox.moeblue.top",
    authResults: "spf=pass",
  }, config);

  assert.deepEqual(parsed, {
    ok: true,
    links: ["https://www.rngdle.com/api/auth/magic-link/verify?token=mime123"],
  });
});
