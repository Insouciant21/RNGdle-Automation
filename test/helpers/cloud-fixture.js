import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

class MemorySql {
  #db;
  constructor() {
    this.#db = new DatabaseSync(":memory:");
  }

  exec(query, ...bindings) {
    const normalized = bindings.map((value) => (value === undefined ? null : value));
    if (normalized.length === 0) {
      // Allow DDL batches separated by semicolons or single statements.
      const trimmed = query.trim();
      if (/^SELECT\b/i.test(trimmed)) {
        const rows = this.#db.prepare(trimmed).all();
        return { toArray: () => rows, one: () => rows[0] ?? null, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      }
      this.#db.exec(trimmed);
      return { toArray: () => [], one: () => null, [Symbol.iterator]: () => [][Symbol.iterator]() };
    }
    const stmt = this.#db.prepare(query);
    if (/^\s*SELECT\b/i.test(query)) {
      const rows = stmt.all(...normalized);
      return { toArray: () => rows, one: () => rows[0] ?? null, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    }
    stmt.run(...normalized);
    return { toArray: () => [], one: () => null, [Symbol.iterator]: () => [][Symbol.iterator]() };
  }
}

export class MemoryStorage {
  data = new Map();
  alarm = null;
  sql = new MemorySql();
  async get(key) { return structuredClone(this.data.get(key)); }
  async put(key, value) { this.data.set(key, structuredClone(value)); }
  async delete(key) { this.data.delete(key); }
  async setAlarm(at) { this.alarm = Number(at); }
  async getAlarm() { return this.alarm; }
  async deleteAlarm() { this.alarm = null; }
  async transaction(operation) { return operation(this); }
}

export const fixtureConfig = {
  timezone: "UTC",
  schedule: { time: "01:00", retryMinutes: 30, emailRetryMinutes: 1 },
  rngdle: { baseUrl: "https://www.rngdle.com", email: "player@example.com" },
  http: { timeoutMs: 45000 },
  control: { sessionDays: 7, publicUrl: "https://control.example.com" },
  mail: {
    fromName: "RNGdle Today",
    from: "rngdle-automation@notify.moeblue.top",
    subjectPrefix: "[RNGdle]",
    to: ["receiver@example.com"],
  },
  poem: { enabled: true, retryMinutes: 5 },
  likes: { enabled: false, pollMinutes: 60, maxPerDay: 10, lookbackDays: 7 },
  llm: { endpoint: "https://api.deepseek.com", apiKey: "llm-private", model: "deepseek-flash", maxAttempts: 1, maxTokens: 16384, timeoutMs: 60000, thinking: "max" },
};

export async function bundle() {
  const salt = "migration-test-salt";
  const key = await new Promise((resolve, reject) => crypto.scrypt("control-test-password", salt, 64, (error, value) => error ? reject(error) : resolve(value.toString("hex"))));
  return { version: 1, config: fixtureConfig, state: { version: 1, days: {} }, cookies: { version: 1, cookies: {} },
    auth: { version: 1, password: { algorithm: "scrypt", salt, key }, sessions: [{ tokenHash: "old-session", expiresAt: "2099-01-01" }] } };
}
