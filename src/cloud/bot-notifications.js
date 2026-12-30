import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const BOT_NOTIFICATIONS_NAME = "bot-notifications";
export const BOT_GATEWAY_PATH = "/api/bot/gateway";
export const BOT_SETTINGS_PATH = "/api/bot/notifications";
export const MAX_BOT_EVENT_BYTES = 128 * 1024;

const LINK_KEY = "link-code";
const BINDINGS_KEY = "bindings";
const CODE_TTL_MS = 10 * 60_000;
const MAX_RECIPIENTS = 20;
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MANIFEST = {
  namespace: "rngdle",
  commands: [
    { name: "bind", description: "绑定每日 RNGdle 结果通知", usage: "/rngdle bind <绑定码>", scenes: ["c2c"] },
    { name: "unbind", description: "取消每日 RNGdle 结果通知", usage: "/rngdle unbind", scenes: ["c2c"] },
  ],
};

export function botGatewayConfig(env) {
  const signingSecret = env.BOT_GATEWAY_SIGNING_SECRET?.trim();
  const apiToken = env.BOT_GATEWAY_API_TOKEN?.trim();
  if (!signingSecret || !apiToken || !env.BOT_GATEWAY_URL) return null;
  try {
    const url = new URL(env.BOT_GATEWAY_URL);
    if (url.protocol === "https:" && url.href === url.origin + "/") {
      return { origin: url.origin, signingSecret, apiToken };
    }
  } catch {
    // An invalid origin disables the integration.
  }
  return null;
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const json = (value, status = 200) => Response.json(value, { status, headers: NO_STORE });

export async function handleBotGateway(headers, rawBody, signingSecret, handleCommand, now = Date.now()) {
  const timestamp = headers.get("x-gateway-timestamp") ?? "";
  const signature = headers.get("x-gateway-signature") ?? "";
  const seconds = Number(timestamp);
  const matches = /^v1=([0-9a-f]{64})$/.exec(signature);
  if (!matches || !/^\d{1,16}$/.test(timestamp) || !Number.isSafeInteger(seconds) ||
    Math.abs(Math.floor(now / 1000) - seconds) > 300) {
    return json({ message: "Unauthorized" }, 401);
  }
  const expected = createHmac("sha256", signingSecret).update(timestamp + ".").update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(matches[1], "hex"))) {
    return json({ message: "Unauthorized" }, 401);
  }

  let envelope;
  try { envelope = JSON.parse(rawBody.toString("utf8")); }
  catch { return json({ message: "Invalid Bot Gateway payload" }, 400); }
  const action = headers.get("x-gateway-action");
  if (action === "ping" && envelope?.version === 1 && envelope.type === "ping") {
    return json({ ok: true, name: "RNGdle", description: "每日 RNGdle 结果通知", manifest: MANIFEST });
  }
  if (action !== "event" || envelope?.version !== 1 || !envelope.deliveryId ||
    envelope.deliveryId !== headers.get("x-gateway-delivery-id")) {
    return json({ message: "Invalid Bot Gateway payload" }, 400);
  }
  const command = privateChatCommand(envelope);
  if (!command) return new Response(null, { status: 204, headers: NO_STORE });
  const text = await handleCommand(command);
  return json({ action: "reply", messages: [{ type: "text", text }] });
}

function boundedId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && id === id.trim();
}

function privateChatCommand({ bot, event, reply, timestamp }) {
  const name = event?.command?.name;
  if (event?.type !== "message.created" || event.scene !== "c2c" || reply?.canReply === false ||
    !["bind", "unbind"].includes(name) || !["qq", "telegram"].includes(bot?.platform) ||
    !boundedId(bot.id) || bot.id === "." || bot.id === ".." ||
    !boundedId(event.sender?.id) || !boundedId(event.conversation?.id)) return null;
  const eventAt = Date.parse(timestamp);
  if (!Number.isFinite(eventAt)) return null;
  const { id: botId, platform } = bot;
  const { id: targetId, threadId } = event.conversation;
  const { args } = event.command;
  return {
    name, code: Array.isArray(args) && args.length === 1 ? args[0] : null, eventAt,
    recipient: {
      id: sha256(JSON.stringify([platform, botId, targetId])),
      botId, platform, targetId, senderId: event.sender.id,
      ...(platform === "telegram" && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}),
    },
  };
}

export class BotNotifications {
  constructor(storage, { now = Date.now } = {}) {
    this.storage = storage;
    this.kv = storage.kv;
    this.now = now;
  }

  bindings() {
    const bindings = this.kv.get(BINDINGS_KEY) ?? [];
    return bindings.map(({ id, platform, botId, targetId, boundAt }) => ({
      id, platform, botId, target: targetId.slice(-6), boundAt,
    }));
  }

  issueCode() {
    const code = randomBytes(16).toString("base64url");
    const expiresAt = this.now() + CODE_TTL_MS;
    this.kv.put(LINK_KEY, { digest: sha256(code), expiresAt });
    return { code, expiresAt };
  }

  revoke(id) {
    this.kv.put(BINDINGS_KEY, (this.kv.get(BINDINGS_KEY) ?? []).filter((binding) => binding.id !== id));
  }

  command({ name, code, recipient, eventAt }) {
    const bindings = this.kv.get(BINDINGS_KEY) ?? [];
    const current = bindings.find((binding) => binding.id === recipient.id);
    if (name === "unbind") {
      if (!current) return "此私聊没有订阅 RNGdle 日报。";
      if (current.senderId !== recipient.senderId || eventAt < current.boundEventAt) {
        return "无法取消订阅，请重新发送 /rngdle unbind。";
      }
      this.revoke(recipient.id);
      return "此私聊已取消订阅 RNGdle 日报。";
    }
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(code)) {
      return "请在 RNGdle 控制台生成绑定码，再发送 /rngdle bind <绑定码>。";
    }
    const now = this.now();
    const pending = this.kv.get(LINK_KEY);
    if (!pending || pending.expiresAt <= now || sha256(code) !== pending.digest) {
      return "绑定码无效、已使用或已过期。请在控制台重新生成。";
    }
    if (!current && bindings.length >= MAX_RECIPIENTS) {
      return "通知接收人已达上限，请先在控制台移除一个绑定。";
    }
    this.storage.transactionSync(() => {
      this.kv.put(BINDINGS_KEY, [
        ...bindings.filter((binding) => binding.id !== recipient.id),
        { ...recipient, boundAt: now, boundEventAt: eventAt },
      ]);
      this.kv.delete(LINK_KEY);
    });
    return "RNGdle 私聊绑定成功。发送 /rngdle unbind 可取消。";
  }
}
