import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { BotNotifications, botGatewayConfig, handleBotGateway } from "../src/cloud/bot-notifications.js";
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
  assert.equal(request.redirect, "error");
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

test("primary exposes today's completed roll and optional poem independently of email, pause and PITR permitting", async () => {
  let blocked = false;
  const service = new AutomationService(new MemoryStorage(), {}, {
    now: () => new Date(now),
    pit: { snapshot: async () => ({ blocked }) },
  });
  await service.storage.put("meta", { paused: false });
  const day = { result: { number: 42, rarity: "epic", earnedEp: 34_567, totalEp: 45_678, poem: "a poem" }, rolledAt: new Date(now).toISOString() };
  await service.storage.mutateDay(date, () => ({ next: { ...day, status: "poem_pending" } }));
  assert.equal(await service.rpcBotReport(date), null);
  await service.storage.mutateDay(date, () => ({ next: { ...day, status: "email_pending" } }));
  assert.match((await service.rpcBotReport(date)).text, /42 · Epic · \+34567 EP[\s\S]*a poem/);
  assert.equal(await service.rpcBotReport("2026-12-29"), null);
  blocked = true;
  assert.equal(await service.rpcBotReport(date), null);
  blocked = false;
  await service.storage.put("meta", { paused: true });
  assert.equal(await service.rpcBotReport(date), null);
});
