import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { BotNotifications, handleBotGateway } from "../src/cloud/bot-notifications.js";
import { MemoryStorage } from "./helpers/cloud-fixture.js";

const now = Date.parse("2026-12-30T01:01:00Z");
const env = {
  BOT_GATEWAY_SIGNING_SECRET: "test-signing-secret",
};
const recipient = { id: "a".repeat(64), platform: "telegram", botId: "tg", targetId: "54321", senderId: "12345", threadId: 21 };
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
