const KV_META_KEYS = ["meta", "cookies", "social", "auth"];
const LEGACY_KEYS = [...KV_META_KEYS, "state", "logs"];
const MAX_LOG_ROWS = 2000;
const MAX_DAYS_ROWS = 45;
const MAX_ASSET_CACHE_ROWS = 128;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function sqlRows(cursor) {
  if (!cursor) return [];
  if (typeof cursor.toArray === "function") return cursor.toArray();
  return [...cursor];
}

function sqlOne(cursor) {
  if (!cursor) return null;
  if (typeof cursor.one === "function") {
    try { return cursor.one() ?? null; } catch { return null; }
  }
  return sqlRows(cursor)[0] ?? null;
}

/**
 * Wraps a Durable Object SQLite storage handle in a relational store that
 * migrates legacy KV keys once on first access.
 */
export function createCloudStore(storage) {
  if (!storage?.sql) throw new Error("SQLite Durable Object storage is required");

  let ready = null;
  const sql = storage.sql;

  function initSchema() {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS days (
        date TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        fields TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_logs_level_id ON logs (level, id);
      CREATE TABLE IF NOT EXISTS asset_cache (
        cache_key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  function writeMeta(key, value) {
    sql.exec(
      "INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value),
    );
  }

  function readMeta(key) {
    const row = sqlOne(sql.exec("SELECT value FROM kv_meta WHERE key = ?", key));
    return row ? JSON.parse(row.value) : undefined;
  }

  function deleteMeta(key) {
    sql.exec("DELETE FROM kv_meta WHERE key = ?", key);
  }

  function upsertDayRow(date, day) {
    sql.exec(
      "INSERT INTO days (date, status, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at",
      date,
      String(day?.status ?? "pending"),
      JSON.stringify(day),
      new Date().toISOString(),
    );
    writeMeta("state_present", true);
  }

  function pruneDays() {
    sql.exec(
      "DELETE FROM days WHERE date NOT IN (SELECT date FROM days ORDER BY date DESC LIMIT ?)",
      MAX_DAYS_ROWS,
    );
  }

  function writeDays(state) {
    const days = state?.days ?? {};
    const dates = Object.keys(days).sort().reverse().slice(0, MAX_DAYS_ROWS);
    for (const date of dates) upsertDayRow(date, days[date]);
    if (dates.length === 0) {
      sql.exec("DELETE FROM days");
    } else {
      const placeholders = dates.map(() => "?").join(",");
      sql.exec(`DELETE FROM days WHERE date NOT IN (${placeholders})`, ...dates);
    }
    writeMeta("state_present", true);
  }

  function readDay(date) {
    const row = sqlOne(sql.exec("SELECT data FROM days WHERE date = ?", date));
    return row ? JSON.parse(row.data) : undefined;
  }

  function readDays() {
    const rows = sqlRows(sql.exec("SELECT date, data FROM days ORDER BY date DESC LIMIT ?", MAX_DAYS_ROWS));
    if (rows.length === 0 && !readMeta("state_present")) return undefined;
    const days = {};
    for (const row of rows) days[row.date] = JSON.parse(row.data);
    return { version: 1, days };
  }

  function syncTransaction(fn) {
    if (typeof storage.transactionSync === "function") return storage.transactionSync(fn);
    return fn();
  }

  function assertDate(date) {
    if (typeof date !== "string" || !DATE_PATTERN.test(date)) {
      throw Object.assign(new Error("Day date must use YYYY-MM-DD format"), { statusCode: 400 });
    }
  }

  function insertLogs(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (const entry of entries) {
      sql.exec(
        "INSERT INTO logs (timestamp, level, message, fields) VALUES (?, ?, ?, ?)",
        String(entry.timestamp ?? new Date().toISOString()),
        String(entry.level ?? "info"),
        String(entry.message ?? ""),
        JSON.stringify(entry.fields ?? {}),
      );
    }
    sql.exec("DELETE FROM logs WHERE id <= (SELECT COALESCE(MAX(id), 0) - ? FROM logs)", MAX_LOG_ROWS);
  }

  function queryLogs({ level = "all", after = 0, limit = 100, query = "" } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const safeAfter = Math.max(0, Number(after) || 0);
    const conditions = ["id > ?"];
    const params = [safeAfter];
    if (level === "info" || level === "warn" || level === "error") {
      conditions.push("level = ?");
      params.push(level);
    }
    const trimmed = String(query ?? "").trim().toLowerCase();
    if (trimmed) {
      const pattern = `%${escapeLike(trimmed)}%`;
      conditions.push("(LOWER(message) LIKE ? ESCAPE '\\' OR LOWER(fields) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }
    const rows = sqlRows(
      sql.exec(
        `SELECT id, timestamp, level, message, fields FROM logs WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT ?`,
        ...params,
        safeLimit,
      ),
    );
    return rows.reverse().map((row) => ({
      id: Number(row.id),
      timestamp: row.timestamp,
      level: row.level,
      message: row.message,
      fields: JSON.parse(row.fields || "{}"),
    }));
  }

  async function ensureReady() {
    if (ready) return ready;
    ready = (async () => {
      initSchema();
      if (readMeta("sql_migrated")) return;
      await storage.transaction(async (tx) => {
        if (readMeta("sql_migrated")) return;
        const legacy = {};
        for (const key of LEGACY_KEYS) legacy[key] = await tx.get(key);
        for (const key of KV_META_KEYS) {
          if (legacy[key] !== undefined) writeMeta(key, legacy[key]);
        }
        if (legacy.state?.days) writeDays(legacy.state);
        if (Array.isArray(legacy.logs?.entries)) insertLogs(legacy.logs.entries);
        writeMeta("sql_migrated", true);
        for (const key of LEGACY_KEYS) {
          if (legacy[key] !== undefined) await tx.delete(key);
        }
      });
    })().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  }

  const adapter = {
    sql,
    async get(key) {
      await ensureReady();
      if (key === "state") return readDays();
      return readMeta(key);
    },
    async put(key, value) {
      await ensureReady();
      if (key === "state") {
        writeDays(value);
        return;
      }
      writeMeta(key, value);
    },
    async delete(key) {
      await ensureReady();
      if (key === "state") {
        sql.exec("DELETE FROM days");
        deleteMeta("state_present");
        return;
      }
      deleteMeta(key);
    },
    async transactionSync(operation) {
      await ensureReady();
      if (typeof storage.transactionSync !== "function") throw new Error("transactionSync requires Durable Object storage");
      return storage.transactionSync(() => {
        const result = operation(syncContext);
        if (result && typeof result.then === "function") {
          throw new TypeError("transactionSync callback must not return a Promise");
        }
        return result;
      });
    },
    async transaction(operation) {
      await ensureReady();
      return storage.transaction(async () => operation(adapter));
    },
    async updateCookies(mutator) {
      await ensureReady();
      return syncTransaction(() => {
        const current = readMeta("cookies") ?? { version: 1, cookies: {} };
        const nextCookies = mutator(structuredClone(current.cookies ?? {}));
        if (nextCookies === undefined) return current;
        const next = { version: 1, cookies: nextCookies };
        writeMeta("cookies", next);
        return structuredClone(next);
      });
    },
    async getDay(date) {
      await ensureReady();
      return readDay(date);
    },
    async ensureDay(date, defaults = {}) {
      await ensureReady();
      assertDate(date);
      return syncTransaction(() => {
        const existing = readDay(date);
        if (existing !== undefined) return structuredClone(existing);
        const created = { status: "pending", attempts: 0, emailAttempts: 0, ...structuredClone(defaults) };
        upsertDayRow(date, created);
        pruneDays();
        return structuredClone(created);
      });
    },
    // Synchronous atomic read-modify-write of ONE day row. `mutate` receives the
    // latest committed row (never a caller-held snapshot), must not perform I/O,
    // and may return undefined to leave the row untouched.
    async updateDay(date, mutate) {
      await ensureReady();
      assertDate(date);
      if (typeof mutate !== "function") throw new TypeError("updateDay mutator must be a function");
      return syncTransaction(() => {
        const current = readDay(date);
        const next = mutate(current === undefined ? undefined : structuredClone(current));
        if (next === undefined || next === current) {
          return current === undefined ? undefined : structuredClone(current);
        }
        upsertDayRow(date, next);
        pruneDays();
        return structuredClone(next);
      });
    },
    // Like updateDay, but lets the mutator return an arbitrary decision value
    // alongside the next row: mutate(current) => ({ next, value }).
    async mutateDay(date, mutate) {
      await ensureReady();
      assertDate(date);
      if (typeof mutate !== "function") throw new TypeError("mutateDay mutator must be a function");
      return syncTransaction(() => {
        const current = readDay(date);
        const outcome = mutate(current === undefined ? undefined : structuredClone(current)) ?? {};
        if (outcome.next !== undefined && outcome.next !== current) {
          upsertDayRow(date, outcome.next);
          pruneDays();
        }
        return outcome.value;
      });
    },
    async updateDays(mutate) {
      await ensureReady();
      if (typeof mutate !== "function") throw new TypeError("updateDays mutator must be a function");
      return syncTransaction(() => {
        const state = readDays() ?? { version: 1, days: {} };
        const next = mutate(state);
        if (next && next !== state) writeDays(next);
        else pruneDays();
        return readDays() ?? { version: 1, days: {} };
      });
    },
    async listDays() {
      await ensureReady();
      return readDays() ?? { version: 1, days: {} };
    },
    async updateMeta(mutate) {
      await ensureReady();
      if (typeof mutate !== "function") throw new TypeError("updateMeta mutator must be a function");
      return syncTransaction(() => {
        const current = readMeta("meta") ?? { paused: true };
        const next = mutate(structuredClone(current));
        if (next !== undefined) writeMeta("meta", next);
        return structuredClone(next ?? current);
      });
    },
    async readExport() {
      await ensureReady();
      return syncTransaction(() => ({
        state: readDays() ?? { version: 1, days: {} },
        cookies: readMeta("cookies"),
        social: readMeta("social") ?? null,
        meta: readMeta("meta") ?? { paused: true },
        runtimeOverridesRaw: readMeta("settings_overrides"),
      }));
    },
    async importIntoEmptyTarget(data, runtimeOverrides) {
      await ensureReady();
      return syncTransaction(() => {
        const existingMeta = readMeta("meta");
        const existingOverrides = readMeta("settings_overrides");
        if (
          existingMeta?.importedAt ||
          readDays() !== undefined ||
          (existingOverrides && typeof existingOverrides === "object" && Object.keys(existingOverrides).length > 0)
        ) {
          throw Object.assign(new Error("Import requires an empty target"), { statusCode: 409 });
        }
        sql.exec("DELETE FROM days");
        deleteMeta("state_present");
        writeDays(data.state);
        writeMeta("cookies", data.cookies);
        if (data.social != null) writeMeta("social", data.social);
        if (Object.keys(runtimeOverrides).length) writeMeta("settings_overrides", runtimeOverrides);
        else deleteMeta("settings_overrides");
        deleteMeta("auth");
        writeMeta("meta", { paused: true, importedAt: new Date().toISOString(), authenticated: null });
        return { imported: true, days: Object.keys(data.state.days).length };
      });
    },
    async appendLogs(entries) {
      await ensureReady();
      insertLogs(entries);
    },
    async queryLogs(options) {
      await ensureReady();
      return queryLogs(options);
    },
    async getAssetCache(cacheKey, now = Date.now()) {
      await ensureReady();
      const row = sqlOne(sql.exec("SELECT value, expires_at FROM asset_cache WHERE cache_key = ?", cacheKey));
      if (!row) return null;
      if (row.expires_at !== null && Number(row.expires_at) <= now) {
        sql.exec("DELETE FROM asset_cache WHERE cache_key = ?", cacheKey);
        return null;
      }
      return JSON.parse(row.value);
    },
    async setAssetCache(cacheKey, value, expiresAt = null, now = Date.now()) {
      await ensureReady();
      sql.exec(
        "INSERT INTO asset_cache (cache_key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at",
        cacheKey,
        JSON.stringify(value),
        expiresAt ?? null,
        now,
      );
      sql.exec("DELETE FROM asset_cache WHERE expires_at IS NOT NULL AND expires_at <= ?", now);
      sql.exec(
        "DELETE FROM asset_cache WHERE cache_key NOT IN (SELECT cache_key FROM asset_cache ORDER BY updated_at DESC LIMIT ?)",
        MAX_ASSET_CACHE_ROWS,
      );
    },
    async deleteAssetCache(cacheKey) {
      await ensureReady();
      sql.exec("DELETE FROM asset_cache WHERE cache_key = ?", cacheKey);
    },
    setAlarm: (at) => storage.setAlarm(at),
    getAlarm: () => storage.getAlarm(),
    deleteAlarm: () => storage.deleteAlarm(),
  };

  const syncContext = {
    get(key) {
      if (key === "state") return readDays();
      return readMeta(key);
    },
    put(key, value) {
      if (key === "state") writeDays(value);
      else writeMeta(key, value);
    },
    updateDay(date, mutate) {
      assertDate(date);
      const current = readDay(date);
      const next = mutate(current === undefined ? undefined : structuredClone(current));
      if (next === undefined || next === current) return current === undefined ? undefined : structuredClone(current);
      upsertDayRow(date, next);
      pruneDays();
      return structuredClone(next);
    },
    delete(key) {
      if (key === "state") {
        sql.exec("DELETE FROM days");
        deleteMeta("state_present");
      } else {
        deleteMeta(key);
      }
    },
  };

  return adapter;
}
