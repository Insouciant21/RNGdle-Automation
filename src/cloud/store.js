const KV_META_KEYS = ["meta", "cookies", "social", "auth"];
const LEGACY_KEYS = [...KV_META_KEYS, "state", "logs"];
const MAX_LOG_ROWS = 2000;
const MAX_DAYS_ROWS = 45;
const MAX_ASSET_CACHE_ROWS = 128;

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
 * Wraps a Durable Object storage handle (with `sql`) in a relational SQLite
 * store that preserves KV compatibility and migrates legacy KV keys once.
 */
export function createCloudStore(storage) {
  if (!storage?.sql) return fallbackStore(storage);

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

  function writeDays(state) {
    const days = state?.days ?? {};
    const dates = Object.keys(days).sort().reverse().slice(0, MAX_DAYS_ROWS);
    const nowIso = new Date().toISOString();
    for (const date of dates) {
      const day = days[date];
      sql.exec(
        "INSERT INTO days (date, status, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at",
        date,
        String(day?.status ?? "pending"),
        JSON.stringify(day),
        nowIso,
      );
    }
    if (dates.length === 0) {
      sql.exec("DELETE FROM days");
    } else {
      const placeholders = dates.map(() => "?").join(",");
      sql.exec(`DELETE FROM days WHERE date NOT IN (${placeholders})`, ...dates);
    }
    writeMeta("state_present", true);
  }

  function readDays() {
    const rows = sqlRows(sql.exec("SELECT date, data FROM days ORDER BY date DESC LIMIT ?", MAX_DAYS_ROWS));
    if (rows.length === 0 && !readMeta("state_present")) return undefined;
    const days = {};
    for (const row of rows) days[row.date] = JSON.parse(row.data);
    return { version: 1, days };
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
    if (level === "info" || level === "error") {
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
      if (key === "logs") {
        const entries = queryLogs({ limit: 250 });
        const last = sqlOne(sql.exec("SELECT COALESCE(MAX(id), 0) AS max_id FROM logs"));
        return entries.length ? { nextId: Number(last?.max_id ?? 0) + 1, entries } : undefined;
      }
      return readMeta(key);
    },
    async put(key, value) {
      await ensureReady();
      if (key === "state") {
        writeDays(value);
        return;
      }
      if (key === "logs") {
        sql.exec("DELETE FROM logs");
        insertLogs(value?.entries ?? []);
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
      if (key === "logs") {
        sql.exec("DELETE FROM logs");
        return;
      }
      deleteMeta(key);
    },
    async transaction(operation) {
      await ensureReady();
      return storage.transaction(async () => operation(adapter));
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

  return adapter;
}

function fallbackStore(storage) {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: (key) => storage.delete(key),
    transaction: (operation) => storage.transaction(operation),
    setAlarm: (at) => storage.setAlarm?.(at),
    getAlarm: () => storage.getAlarm?.(),
    deleteAlarm: () => storage.deleteAlarm?.(),
    async appendLogs(entries) {
      if (!entries?.length) return;
      const journal = (await storage.get("logs")) ?? { nextId: 1, entries: [] };
      journal.entries.push(...entries.map((entry) => ({ ...entry, id: journal.nextId++ })));
      journal.entries = journal.entries.slice(-250);
      await storage.put("logs", journal);
    },
    async queryLogs({ level = "all", after = 0, limit = 100, query = "" } = {}) {
      const journal = await storage.get("logs");
      const trimmed = String(query ?? "").trim().toLowerCase();
      return (journal?.entries ?? [])
        .filter((entry) => {
          if (entry.id <= Number(after ?? 0)) return false;
          if (level !== "all" && entry.level !== level) return false;
          if (!trimmed) return true;
          return (
            String(entry.message ?? "").toLowerCase().includes(trimmed) ||
            JSON.stringify(entry.fields ?? {}).toLowerCase().includes(trimmed)
          );
        })
        .slice(-Math.max(1, Math.min(500, Number(limit) || 100)));
    },
  };
}
