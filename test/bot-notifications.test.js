import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { BotNotifications, botGatewayConfig, buildBotReport, handleBotGateway } from "../src/cloud/bot-notifications.js";
import { AutomationService } from "../src/cloud/service.js";
import { MemoryStorage } from "./helpers/cloud-fixture.js";

const now = Date.parse("2026-12-30T01:01:00Z");
const date = "2026-12-30";
const env = {
  BOT_GATEWAY_URL: "https://bot.example.test",
  BOT_GATEWAY_SIGNING_SECRET: "test-signing-secret",
  BOT_GATEWAY_API_TOKEN: "test-api-token",
};
const config = botGatewayConfig(env);
const recipient = { id: "a".repeat(64), platform: "telegram", botId: "tg", targetId: "54321", senderId: "12345", threadId: 21 };
const report = { rolledAt: now + 1000, text: "RNGdle 日报" };
const readReport = async () => report;

function envelope(code) {
  return {
    version: 1,
    deliveryId: "tg:321",
    timestamp: new Date(now).toISOString(),
    bot: { id: recipient.botId, platform: recipient.platform },
    event: {
      type: "message.created",
      scene: "c2c",
      sender: { id: recipient.senderId },
      conversation: { id: recipient.targetId, threadId: recipient.threadId },
      command: { name: "bind", args: [code] },
    },
  };
}

function signed(body, action, time = now) {
  const raw = Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(time / 1000));
  const signature = createHmac("sha256", env.BOT_GATEWAY_SIGNING_SECRET).update(timestamp + ".").update(raw).digest("hex");
  return [new Headers({
    "x-gateway-action": action,
    "x-gateway-timestamp": timestamp,
    "x-gateway-signature": `v1=${signature}`,
    "x-gateway-delivery-id": body.deliveryId ?? "ping",
  }), raw];
}

function link(service, to = recipient) {
  return service.command({ name: "bind", code: service.issueCode().code, recipient: to, eventAt: now });
}

test("gateway publishes private commands and verifies timestamp and exact body before routing", async () => {
  const called = [];
  const handle = (command) => { called.push(command); return "绑定成功"; };
  const verified = (...args) => handleBotGateway(...args, env.BOT_GATEWAY_SIGNING_SECRET, handle, now);
  const health = await verified(...signed({ version: 1, type: "ping", workerId: "rngdle" }, "ping"));
  assert.deepEqual((await health.json()).manifest.commands.map(({ name, scenes }) => [name, scenes]),
    [["bind", ["c2c"]], ["unbind", ["c2c"]]]);
  const payload = envelope("a-code");
  const [headers, body] = signed(payload, "event");
  assert.equal((await verified(headers, Buffer.concat([body, Buffer.from(" ")]))).status, 401);
  assert.equal((await verified(...signed(payload, "event", now - 301_000))).status, 401);
  assert.equal((await verified(...signed({ ...payload, event: { ...payload.event, scene: "group" } }, "event"))).status, 204);
  assert.equal(called.length, 0);
  const result = await verified(headers, body);
  assert.equal((await result.json()).action, "reply");
  assert.deepEqual(called.map(({ recipient: { senderId, targetId, threadId } }) => ({ senderId, targetId, threadId })),
    [{ senderId: "12345", targetId: "54321", threadId: 21 }]);
});

test("link codes are short-lived and consumed once, and only the bound sender can unbind", () => {
  let clock = now;
  const service = new BotNotifications(new MemoryStorage(), { now: () => clock });
  const { code } = service.issueCode();
  clock += 10 * 60_000;
  assert.match(service.command({ name: "bind", code, recipient, eventAt: now }), /过期/);
  const current = service.issueCode().code;
  assert.match(service.command({ name: "bind", code: current, recipient, eventAt: clock }), /绑定成功/);
  assert.match(service.command({ name: "bind", code: current, recipient, eventAt: clock }), /已使用/);
  service.command({ name: "unbind", recipient: { ...recipient, senderId: "other" }, eventAt: clock });
  service.command({ name: "unbind", recipient, eventAt: now });
  assert.equal(service.bindings().length, 1);
  service.command({ name: "unbind", recipient, eventAt: clock });
  assert.deepEqual(service.bindings(), []);
});

test("watchdog and workflow invocations share one delivery claim per day and recipient", async () => {
  const storage = new MemoryStorage();
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const fetcher = async (url, request) => {
    calls.push({ url, request });
    await pending;
    return Response.json({ ok: true, messageId: "sent" });
  };
  const service = new BotNotifications(storage, { now: () => now, fetcher });
  link(service);
  const first = service.publish(config, date, readReport);
  await service.publish(config, date, readReport);
  assert.equal(calls.length, 1);
  release();
  await first;
  const reopened = new BotNotifications(storage, { now: () => now, fetcher });
  await reopened.publish(config, date, readReport);
  assert.equal(calls.length, 1);
  const { url, request } = calls[0];
  assert.equal(url, "https://bot.example.test/v1/bots/tg/messages");
  assert.equal(request.headers.Authorization, "Bearer test-api-token");
  assert.equal(request.redirect, "manual");
  assert.ok(request.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(request.body), { scene: "c2c", targetId: "54321", threadId: 21, message: { type: "text", text: report.text } });
  assert.deepEqual(reopened.bindings()[0].delivery, { date, status: "sent" });
});

test("only definite temporary rejections retry with the same payload and key", async () => {
  let clock = now;
  const calls = [];
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => clock,
    fetcher: async (_url, request) => {
      calls.push(request);
      return calls.length === 1 ? Response.json({
        code: "DELIVERY_RETRYABLE", deliveryState: "rejected", retryable: true, retryAfter: 120,
      }, { status: 503 }) : Response.json({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" }, { status: 502 });
    },
  });
  link(service);
  await service.publish(config, date, readReport);
  clock += 119_000;
  await service.publish(config, date, readReport);
  assert.equal(calls.length, 1);
  clock += 1000;
  await service.publish(config, date, async () => ({ ...report, text: "changed after first attempt" }));
  clock += 60 * 60_000;
  await service.publish(config, date, readReport);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers["Idempotency-Key"], calls[1].headers["Idempotency-Key"]);
  assert.equal(calls[0].body, calls[1].body);
  assert.equal(service.bindings()[0].delivery.status, "unknown");
});

test("revoke and opt-in cutoffs are checked immediately before a gateway send", async () => {
  let clock = now;
  let attempts = 0;
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => clock,
    fetcher: async () => { attempts++; return Response.json({ ok: true }); },
  });
  link(service);
  await service.publish(config, date, async () => {
    service.revoke(recipient.id);
    return report;
  });
  clock = report.rolledAt + 1000;
  link(service);
  await service.publish(config, date, readReport);
  assert.equal(attempts, 0);
});

test("a chat rebound after the roll does not keep a retry alarm scheduled", async () => {
  let clock = now;
  let attempts = 0;
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => clock,
    fetcher: async () => {
      attempts++;
      return Response.json({ code: "DELIVERY_RETRYABLE", deliveryState: "rejected", retryable: true, retryAfter: 60 }, { status: 503 });
    },
  });
  link(service);
  const retryAt = await service.publish(config, date, readReport);
  assert.equal(retryAt, now + 60_000);

  clock = report.rolledAt + 1000;
  link(service);
  assert.equal(await service.publish(config, date, readReport), null);
  clock = retryAt + 1000;
  assert.equal(await service.publish(config, date, readReport), null);
  assert.equal(attempts, 1);
});

test("primary exposes today's completed roll and optional poem independently of email, pause and PITR permitting", async () => {
  let blocked = false;
  const service = new AutomationService(new MemoryStorage(), {
    CONTROL_PUBLIC_URL: "https://control.example.com", RNGDLE_EMAIL: "player@example.invalid",
  }, {
    now: () => new Date(now),
    fetchAchievements: async () => null,
    pit: { snapshot: async () => ({ blocked }) },
  });
  await service.storage.put("meta", { paused: false });
  const day = {
    result: {
      number: 42,
      rarity: "epic",
      earnedEp: 34_567,
      totalEp: 45_678,
      poem: "a poem",
      badges: [{ label: "Prime", emoji: "✨", score: 1_000, isNew: true, isScoring: true }],
    },
    rolledAt: new Date(now).toISOString(),
  };
  await service.storage.mutateDay(date, () => ({ next: { ...day, status: "poem_pending" } }));
  assert.equal(await service.rpcBotReport(date), null);
  // Legacy email_pending already has a completed report.
  await service.storage.mutateDay(date, () => ({ next: { ...day, status: "email_pending" } }));
  assert.ok(await service.rpcBotReport(date));
  await service.storage.mutateDay(date, () => ({
    next: {
      ...day,
      status: "email_pending",
      achievementsCheckedAt: new Date(now).toISOString(),
      achievements: {
        profileUrl: "https://www.rngdle.com/u/player#achievements",
        newlyUnlocked: [{ name: "First Epic" }],
        poetry: { total: 10, currentRun: 3, bestRun: 7 },
      },
    },
  }));
  const reportPayload = await service.rpcBotReport(date);
  assert.match(reportPayload.text, /42 · Epic · \+34,567 EP[\s\S]*a poem/);
  assert.equal(reportPayload.messages.qq.format, "markdown");
  assert.match(reportPayload.messages.qq.text, /\*\*42\*\* · 🟣 \*\*Epic\*\*[\s\S]*First Epic/);
  assert.equal(reportPayload.messages.telegram.extraBody.parse_mode, "HTML");
  assert.match(reportPayload.messages.telegram.text, /<code>42<\/code>[\s\S]*成就墙/);
  // Terminal status still publishes even if achievementsCheckedAt is absent.
  await service.storage.mutateDay(date, () => ({ next: { ...day, status: "success" } }));
  assert.ok(await service.rpcBotReport(date));
  assert.equal(await service.rpcBotReport("2026-12-29"), null);
  blocked = true;
  assert.equal(await service.rpcBotReport(date), null);
  blocked = false;
  await service.storage.put("meta", { paused: true });
  assert.equal(await service.rpcBotReport(date), null);
});

test("buildBotReport formats QQ Markdown and Telegram HTML safely with escaping and badge limits", () => {
  const badges = Array.from({ length: 7 }, (_, index) => ({
    label: index === 0 ? "Badge <A> & *B* [x]" : `Badge ${index + 1}`,
    emoji: "✨",
    score: (7 - index) * 1000,
    isNew: index === 0,
    isScoring: index !== 6,
  }));
  const built = buildBotReport(date, {
    number: 988730,
    rarity: "rare",
    earnedEp: 15_871,
    totalEp: 3_124_674,
    poem: "line *one* <tag>\nline _two_ & more",
    badges,
  }, {
    achievements: {
      profileUrl: "https://evil.example/phish",
      newlyUnlocked: [{ name: "Star <1> *x*" }],
      poetry: { total: 104, currentRun: 4, bestRun: 98 },
    },
  });

  // QQ native Markdown: top 5 badges + rest summary (excluding non-scoring badge from EP sum), no URLs, escaped syntax.
  assert.equal(built.messages.qq.format, "markdown");
  assert.match(built.messages.qq.text, /^### 🎲 RNGdle 日报 · 2026-12-30 UTC/m);
  assert.match(built.messages.qq.text, /\*\*Badge \\<A\\> & \\\*B\\\* \\\[x\\\]\*\* `NEW` · \+7,000 EP/);
  assert.match(built.messages.qq.text, /其余 2 枚徽章（计分 \+2,000 EP）/);
  assert.match(built.messages.qq.text, /> \*line \\\*one\\\* \\<tag\\>\*\n> \*line \\_two\\_ & more\*/);
  assert.match(built.messages.qq.text, /写诗 \*\*104\*\* 篇 · 连续 \*\*4\*\* 天（最高 98 天）/);
  assert.doesNotMatch(built.messages.qq.text, /https?:\/\//);

  // Telegram HTML: expandable blockquote for >3 badges, escaped HTML, rejects untrusted profileUrl.
  assert.deepEqual(built.messages.telegram.extraBody, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
  assert.match(built.messages.telegram.text, /<blockquote expandable>[\s\S]*Badge &lt;A&gt; &amp; \*B\* \[x\][\s\S]*Badge 7[\s\S]*\(不计分\)[\s\S]*<\/blockquote>/);
  assert.match(built.messages.telegram.text, /<blockquote><i>line \*one\* &lt;tag&gt;\nline _two_ &amp; more<\/i><\/blockquote>/);
  assert.match(built.messages.telegram.text, /<a href="https:\/\/www\.rngdle\.com">打开 RNGdle<\/a>/);
  assert.doesNotMatch(built.messages.telegram.text, /evil\.example/);
});

test("publish sends platform-specific rich messages and falls back to plain text on QQ Markdown rejection", async () => {
  let clock = now;
  const qqRecipient = { id: "b".repeat(64), platform: "qq", botId: "qq-main", targetId: "openid-1", senderId: "openid-1" };
  const richReport = {
    rolledAt: now + 1000,
    ...buildBotReport(date, { number: 123456, rarity: "rare", earnedEp: 10_000, totalEp: 50_000, poem: "hello" }),
  };
  const calls = [];
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => clock,
    fetcher: async (url, request) => {
      calls.push({ url, headers: request.headers, body: JSON.parse(request.body) });
      // 1st call: QQ markdown rejected -> triggers plain fallback (2nd call) which asks for retry -> 3rd call succeeds on retry.
      if (url.includes("/qq-main/")) {
        if (calls.filter((c) => c.url.includes("/qq-main/")).length === 1) {
          return Response.json({ ok: false, code: "DELIVERY_REJECTED", deliveryState: "rejected", retryable: false }, { status: 422 });
        }
        if (calls.filter((c) => c.url.includes("/qq-main/")).length === 2) {
          return Response.json({ code: "DELIVERY_RETRYABLE", deliveryState: "rejected", retryable: true, retryAfter: 60 }, { status: 503 });
        }
      }
      return Response.json({ ok: true, messageId: "ok" });
    },
  });
  link(service, recipient);
  link(service, qqRecipient);
  await service.publish(config, date, async () => richReport);

  // Telegram received HTML rich text once.
  const tgCalls = calls.filter((c) => c.url.includes("/tg/"));
  assert.equal(tgCalls.length, 1);
  assert.equal(tgCalls[0].body.message.extraBody.parse_mode, "HTML");

  // QQ tried markdown first, fell back to plain text with :plain key, got retryable 503.
  const qqCalls = calls.filter((c) => c.url.includes("/qq-main/"));
  assert.equal(qqCalls.length, 2);
  assert.equal(qqCalls[0].body.message.format, "markdown");
  assert.equal(qqCalls[0].headers["Idempotency-Key"], `rngdle:${date}:${qqRecipient.id}`);
  assert.equal(qqCalls[1].body.message.format, undefined);
  assert.equal(qqCalls[1].body.message.text, richReport.text);
  assert.equal(qqCalls[1].headers["Idempotency-Key"], `rngdle:${date}:${qqRecipient.id}:plain`);

  // Retry after 60s stays on plain text with the exact same :plain Idempotency-Key.
  clock += 60_000;
  await service.publish(config, date, async () => richReport);
  const qqRetry = calls.filter((c) => c.url.includes("/qq-main/"));
  assert.equal(qqRetry.length, 3);
  assert.equal(qqRetry[2].headers["Idempotency-Key"], qqRetry[1].headers["Idempotency-Key"]);
  assert.deepEqual(qqRetry[2].body, qqRetry[1].body);
  assert.equal(service.bindings().find((b) => b.id === qqRecipient.id).delivery.status, "sent");
});

test("publish does not fall back to plain text when QQ refuses recipient or quota", async () => {
  const qqRecipient = { id: "c".repeat(64), platform: "qq", botId: "qq-main", targetId: "openid-2", senderId: "openid-2" };
  const richReport = {
    rolledAt: now + 1000,
    ...buildBotReport(date, { number: 777, rarity: "common", earnedEp: 2000, totalEp: 9000 }),
  };
  let attempts = 0;
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => now,
    fetcher: async () => {
      attempts++;
      return Response.json({
        ok: false, code: "DELIVERY_REJECTED", deliveryState: "rejected", retryable: false, platformCode: 40054013,
      }, { status: 422 });
    },
  });
  link(service, qqRecipient);
  await service.publish(config, date, async () => richReport);
  assert.equal(attempts, 1);
  assert.equal(service.bindings()[0].delivery.status, "rejected");
});

test("email and Bot channel switches independently select delivery without changing the core result", async () => {
  for (const [emailEnabled, botEnabled, mailConfigured = true] of [
    [false, false], [true, false], [false, true], [true, true], [true, true, false],
  ]) {
    let emails = 0, messages = 0, snapshots = 0;
    const service = new AutomationService(new MemoryStorage(), {
      CONTROL_PUBLIC_URL: "https://control.example.com", RNGDLE_EMAIL: "player@example.invalid",
      MAIL_FROM: mailConfigured ? "sender@example.invalid" : undefined,
      MAIL_TO: mailConfigured ? "recipient@example.invalid" : undefined,
      EMAIL: { send: async () => { emails++; return { messageId: "ok" }; } },
      POEM_ENABLED: "false",
    }, {
      now: () => new Date(now),
      getRoll: async () => ({ number: 17, earnedEp: 1, totalEp: 10, badges: [] }),
      fetchAchievements: async () => { snapshots++; return null; },
    });
    await service.storage.put("meta", { paused: false });
    await service.updateSettings({ EMAIL_NOTIFICATIONS_ENABLED: emailEnabled, BOT_NOTIFICATIONS_ENABLED: botEnabled });
    const settings = await service.settingsPayload();
    assert.equal(settings.fields.EMAIL_NOTIFICATIONS_ENABLED.value, emailEnabled);
    assert.equal(settings.fields.BOT_NOTIFICATIONS_ENABLED.value, botEnabled);

    const bot = new BotNotifications(new MemoryStorage(), {
      now: () => now - 1000,
      fetcher: async () => { messages++; return Response.json({ ok: true }); },
    });
    link(bot);
    assert.equal((await service.runWorkflowStageStep(date, "rngdle", "roll")).action, "finish");
    assert.equal(emails + messages + snapshots, 0);
    await Promise.all([service.rpcEmailNotifications(date), bot.publish(config, date, () => service.rpcBotReport(date))]);
    assert.equal(emails, Number(emailEnabled && mailConfigured));
    assert.equal(messages, Number(botEnabled));
    assert.equal(snapshots, Number((emailEnabled && mailConfigured) || botEnabled));
    assert.equal(bot.bindings().length, 1);
    assert.equal((await service.day(date)).status, "success");
  }
});

test("a pending or rejected email leaves Bot delivery and the workflow free to finish", async () => {
  let startMail, releaseMail;
  const started = new Promise((resolve) => { startMail = resolve; });
  const gate = new Promise((resolve) => { releaseMail = resolve; });
  let emailCalls = 0;
  const service = new AutomationService(new MemoryStorage(), {
    CONTROL_PUBLIC_URL: "https://control.example.com", RNGDLE_EMAIL: "player@example.invalid",
    MAIL_FROM: "sender@example.invalid", MAIL_TO: "recipient@example.invalid",
    EMAIL: { send: async () => {
      emailCalls++;
      startMail();
      await gate;
      throw new Error("Recipient address is not allowed");
    } },
  }, { now: () => new Date(now), fetchAchievements: async () => null });
  await service.storage.put("meta", { paused: false });
  await service.storage.ensureDay(date, {
    status: "success", result: { number: 22, earnedEp: 1, totalEp: 10, badges: [] },
    rolledAt: new Date(now).toISOString(),
  });
  const mail = service.rpcEmailNotifications(date);
  try {
    await started;
    const bot = new BotNotifications(new MemoryStorage(), {
      now: () => now - 1000, fetcher: async () => Response.json({ ok: true }),
    });
    link(bot);
    await bot.publish(config, date, () => service.rpcBotReport(date));
    assert.equal(bot.bindings()[0].delivery.status, "sent");
    assert.equal((await service.readWorkflowState(date)).action, "finish");
    assert.equal(emailCalls, 1);
    const liveLease = await service.rpcEmailNotifications(date);
    assert.ok(liveLease > now);
    assert.equal(emailCalls, 1);
    assert.equal((await service.rpcOverview()).latest.emailState, "sending");
  } finally {
    releaseMail();
  }
  assert.equal(await mail, now + 60_000);
  assert.equal((await service.rpcOverview()).latest.emailState, "retry");
  assert.equal((await service.day(date)).status, "success");
  await service.updateSettings({ EMAIL_NOTIFICATIONS_ENABLED: false });
  assert.equal(await service.rpcEmailNotifications(date), null);
  assert.equal((await service.rpcOverview()).latest.emailState, "disabled");
});

test("postResult uses a Workers-compatible redirect policy and clears its timeout timer", async (t) => {
  const clearTimeoutSpy = t.mock.method(globalThis, "clearTimeout");
  const calls = [];
  const service = new BotNotifications(new MemoryStorage(), {
    now: () => now,
    fetcher: async (url, request) => {
      calls.push(request);
      // Mirror the Workers runtime guard that rejected `redirect: "error"`.
      if (request.redirect === "error") {
        throw new TypeError('Invalid redirect value. Use "follow" or "manual".');
      }
      return Response.json({ ok: true, messageId: "m1" });
    },
  });
  link(service);
  await service.publish(config, date, readReport);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, "manual");
  assert.equal(service.bindings()[0].delivery.status, "sent");
  assert.ok(clearTimeoutSpy.mock.callCount() >= 1, "timeout timer must be cleared after fetch settles");
});

test("bot delivery distinguishes pre-send failures, unknown transport failures, and records console logs", async (t) => {
  const warnSpy = t.mock.method(console, "warn");
  const errorSpy = t.mock.method(console, "error");
  const infoSpy = t.mock.method(console, "log");

  // 1. Pre-flight request construction failure (invalid header newline): marks
  //    `failed`, never calls fetcher, and still processes remaining recipients.
  let dispatched = 0;
  const localFail = new BotNotifications(new MemoryStorage(), {
    now: () => now,
    fetcher: async () => { dispatched++; return Response.json({ ok: true }); },
  });
  link(localFail);
  await localFail.publish({ ...config, apiToken: "broken\ntoken" }, date, readReport);
  assert.equal(dispatched, 0, "pre-flight Request() validation failure must never call fetcher");
  assert.equal(localFail.bindings()[0].delivery.status, "failed");
  assert.ok(errorSpy.mock.calls.some((c) => c.arguments[0]?.message === "Bot Gateway daily result delivery failed" &&
    c.arguments[0]?.fields?.platform === "telegram" && Boolean(c.arguments[0]?.fields?.error)));

  // 2. Post-dispatch network error (request may have reached gateway): stays unknown and records error text.
  const netFail = new BotNotifications(new MemoryStorage(), {
    now: () => now,
    fetcher: async () => { throw new TypeError("fetch failed"); },
  });
  link(netFail);
  await netFail.publish(config, date, readReport);
  assert.equal(netFail.bindings()[0].delivery.status, "unknown");
  const unknownLog = warnSpy.mock.calls.find((c) => c.arguments[0]?.message === "Bot Gateway daily result delivery was not confirmed");
  assert.equal(unknownLog.arguments[0].fields.error, "TypeError: unclassified error");

  // 3. Success logs an info entry so operators can see confirmed deliveries in Control Logs.
  const okBot = new BotNotifications(new MemoryStorage(), {
    now: () => now,
    fetcher: async () => Response.json({ ok: true, messageId: "m1" }),
  });
  link(okBot);
  let progressCalls = 0;
  await okBot.publish(config, date, readReport, { onProgress: async () => { progressCalls++; } });
  assert.ok(progressCalls >= 1);
  const sentLog = infoSpy.mock.calls.find((c) => c.arguments[0]?.message === "Bot Gateway daily report sent");
  assert.equal(sentLog.arguments[0].fields.platform, "telegram");
});

test("credential-bearing request errors never leak token fragments into KV or persisted logs", async (t) => {
  const errSpy = t.mock.method(console, "error");
  t.mock.method(console, "warn");
  const secretPrefix = "SENTINEL_BOT_API_TOKEN_9f8e7d6c";
  const storage = new MemoryStorage();
  const service = new BotNotifications(storage, {
    now: () => now,
    fetcher: async () => { throw new Error("fetcher must not be called"); },
  });
  link(service);
  // NUL byte in token triggers undici Header validation which quotes full value.
  for (const badToken of [`${secretPrefix}\u0000suffix`, `${secretPrefix}\nsuffix`]) {
    storage.kv.delete("daily-delivery");
    await service.publish({ ...config, apiToken: badToken }, date, readReport);
  }
  const persistedKv = JSON.stringify([...storage.data.entries()]);
  assert.ok(!persistedKv.includes(secretPrefix), "raw KV storage must not contain token fragment");
  assert.ok(!persistedKv.includes("Bearer "));
  const consoleArgs = JSON.stringify(errSpy.mock.calls.map((c) => c.arguments));
  assert.ok(!consoleArgs.includes(secretPrefix), "console.error arguments must not contain token fragment");
  assert.ok(!consoleArgs.includes("Bearer "));
  assert.equal(service.bindings()[0].delivery.status, "failed");
});

test("Bot notification DO mirrors botPublish logs into primary logs and filters level=warn", async () => {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") return { url: "virtual:cf-workers-log-test", shortCircuit: true };
      if (specifier === "@astrojs/cloudflare/handler") return { url: "virtual:astro-handler-log-test", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual:cf-workers-log-test") {
        return {
          format: "module",
          source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
          shortCircuit: true,
        };
      }
      if (url === "virtual:astro-handler-log-test") {
        return { format: "module", source: "export async function handle() { return new Response('astro'); }", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  const origFetch = globalThis.fetch;
  try {
    const { Automation } = await import("../src/worker.js");
    const primaryService = new AutomationService(new MemoryStorage(), { CONTROL_PUBLIC_URL: "https://control.example.com", RNGDLE_EMAIL: "player@example.invalid" });
    const objects = new Map();
    const envWithBot = { ...env, CONTROL_PUBLIC_URL: "https://control.example.com" };
    envWithBot.AUTOMATION = {
      idFromName: (name) => name,
      getByName: (name) => objects.get(name),
    };
    objects.set("primary", {
      async rpcBotReport() {
        return { rolledAt: Date.now(), text: "日报", messages: { telegram: { type: "text", text: "日报" } } };
      },
      async rpcAppendLogs(entries) {
        return primaryService.rpcAppendLogs(entries);
      },
    });
    const botStorage = new MemoryStorage();
    globalThis.fetch = async () => Response.json({ ok: true, messageId: "ok" });
    const botDo = new Automation({ id: { equals: (other) => other === "bot-notifications" }, storage: botStorage }, envWithBot);
    objects.set("bot-notifications", botDo);
    const { code } = botDo.botIssueCode();
    botDo.botCommand({ name: "bind", code, recipient, eventAt: Date.now() - 10_000 });
    assert.equal(botDo.botSettings().bindings.length, 1);

    // Verify level=warn filtering and input sanitization in rpcAppendLogs / rpcLogs.
    await primaryService.rpcAppendLogs([
      { level: "info", message: "info line", fields: {} },
      { level: "warn", message: "Bot Gateway warning", fields: { platform: "qq" } },
      { level: "error", message: "err line", fields: {} },
      { level: "bogus", message: "coerced info", fields: { ok: "yes", nested: { secret: "drop-me" }, long: "x".repeat(500) } },
    ]);
    assert.deepEqual((await primaryService.rpcLogs({ level: "warn" })).logs.map((l) => l.message), ["Bot Gateway warning"]);
    const allBefore = (await primaryService.rpcLogs({ level: "all" })).logs;
    assert.equal(allBefore.length, 4);
    const coerced = allBefore.find((l) => l.message === "coerced info");
    assert.equal(coerced.level, "info");
    assert.deepEqual(Object.keys(coerced.fields), ["ok", "long"]);
    assert.equal(coerced.fields.long.length, 200);
    await assert.rejects(() => primaryService.rpcLogs({ level: "trace" }), /Invalid log level/);
    const { serviceBrowserHeaders } = await import("./helpers/access-fixture.js");
    const warnRes = await primaryService.fetch(new Request("https://control.example.com/api/logs?level=warn", {
      headers: serviceBrowserHeaders(),
    }));
    assert.equal(warnRes.status, 200);
    assert.deepEqual((await warnRes.json()).logs.map((l) => l.message), ["Bot Gateway warning"]);
    const badRes = await primaryService.fetch(new Request("https://control.example.com/api/logs?level=verbose", {
      headers: serviceBrowserHeaders(),
    }));
    assert.equal(badRes.status, 400);

    // End-to-end botPublish log forwarding into primary logs.
    globalThis.fetch = async () => Response.json({ ok: true, messageId: "ok" });
    const todayUtc = new Date().toISOString().slice(0, 10);
    await botDo.botPublish(todayUtc);
    const mirrored = (await primaryService.rpcLogs({ level: "all" })).logs;
    assert.ok(mirrored.some((l) => l.message === "Bot Gateway daily report sent" && l.fields.platform === "telegram"));
  } finally {
    globalThis.fetch = origFetch;
    hooks.deregister();
  }
});

test("manual bot resend sends to unknown recipients with fresh idempotency keys and refreshes Overview bot status", async (t) => {
  const calls = [];
  const fetcher = async (_url, request) => {
    calls.push({ key: request.headers["Idempotency-Key"], body: JSON.parse(request.body) });
    return Response.json({ ok: true, messageId: "m1" });
  };
  const botStorage = new MemoryStorage();
  const bot = new BotNotifications(botStorage, { now: () => now, fetcher });
  link(bot); // telegram

  // Pre-seed an `unknown` receipt (simulating morning's unconfirmed auto delivery).
  botStorage.kv.put("daily-delivery", {
    date,
    rolledAt: now - 1000,
    text: report.text,
    entries: { [recipient.id]: { status: "unknown" } },
  });

  // Automatic publish skips `unknown`.
  await bot.publish(config, date, readReport);
  assert.equal(calls.length, 0);

  // Manual resend DOES send to `unknown` with a FRESH key (gateway caches unknown results under the original key).
  const res = await bot.publishManual(config, date, readReport);
  assert.equal(res.state, "sent");
  assert.equal(res.sent, 1);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].key, `rngdle:${date}:${recipient.id}`);
  assert.match(calls[0].key, /^rngdle:2026-12-30:[a-f0-9]{64}:m[0-9a-z]+$/);
  assert.equal(bot.bindings()[0].delivery.status, "sent");

  // Second manual resend on `sent` state also gets its own key so it really dispatches.
  await bot.publishManual(config, date, readReport);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1].key, calls[0].key);

  // A `rejected` receipt uses a fresh manual key on resend so it is not stuck on cached rejection.
  botStorage.kv.put("daily-delivery", {
    date, rolledAt: now - 1000, text: report.text,
    entries: { [recipient.id]: { status: "rejected", httpStatus: 403 } },
  });
  await bot.publishManual(config, date, readReport);
  assert.equal(calls.length, 3);
  assert.notEqual(calls[2].key, calls[0].key);
  assert.notEqual(calls[2].key, calls[1].key);

  // Concurrent manual resends never overlap on the same chat.
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  let enteredFetch;
  const fetchStarted = new Promise((r) => { enteredFetch = r; });
  const busyBot = new BotNotifications(botStorage, {
    now: () => now,
    fetcher: async () => { enteredFetch(); await gate; return Response.json({ ok: true }); },
  });
  const firstPromise = busyBot.publishManual(config, date, readReport);
  await fetchStarted;
  const secondResult = await busyBot.publishManual(config, date, readReport);
  releaseGate();
  const firstResult = await firstPromise;
  const inflightRes = [firstResult, secondResult];
  assert.ok(inflightRes.some((r) => r.state === "busy"), "overlapping manual resend must report busy");

  // Overview aggregation from control-data.js.
  const { overviewPayload } = await import("../src/control-data.js");
  const cfg = {
    timezone: "UTC", schedule: { time: "01:00", poemEnabled: true },
    mail: { from: "a@b.test", to: ["c@d.test"] }, notifications: { emailEnabled: false, botEnabled: true },
    rngdle: { email: "p@example.test", baseUrl: "https://www.rngdle.com" }, likes: {},
  };
  const state = {
    days: {
      [date]: {
        status: "success", rolledAt: new Date(now - 2000).toISOString(),
        result: { number: 12345, earnedEp: 100, totalEp: 500, badges: [] },
      },
    },
  };
  const snap = bot.overviewSnapshot();
  const payload = overviewPayload(cfg, { state: "authenticated", label: "Authenticated" }, state, null, new Date(now), {
    botConfigured: true, botSnapshot: snap,
  });
  assert.equal(payload.bot.boundCount, 1);
  assert.equal(payload.bot.configured, true);
  assert.equal(payload.bot.byPlatform.telegram, 1);
  assert.equal(payload.result.botDelivery.state, "sent");
  assert.equal(payload.result.botDelivery.platforms.telegram.sentCount, 1);
  // Must not leak targetId hashes or senderIds into overview.
  assert.ok(!JSON.stringify(payload.bot).includes(recipient.targetId));

  // Unconfigured bot config produces `unconfigured` state.
  const unconfigured = overviewPayload(cfg, { state: "authenticated", label: "Authenticated" }, state, null, new Date(now), {
    botConfigured: false, botSnapshot: null,
  });
  assert.equal(unconfigured.bot.configured, false);
  assert.equal(unconfigured.result.botDelivery.state, "unconfigured");
});

test("rpcBotReport manual mode works for non-today dates and independent of pause/switch, while automatic mode stays gated", async () => {
  const pastDate = "2026-12-29";
  const service = new AutomationService(new MemoryStorage(), {
    CONTROL_PUBLIC_URL: "https://control.example.com",
    RNGDLE_EMAIL: "player@example.invalid",
    BOT_GATEWAY_URL: "https://bot.example.test",
    BOT_GATEWAY_SIGNING_SECRET: "secret",
    BOT_GATEWAY_API_TOKEN: "token",
    ...env,
  }, { now: () => new Date(now), fetchAchievements: async () => null });
  await service.storage.put("meta", { paused: true });
  await service.storage.ensureDay(pastDate, {
    status: "success", rolledAt: "2026-12-29T01:00:05.000Z",
    result: { number: 4242, earnedEp: 5, totalEp: 50, badges: [] },
  });
  // Paused + historical date: automatic report returns null.
  assert.equal(await service.rpcBotReport(pastDate), null);
  // Manual report returns structured data (PITR guard is not active in this fixture).
  const manualReport = await service.rpcBotReport(pastDate, { manual: true });
  assert.ok(manualReport && manualReport.text.includes(pastDate));

});


test("P1 regression: manual resend of a historical date preserves today's receipts and never re-triggers automatic sends", async () => {
  const yesterday = "2026-12-29";
  const calls = [];
  const fetcher = async (url, request) => {
    calls.push(JSON.parse(request.body).scene + ":" + JSON.parse(request.body).message.text.slice(0, 20));
    return Response.json({ ok: true, messageId: "m" });
  };
  const storage = new MemoryStorage();
  const bot = new BotNotifications(storage, { now: () => now, fetcher });
  link(bot);

  // Today (2026-12-30) was already automatically delivered and marked `sent`.
  const todayReport = { rolledAt: now + 1000, text: "today-report" };
  await bot.publish(config, "2026-12-30", async () => todayReport);
  assert.equal(calls.length, 1);
  assert.deepEqual(bot.bindings().map((b) => b.delivery), [{ date: "2026-12-30", status: "sent" }]);

  // Operator manually resends yesterday's report.
  const yesterdayReport = { rolledAt: Date.parse("2026-12-29T01:00:00Z"), text: "yesterday-report" };
  const manual = await bot.publishManual(config, yesterday, async () => yesterdayReport);
  assert.equal(manual.state, "sent");
  assert.equal(calls.length, 2);

  // Today's automatic delivery receipts were NOT overwritten: rerunning today's publish does NOT resend.
  const next = await bot.publish(config, "2026-12-30", async () => todayReport);
  assert.equal(calls.length, 2, "today's auto delivery must not be re-triggered after a historical manual send");
  assert.equal(next, null);
  assert.deepEqual(bot.bindings().map((b) => b.delivery), [{ date: "2026-12-30", status: "sent" }]);

  // Legacy single-day record in old format is migrated and preserved alongside a new day's record.
  const legacyStorage = new MemoryStorage();
  legacyStorage.kv.put("daily-delivery", {
    date: "2026-12-30", rolledAt: todayReport.rolledAt, text: "today-report",
    entries: { [recipient.id]: { status: "sent" } },
  });
  const legacyBot = new BotNotifications(legacyStorage, { now: () => now, fetcher });
  link(legacyBot);
  await legacyBot.publishManual(config, yesterday, async () => yesterdayReport);
  await legacyBot.publish(config, "2026-12-30", async () => todayReport);
  assert.equal(legacyBot.bindings().find((b) => b.id === recipient.id).delivery.status, "sent");
});

test("manual resend to multiple bound recipients persists every recipient's outcome (no stale snapshot overwrite)", async () => {
  const qqRecipient = {
    id: "b".repeat(64), platform: "qq", botId: "qqbot", targetId: "qq-openid-99",
    senderId: "qq-openid-99", threadId: null,
  };
  let sentCount = 0;
  const fetcher = async () => {
    sentCount++;
    return Response.json({ ok: true, messageId: "m-multi" });
  };

  for (const preseed of [
    null, // fresh day with no prior receipts
    { legacy: true }, // legacy single-day {date, entries} record from morning's failed send
    { legacy: false }, // already-migrated per-date map with unknown receipts
  ]) {
    sentCount = 0;
    const storage = new MemoryStorage();
    const bot = new BotNotifications(storage, { now: () => now, fetcher });
    link(bot, recipient);
    link(bot, qqRecipient);

    if (preseed) {
      const entries = {
        [recipient.id]: { status: "unknown" },
        [qqRecipient.id]: { status: "unknown" },
      };
      storage.kv.put("daily-delivery", preseed.legacy
        ? { date, rolledAt: now - 1000, text: report.text, entries }
        : { [date]: { date, rolledAt: now - 1000, text: report.text, entries } });
    }

    const result = await bot.publishManual(config, date, readReport);
    assert.equal(result.state, "sent");
    assert.equal(result.sent, 2);
    assert.deepEqual(
      bot.bindings().map((b) => ({ platform: b.platform, status: b.delivery?.status })),
      [
        { platform: "telegram", status: "sent" },
        { platform: "qq", status: "sent" },
      ],
      `preseed=${JSON.stringify(preseed)}: all recipients must retain their final sent status`,
    );
    assert.equal(sentCount, 2);
  }
});

test("mixed outcomes across multiple recipients in manual resend are all persisted", async () => {
  const qqRecipient = {
    id: "c".repeat(64), platform: "qq", botId: "qqbot2", targetId: "qq-openid-100",
    senderId: "qq-openid-100", threadId: null,
  };
  const seenTargets = [];
  const fetcher = async (_url, request) => {
    const body = JSON.parse(request.body);
    seenTargets.push(body);
    // Reject the first recipient (telegram or qq depending on binding order) with a terminal 403 non-markdown fallback.
    const isFirst = seenTargets.length === 1;
    return isFirst
      ? Response.json({ ok: false, code: "FORBIDDEN", deliveryState: "rejected" }, { status: 403 })
      : Response.json({ ok: true, messageId: "m-ok" });
  };
  const bot = new BotNotifications(new MemoryStorage(), { now: () => now, fetcher });
  link(bot, recipient);
  link(bot, qqRecipient);

  const result = await bot.publishManual(config, date, readReport);
  assert.equal(result.sent, 1);
  assert.equal(result.rejected, 1);
  const statuses = bot.bindings().map((b) => b.delivery?.status).sort();
  assert.deepEqual(statuses, ["rejected", "sent"]);
});
