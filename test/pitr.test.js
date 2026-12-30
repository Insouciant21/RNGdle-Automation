import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

import {
  PitCoordinator,
  PitError,
  createMemoryGuardBackend,
  createGuardDoBackend,
  parseRestoreRequest,
  isUsableBookmark,
  isPitrUnsupportedError,
} from "../src/cloud/pitr.js";
import { AutomationService } from "../src/cloud/service.js";
import { configToEnv } from "../src/cloud/config.js";
import { INTERNAL_HEADERS } from "../src/access-auth.js";
import { MemoryStorage, fixtureConfig } from "./helpers/cloud-fixture.js";
import { createJwtFixture, serviceAdminHeaders, serviceBrowserHeaders } from "./helpers/access-fixture.js";

const VALID_BM = "00000001-00000002-a1b2c3d4e5f6a7b8c9d0e1f2";
const VALID_UNDO_BM = "00000003-00000004-f6e5d4c3b2a1908070605040";
const VALID_PRE_BM = "00000005-00000006-11223344556677889900aabb";
const VALID_TS_BM = "00000007-00000008-aabbccddeeff001122334455";

// ---- Minimal HTTP & Worker-hook helpers ----

function adminReq(path, body, method) {
  const m = method ?? (body === undefined ? "GET" : "POST");
  return new Request(`https://control.example.com${path}`, {
    method: m,
    headers: { "Content-Type": "application/json", ...serviceAdminHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function browserApiReq(path, body) {
  const m = body === undefined ? "GET" : "POST";
  return new Request(`https://control.example.com${path}`, {
    method: m,
    headers: { "Content-Type": "application/json", ...serviceBrowserHeaders({ method: m }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Simulated DO storage (extends MemoryStorage so private SQL fields work)
// modeling Cloudflare PITR bookmarks and session-restore-on-restart.
class SimulatedPitStorage extends MemoryStorage {
  constructor({ pitrSupported = true, zeroCurrentBookmark = false } = {}) {
    super();
    this.pitrSupported = pitrSupported;
    this.zeroCurrentBookmark = zeroCurrentBookmark;
    this.generation = 0;
    this.currentBookmark = "bm-gen-0-abcdef1234567890";
    this.snapshots = new Map();
    this.pendingRestore = null;
    this.calls = { getBookmarkForTime: [], onNextSessionRestoreBookmark: [], getCurrentBookmark: 0 };
    this.override = {};
  }

  dumpKvMeta() {
    try { return [...this.sql.exec("SELECT key, value FROM kv_meta")].map((r) => [r.key, r.value]); }
    catch { return []; }
  }

  snapshotNow() {
    this.generation++;
    this.currentBookmark = `bm-gen-${this.generation}-abcdef1234567890`;
    this.snapshots.set(this.currentBookmark, { entries: structuredClone([...this.data.entries()]), kvMeta: this.dumpKvMeta(), alarm: this.alarm });
  }

  async put(key, val) {
    await super.put(key, val);
    this.snapshotNow();
  }

  async putKv(key, val) { await super.put(key, val); this.snapshotNow(); }

  bookmarkAtGeneration(gen) {
    return [...this.snapshots.keys()].find((k) => k.startsWith(`bm-gen-${gen}-`));
  }

  async getCurrentBookmark() {
    this.calls.getCurrentBookmark++;
    if (this.pitrSupported) return this.zeroCurrentBookmark ? "00000000-00000000-00000000000000000000000000000000" : this.currentBookmark;
    throw new Error("This Durable Object's storage back-end does not implement point-in-time recovery.");
  }

  async getBookmarkForTime(date) {
    this.calls.getBookmarkForTime.push(date);
    if (!this.pitrSupported) throw new Error("This Durable Object's storage back-end does not implement point-in-time recovery.");
    return [...this.snapshots.keys()].at(-1) ?? this.currentBookmark;
  }

  async onNextSessionRestoreBookmark(bookmark) {
    if (this.override.onNextSessionRestoreBookmark) return this.override.onNextSessionRestoreBookmark(bookmark);
    this.calls.onNextSessionRestoreBookmark.push(bookmark);
    if (!this.pitrSupported) throw new Error("This Durable Object's storage back-end does not implement point-in-time recovery.");
    if (!isUsableBookmark(bookmark)) throw new Error(`Invalid bookmark`);
    // In real PITR, undoBookmark represents current pre-restore state. Map unknown target to earliest snapshot.
    const targetSnapshot = this.snapshots.get(bookmark) ?? this.snapshots.values().next().value;
    this.snapshots.set("__target_placeholder__", targetSnapshot); // not a real bookmark
    this.snapshots.delete("__target_placeholder__");
    this.pendingRestore = { targetSnapshot, targetBookmark: bookmark, undoBookmark: this.currentBookmark };
    return this.currentBookmark;
  }

  applyNextSessionRestore() {
    if (!this.pendingRestore) return false;
    const snap = this.pendingRestore.targetSnapshot ?? this.snapshots.values().next().value;
    // Restore kv_meta rows and alarm to snapshot state; record target snapshot in data for marker reads
    for (const [k, v] of snap.kvMeta) {
      this.sql.exec("INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, v);
    }
    for (const [k, v] of snap.entries ?? []) this.data.set(k, structuredClone(v));
    this.alarm = null;
    this.pendingRestore = null;
    return true;
  }
}

function createSimulatedPitStorage(opts) {
  return new SimulatedPitStorage(opts);
}

function createServiceWithPit({ storageSim, guardBackend, abortImpl, nowIso = "2026-10-18T05:00:00Z", extraDeps = {}, envExtra = {}, retries = 2, retryDelayMs = 0 }) {
  const abortCalls = [];
  const raw = storageSim;
  const pit = new PitCoordinator({
    rawStorage: raw,
    serviceStorage: null,
    guardBackend,
    objectId: "primary-object-id",
    abortFn: (reason, options) => {
      abortCalls.push({ reason, options });
      if (abortImpl) return abortImpl(reason, options);
      throw new Error("__SIMULATED_DO_SESSION_ABORT__");
    },
    now: () => new Date(nowIso),
    guardWriteRetries: retries,
    retryDelayMs,
  });
  const env = { ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com", ...envExtra };
  const service = new AutomationService(storageSim, env, { now: () => new Date(nowIso), pit, ...extraDeps });
  pit.serviceStorage = service.storage;
  return { service, pit, abortCalls, storageSim };
}

// Load worker.js with `cloudflare:workers` mocked so we can exercise the real
// Automation Durable Object class (guard instance vs primary instance).
async function loadWorkerModuleWithMocks() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") return { url: "virtual:cf-workers-pitr", shortCircuit: true };
      if (specifier === "@astrojs/cloudflare/handler") return { url: "virtual:astro-handler-pitr", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual:cf-workers-pitr") {
        return {
          format: "module",
          source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
          shortCircuit: true,
        };
      }
      if (url === "virtual:astro-handler-pitr") {
        return { format: "module", source: "export async function handle() { return new Response('astro'); }", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const mod = await import("../src/worker.js");
    return mod;
  } finally {
    // Keep module imported, deregister hooks
    hooks.deregister();
  }
}

test("PITR pure helpers: isUsableBookmark rejects zero/short/invalid strings; isPitrUnsupportedError matches workerd message", () => {
  assert.equal(isUsableBookmark(VALID_BM), true);
  assert.equal(isUsableBookmark("00000000-00000000-00000000000000000000000000000000"), false);
  assert.equal(isUsableBookmark("00000000-00000000-00000000-00000000000000000000000000000000"), false);
  assert.equal(isUsableBookmark("short"), false);
  assert.equal(isUsableBookmark(""), false);
  assert.equal(isUsableBookmark(null), false);
  assert.equal(isUsableBookmark("abc def with spaces and punctuation!"), false);

  assert.equal(isPitrUnsupportedError(new Error("This Durable Object's storage back-end does not implement point-in-time recovery.")), true);
  assert.equal(isPitrUnsupportedError(new Error("network timeout")), false);

  // parseRestoreRequest validations
  assert.throws(() => parseRestoreRequest({}), /Confirmation phrase/);
  assert.throws(() => parseRestoreRequest({ confirm: "yes", bookmark: VALID_BM }), /Confirmation phrase/);
  assert.throws(() => parseRestoreRequest({ confirm: "RESTORE" }), /exactly one of bookmark or timestamp/);
  assert.throws(() => parseRestoreRequest({ confirm: "RESTORE", bookmark: VALID_BM, timestamp: "2026-10-18T00:00:00Z" }), /exactly one/);
  assert.throws(() => parseRestoreRequest({ confirm: "RESTORE", bookmark: "00000000-00000000-00000000000000000000000000000000" }), /non-zero/);
  assert.throws(() => parseRestoreRequest({ confirm: "RESTORE", timestamp: "not-a-date" }), /timestamp must be a valid/);
  assert.throws(() => parseRestoreRequest({ confirm: "RESTORE", bookmark: VALID_BM, operationId: "short" }), /operationId/);

  const ok = parseRestoreRequest({ confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_valid_1234" });
  assert.deepEqual({ mode: ok.mode, bookmark: ok.bookmark, operationId: ok.operationId }, { mode: "restore", bookmark: VALID_BM, operationId: "op_valid_1234" });
  const okTs = parseRestoreRequest({ confirm: "RESTORE", timestamp: "2026-10-18T01:00:00Z" }, { now: () => new Date("2026-10-18T02:00:00Z") });
  assert.equal(okTs.timestampMs, Date.parse("2026-10-18T01:00:00Z"));
});

test("Local unsupported PITR backend returns 501 (bookmark, timestamp restore, pre-bookmark current zero) without arming guard or aborting", async () => {
  // 1. getCurrentBookmark returns all-zero -> /__admin/pitr/bookmark returns 501 pitr_unsupported
  const s1 = createSimulatedPitStorage({ zeroCurrentBookmark: true });
  const gb1 = createMemoryGuardBackend();
  const r1 = createServiceWithPit({ storageSim: s1, guardBackend: gb1 });
  const resBm = await r1.service.fetch(adminReq("/__admin/pitr/bookmark"));
  assert.equal(resBm.status, 501);
  assert.equal((await resBm.json()).code, "pitr_unsupported");

  // 2. getBookmarkForTime throws unsupported -> 501, guard stays empty, no abort
  const s2 = createSimulatedPitStorage({ pitrSupported: false });
  const gb2 = createMemoryGuardBackend();
  const r2 = createServiceWithPit({ storageSim: s2, guardBackend: gb2 });
  const resTs = await r2.service.fetch(adminReq("/__admin/pitr/restore", { timestamp: "2026-10-17T12:00:00Z", confirm: "RESTORE" }));
  assert.equal(resTs.status, 501);
  assert.equal((await resTs.json()).code, "pitr_unsupported");
  assert.equal(await gb2.read(), null);
  assert.equal(r2.abortCalls.length, 0);

  // 3. Explicit bookmark resolves, but onNextSessionRestoreBookmark throws unsupported -> 501, guard cleared, no abort, business paused
  const s3 = createSimulatedPitStorage();
  s3.override.onNextSessionRestoreBookmark = async () => {
    throw new Error("This Durable Object's storage back-end does not implement point-in-time recovery.");
  };
  const gb3 = createMemoryGuardBackend();
  const r3 = createServiceWithPit({ storageSim: s3, guardBackend: gb3 });
  await r3.service.storage.put("meta", { paused: false, authenticated: true });
  const resDirect = await r3.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE" }));
  assert.equal(resDirect.status, 501);
  assert.equal((await resDirect.json()).code, "pitr_unsupported");
  assert.equal(await gb3.read(), null, "guard record must be cleaned up on 501 unsupported so operator is not locked out");
  assert.equal((await r3.service.meta()).paused, true);
  assert.equal(r3.abortCalls.length, 0);
});

test("PITR endpoints require admin internal context (browser kind gets 404 at fetch boundary, 403 at pitAdmin boundary) and validate payloads", async () => {
  const s = createSimulatedPitStorage();
  const gb = createMemoryGuardBackend();
  const { service } = createServiceWithPit({ storageSim: s, guardBackend: gb });

  const browserRes = await service.fetch(browserApiReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM }));
  assert.equal(browserRes.status, 404);

  // Missing confirm -> 400
  const noConfirm = await service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM }));
  assert.equal(noConfirm.status, 400);
  assert.equal((await noConfirm.json()).code, "confirmation_required");

  // Bad method on status -> 405
  const wrongMethod = await service.fetch(adminReq("/__admin/pitr/status", { confirm: "RESTORE" }, "POST"));
  assert.equal(wrongMethod.status, 405);

  // Unknown sub-route -> 404
  const unknown = await service.fetch(adminReq("/__admin/pitr/bogus", {}, "POST"));
  assert.equal(unknown.status, 404);
  assert.equal(s.calls.onNextSessionRestoreBookmark.length, 0);
});

test("PitCoordinator full restore sequence: guard write(preparing) -> pause/deleteAlarm -> onNextSessionRestoreBookmark -> guard write(armed, undoBookmark) -> abort(retryAlarm:false), then next session boots paused at restored_paused", async () => {
  const s = createSimulatedPitStorage();
  // Seed kv_meta via storage.put (writes kv_meta SQL) and snapshot generations
  await s.put("meta", { paused: false, authenticated: true });
  await s.put("marker", "old-state-at-gen-1");
  s.snapshotNow();
  const oldBookmark = s.currentBookmark;
  await s.put("marker", "new-state-at-gen-2");

  const guardBackend = createMemoryGuardBackend();
  const order = [];
  const wrappedGb = {
    async read() { return guardBackend.read(); },
    async write(rec) { order.push(`guard-write:${rec.phase}`); return guardBackend.write(rec); },
    async clear() { order.push("guard-clear"); return guardBackend.clear(); },
  };
  s.override.onNextSessionRestoreBookmark = async (bm) => {
    order.push("onNextSessionRestoreBookmark");
    s.calls.onNextSessionRestoreBookmark.push(bm);
    s.pendingRestore = { targetBookmark: bm, targetSnapshot: s.snapshots.get(bm), undoBookmark: s.currentBookmark };
    return s.currentBookmark;
  };

  const r = createServiceWithPit({ storageSim: s, guardBackend: wrappedGb });
  await s.put("meta", { paused: false, authenticated: true });
  await s.setAlarm(Date.now() + 60_000);

  const res = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: oldBookmark, confirm: "RESTORE", operationId: "op_full_restore_001" })).catch(() => null);
  // service.fetch catches errors, including our __SIMULATED_DO_SESSION_ABORT__, returning JSON status 400
  assert.ok(res, "fetch returned JSON response after caught abort simulation");
  const body = await res.json();
  assert.match(body.message, /__SIMULATED_DO_SESSION_ABORT__/);

  assert.deepEqual(order, ["guard-write:preparing", "onNextSessionRestoreBookmark", "guard-write:armed"]);
  assert.equal(r.abortCalls.length, 1);
  assert.deepEqual(r.abortCalls[0], { reason: "PITR restore requested", options: { retryAlarm: false } });

  const armedGuard = await guardBackend.read();
  assert.equal(armedGuard.phase, "armed");
  assert.equal(armedGuard.operationId, "op_full_restore_001");
  assert.ok(isUsableBookmark(armedGuard.undoBookmark), "undoBookmark persisted");
  assert.equal(armedGuard.targetBookmark, oldBookmark);
  assert.equal((await r.service.meta()).paused, true);

  // Simulate new DO session after abort: apply pending PITR restore and run startup
  const applied = s.applyNextSessionRestore();
  assert.equal(applied, true, "simulated storage applied restore to target bookmark");

  const gb2 = createMemoryGuardBackend(await guardBackend.read());
  const r2 = createServiceWithPit({ storageSim: s, guardBackend: gb2 });
  const startupRes = await r2.pit.startup();
  assert.equal(startupRes.guardActive, true);
  assert.equal(startupRes.guardUnavailable, false);
  assert.equal(startupRes.record.phase, "restored_paused");

  assert.equal((await r2.service.meta()).paused, true, "business remains paused after restore");
  assert.equal(await s.getAlarm(), null, "no DO alarm after restore");
  // Persisted kv_meta table was restored -> `marker` key is back to old-state-at-gen-1!
  assert.equal(await s.get("marker"), "old-state-at-gen-1");

  const nextStatus = await (await r2.service.fetch(adminReq("/__admin/pitr/status"))).json();
  assert.equal(nextStatus.guardActive, true);
  assert.equal(nextStatus.phase, "restored_paused");
  assert.equal(nextStatus.paused, true);
  assert.equal(nextStatus.operationId, "op_full_restore_001");

  // Same operationId repeat call -> idempotent alreadyApplied (no new abort, no new restore scheduled)
  const repeat = await r2.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: oldBookmark, confirm: "RESTORE", operationId: "op_full_restore_001" }));
  assert.equal(repeat.status, 200);
  const repBody = await repeat.json();
  assert.equal(repBody.alreadyApplied, true);
  assert.equal(repBody.paused, true);
  assert.equal(r2.abortCalls.length, 0);

  // Undo using the persisted undoBookmark: guardBackend still has undoBookmark from restored record
  assert.equal(gb2 && (await gb2.read()).undoBookmark, armedGuard.undoBookmark);
});

test("PITR restore aborts cleanly on failures at each phase WITHOUT losing fail-closed protection", async (t) => {
  // 1. Step 1 guard write fails -> abort NOT called, onNextSessionRestoreBookmark NOT called, no guard record left
  await t.test("step 1 guard write failure refuses to touch session", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend();
    const failingGb = { read: () => gb.read(), write: async () => { throw new Error("guard storage unavailable"); }, clear: () => gb.clear() };
    const r = createServiceWithPit({ storageSim: s, guardBackend: failingGb });
    const res = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE" }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "pitr_guard_write_failed");
    assert.equal(r.abortCalls.length, 0);
    assert.equal(s.calls.onNextSessionRestoreBookmark.length, 0);
    assert.equal(await gb.read(), null);
  });

  // 2. Unknown error from onNextSessionRestoreBookmark -> guard KEPT active (fail-closed), abort NOT called, resume returns 409
  await t.test("onNextSessionRestoreBookmark unknown error keeps guard active and blocks resume", async () => {
    const s = createSimulatedPitStorage();
    s.override.onNextSessionRestoreBookmark = async () => { throw new Error("coordinator socket closed unexpectedly"); };
    const gb = createMemoryGuardBackend();
    const r = createServiceWithPit({ storageSim: s, guardBackend: gb });
    const res = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE" }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "pitr_preparation_failed");
    assert.equal(r.abortCalls.length, 0);
    const rec = await gb.read();
    assert.equal(rec.phase, "preparing");
    const resumeRes = await r.service.fetch(adminReq("/__admin/resume", {}, "POST"));
    assert.equal(resumeRes.status, 409);
    assert.equal((await resumeRes.json()).code, "pitr_guard_active");
  });

  // 3. guard.write(armed) fails twice then succeeds on third try -> abort proceeds
  await t.test("bounded retry persists armed undoBookmark then aborts", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend();
    let armedAttempts = 0;
    const flakyGb = {
      read: () => gb.read(),
      write: async (rec) => {
        if (rec.phase === "armed") {
          armedAttempts++;
          if (armedAttempts < 3) throw new Error("transient guard write timeout");
        }
        return gb.write(rec);
      },
      clear: () => gb.clear(),
    };
    const r = createServiceWithPit({ storageSim: s, guardBackend: flakyGb, retries: 3, retryDelayMs: 0 });
    await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE", operationId: "op_retry_armed_ok" }));
    assert.equal(armedAttempts, 3);
    assert.equal(r.abortCalls.length, 1);
    assert.equal((await gb.read()).phase, "armed");
    assert.ok(isUsableBookmark((await gb.read()).undoBookmark));
  });

  // 4. guard.write(armed) fails ALL attempts -> abort SKIPPED (never unguarded abort), guard preparing record still present
  await t.test("persistent armed write failure SKIPS abort and keeps guard fail-closed across restart", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend();
    const alwaysFailArmed = {
      read: () => gb.read(),
      write: async (rec) => {
        if (rec.phase === "armed") throw new Error("guard write consistently failing");
        return gb.write(rec);
      },
      clear: () => gb.clear(),
    };
    const r = createServiceWithPit({ storageSim: s, guardBackend: alwaysFailArmed, retries: 3, retryDelayMs: 0 });
    await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE", operationId: "op_persist_fail" }));
    assert.equal(r.abortCalls.length, 0, "MUST NOT call ctx.abort() when undoBookmark could not be persisted to guard");
    const rec = await gb.read();
    assert.equal(rec.phase, "preparing", "original preparing guard record from step 1 remains intact");

    // Next session (simulated restart without restore): still sees guard, stays paused, blocks side effects
    const r2 = createServiceWithPit({ storageSim: s, guardBackend: gb });
    await s.put("meta", { paused: false, authenticated: true });
    await r2.pit.startup();
    assert.equal((await r2.service.meta()).paused, true);
    const exec = await r2.service.fetch(browserApiReq("/api/email/send", { type: "result" }));
    assert.equal(exec.status, 409);
  });

  // 5. abortFn returns unexpectedly -> reported as 503 pitr_abort_not_effective (NOT 2xx success), guard stays armed
  await t.test("abortFn returning without terminating session reports non-success 503", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend();
    const r = createServiceWithPit({ storageSim: s, guardBackend: gb, abortImpl: () => undefined });
    const res = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_BM, confirm: "RESTORE" }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "pitr_abort_not_effective");
    assert.equal((await gb.read()).phase, "armed");
  });
});

test("PITR idempotency, conflicts, and undo using undoBookmark || preRestoreBookmark", async (t) => {
  await t.test("active different operationId blocks concurrent restore with 409", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend({ operationId: "op_other_active_1", phase: "armed", targetBookmark: VALID_BM, mode: "restore" });
    const r = createServiceWithPit({ storageSim: s, guardBackend: gb });
    const res = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_TS_BM, confirm: "RESTORE", operationId: "op_new_different_2" }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "pitr_operation_in_progress");
    assert.equal(r.abortCalls.length, 0);
  });

  await t.test("undo works after restored_paused, preferring undoBookmark over preRestoreBookmark; refuses when neither exists", async () => {
    const s = createSimulatedPitStorage();
    // Seed undoBookmark and preRestoreBookmark into known snapshots so onNextSessionRestoreBookmark resolves
    await s.putKv("tag", "undo-target-state");
    const undoBm = s.currentBookmark;
    await s.putKv("tag", "intermediate-state");
    const preBm = s.currentBookmark;
    await s.putKv("tag", "post-restore-state");

    const gb = createMemoryGuardBackend({
      operationId: "op_prior_restore_99",
      mode: "restore",
      phase: "restored_paused",
      targetBookmark: VALID_BM,
      undoBookmark: undoBm,
      preRestoreBookmark: preBm,
    });
    const r = createServiceWithPit({ storageSim: s, guardBackend: gb });

    // Undo does not accept bookmark/timestamp overrides
    const badUndo = await r.service.fetch(adminReq("/__admin/pitr/undo", { confirm: "RESTORE", bookmark: VALID_BM }));
    assert.equal(badUndo.status, 400);

    const undoRes = await r.service.fetch(adminReq("/__admin/pitr/undo", { confirm: "RESTORE", operationId: "op_undo_0001" }));
    assert.ok(undoRes);
    await gb.read().then(async (rec) => {
      assert.equal(rec.mode, "undo");
      assert.equal(rec.targetBookmark, undoBm, "undo targeted undoBookmark, not preRestoreBookmark");
      assert.equal(rec.phase, "armed");
    });

    // Missing undoBookmark falls back to preRestoreBookmark:
    const gb2 = createMemoryGuardBackend({
      operationId: "op_prior_restore_100",
      mode: "restore",
      phase: "restored_paused",
      targetBookmark: VALID_BM,
      undoBookmark: null,
      preRestoreBookmark: preBm,
    });
    const r2 = createServiceWithPit({ storageSim: s, guardBackend: gb2 });
    await r2.service.fetch(adminReq("/__admin/pitr/undo", { confirm: "RESTORE", operationId: "op_undo_0002" }));
    assert.equal((await gb2.read()).targetBookmark, preBm);

    // Neither bookmark available -> 409 pitr_undo_unavailable
    const gb3 = createMemoryGuardBackend({
      operationId: "op_prior_restore_101",
      mode: "restore",
      phase: "restored_paused",
      targetBookmark: VALID_BM,
      undoBookmark: null,
      preRestoreBookmark: null,
    });
    const r3 = createServiceWithPit({ storageSim: s, guardBackend: gb3 });
    const res3 = await r3.service.fetch(adminReq("/__admin/pitr/undo", { confirm: "RESTORE", operationId: "op_undo_0003" }));
    assert.equal(res3.status, 409);
    assert.equal((await res3.json()).code, "pitr_undo_unavailable");
    assert.equal(r3.abortCalls.length, 0);
  });

  await t.test("different operationId restore is blocked while guard record exists (409 pitr_guard_active); clear-guard clears it while keeping business paused", async () => {
    const s = createSimulatedPitStorage();
    const gb = createMemoryGuardBackend({ operationId: "op_done_12345", mode: "restore", phase: "restored_paused", targetBookmark: VALID_BM });
    const r = createServiceWithPit({ storageSim: s, guardBackend: gb });
    await s.put("meta", { paused: false });

    const resBlocked = await r.service.fetch(adminReq("/__admin/pitr/restore", { bookmark: VALID_TS_BM, confirm: "RESTORE", operationId: "op_after_done_1" }));
    assert.equal(resBlocked.status, 409);
    assert.equal((await resBlocked.json()).code, "pitr_guard_active");

    const clearRes = await r.service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { cleared: true, guard: null, paused: true });
    assert.equal(await gb.read(), null);
    assert.equal((await r.service.meta()).paused, true);

    // After clearing guard, resume is permitted again (operator explicitly resumes).
    const resumeRes = await r.service.fetch(adminReq("/__admin/resume", {}, "POST"));
    assert.equal(resumeRes.status, 200);
    assert.equal((await r.service.meta()).paused, false);
  });
});

test("Guard unavailable (guard DO read fails) fails closed across ALL side-effect entry points with 503/409, while reads stay safe", async () => {
  const s = createSimulatedPitStorage();
  let failReads = true;
  const gb = createMemoryGuardBackend({ operationId: "op_unavail", phase: "restored_paused" });
  const flakyGb = {
    read: async () => { if (failReads) throw new Error("guard DO unreachable"); return gb.read(); },
    write: (r) => gb.write(r),
    clear: () => gb.clear(),
  };
  let externalRolls = 0, likesCalls = 0, followLinks = 0;
  const { service } = createServiceWithPit({
    storageSim: s,
    guardBackend: flakyGb,
    extraDeps: {
      getRoll: async () => { externalRolls++; return { number: 1 }; },
      processReturnLikes: async () => { likesCalls++; },
      followAuthenticationLink: async () => { followLinks++; },
      fetchAchievements: async () => ({}),
    },
  });
  await s.put("meta", { paused: false, authenticated: true });
  await s.setAlarm(Date.now() + 60_000);

  // Direct resume blocked -> 409 with pitr_guard_unavailable (assert directly via handlePauseResume -> throws PitError caught by fetch?)
  // handlePauseResume in service.fetch is NOT inside the outer try/catch? Check fetch structure: fetch has try/catch!
  const resumeRes = await service.fetch(adminReq("/__admin/resume", {}, "POST"));
  assert.ok([409, 503].includes(resumeRes.status), `unexpected resume status ${resumeRes.status}`);

  for (const [method, path, body] of [
    ["PATCH", "/api/settings", { POEM_ENABLED: false }],
    ["POST", "/api/email/send", { type: "result" }],
    ["POST", "/api/achievements/refresh", {}],
    ["POST", "/api/auth-link", { link: "https://www.rngdle.com/magic/x" }],
  ]) {
    const reqFn = method === "PATCH"
      ? new Request(`https://control.example.com${path}`, { method, headers: { "Content-Type": "application/json", ...serviceBrowserHeaders({ method }) }, body: JSON.stringify(body) })
      : browserApiReq(path, body);
    const res = await service.fetch(reqFn);
    assert.equal(res.status, 503, `${method} ${path} must fail closed 503 while guard unavailable, got ${res.status}`);
    assert.equal((await res.json()).code, "pitr_guard_unavailable");
  }

  // Admin import & verify also fail closed
  const impRes = await service.fetch(adminReq("/__admin/import", { version: 1 }));
  assert.equal(impRes.status, 503);
  const verRes = await service.fetch(adminReq("/__admin/verify", { type: "email-binding" }));
  assert.equal(verRes.status, 503);

  // Workflow RPCs & inbound email & alarms blocked
  const execStep = await service.runWorkflowStageStep("2026-10-18", "rngdle", "k1").catch((e) => ({ err: e }));
  assert.ok(execStep.err);
  assert.equal(execStep.err.code, "pitr_guard_unavailable");

  const readState = await service.readWorkflowState("2026-10-18");
  assert.equal(readState.action, "wait", "readWorkflowState stays in calm wait (not finish!) during guard outage");

  assert.equal((await service.tickReturnLikes()).skipped, true);
  const inb = await service.processInboundEmail({ from: "a@b", to: "c@d", raw: new Uint8Array([65]) });
  assert.equal(inb.accepted, false);

  const wd = await service.workflowWatchdogSnapshot("2026-10-18");
  assert.equal(wd.ensureWorkflow, false);
  assert.equal(await s.getAlarm(), null, "likes alarm cleared during guard block");
  assert.equal(externalRolls, 0);
  assert.equal(likesCalls, 0);
  assert.equal(followLinks, 0);

  // pitr-status reports guardUnavailable: true and paused: true
  const status = await (await service.fetch(adminReq("/__admin/pitr/status"))).json();
  assert.equal(status.guardUnavailable, true);
  assert.equal(status.paused, true);

  // Recovery once guard DO is reachable again: clear guard -> business still paused
  failReads = false;
  const clear = await service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
  assert.equal(clear.status, 200);
  assert.equal((await service.meta()).paused, true);
});

test("Guard DO vs primary DO isolation via real Automation class: guard never instantiates business service, primary startup guard restores paused state under blockConcurrencyWhile", async () => {
  const { Automation } = await loadWorkerModuleWithMocks();
  const ns = {
    idFromName(name) {
      const octet = { primary: "a", "pitr-guard": "b", "bot-notifications": "c", "email-notifications": "d" }[name];
      const hex = octet.repeat(64);
      return { hex, equals(other) { return Boolean(other) && (other.hex === hex || other.toString() === hex); } };
    },
    getByName(name) {
      ns._getByNameCalls = (ns._getByNameCalls ?? 0) + 1;
      const entry = liveInstances.get(name);
      if (!entry) throw new Error(`No live instance for ${name}`);
      return new Proxy({}, {
        get(_t, prop) {
          if (prop === "then") return undefined;
          const val = entry[prop];
          return typeof val === "function" ? val.bind(entry) : val;
        },
      });
    },
  };
  const liveInstances = new Map();
  const env = { ...configToEnv(fixtureConfig), CONTROL_PUBLIC_URL: "https://control.example.com", AUTOMATION: ns };

  // 1. Construct guard instance first
  const guardRawStorage = new MemoryStorage();
  const guardCtx = {
    id: { toString: () => "b".repeat(64), equals(other) { return other?.hex === "b".repeat(64); } },
    storage: guardRawStorage,
    blockConcurrencyWhile(fn) { return fn(); },
    abort() { throw new Error("unexpected guard abort"); },
  };
  const guardDo = new Automation(guardCtx, env);
  assert.equal(guardDo.service, null, "guard DO must NOT instantiate AutomationService");
  assert.equal(guardDo.isPitGuard, true);

  // Guard DO has NO business tables created in its SQLite
  const guardTables = guardRawStorage.sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray();
  assert.equal(guardTables.some((t) => t.name === "days" || t.name === "kv_meta"), false, "guard DO must not create business SQLite tables");
  await assert.rejects(async () => guardDo.alarm(), /only served by|pitr-guard/);
  await assert.rejects(async () => guardDo.fetch(new Request("https://internal/")), /pitr-guard/);
  await assert.rejects(async () => guardDo.rpcStatus(), /pitr-guard/);

  // Guard narrow RPCs work
  assert.equal(await guardDo.pitrGuardRead(), null);
  await guardDo.pitrGuardWrite({ operationId: "op_from_guard_test", phase: "armed", targetBookmark: VALID_BM, paused: true });
  assert.equal((await guardDo.pitrGuardRead()).operationId, "op_from_guard_test");
  liveInstances.set("pitr-guard", guardDo);

  // 2. Construct primary DO -> constructor calls blockConcurrencyWhile -> startup guard reads guard DO, forces meta.paused=true, deleteAlarm, advances phase to restored_paused
  const primaryStorageSim = createSimulatedPitStorage();
  const seedService = new AutomationService(primaryStorageSim, configToEnv(fixtureConfig));
  await seedService.storage.put("meta", { paused: false, authenticated: true });
  await primaryStorageSim.setAlarm(Date.now() + 60_000);
  primaryStorageSim.snapshotNow();

  const primaryCtx = {
    id: { toString: () => "a".repeat(64), equals(other) { return other?.hex === "a".repeat(64); } },
    storage: primaryStorageSim,
    blockConcurrencyWhile(fn) { primaryCtx.bcwPromise = fn(); return primaryCtx.bcwPromise; },
    abort() { throw new Error("__PRIMARY_CTX_ABORT__"); },
  };
  const primaryDo = new Automation(primaryCtx, env);
  assert.ok(primaryDo.service, "primary DO initializes AutomationService");
  assert.equal(primaryDo.isPitGuard, false);
  assert.ok(primaryCtx.bcwPromise, "primary constructor registered blockConcurrencyWhile");
  await primaryDo.guardReady;

  const callsBeforeStatus = ns._getByNameCalls ?? 0;
  await primaryDo.pit.statusPayload();
  await primaryDo.pit.statusPayload();
  assert.ok((ns._getByNameCalls ?? 0) >= callsBeforeStatus + 2, "worker passes a getStub factory so every guard read acquires a fresh stub via namespace.getByName");

  const updatedGuard = await guardDo.pitrGuardRead();
  assert.equal(updatedGuard.phase, "restored_paused");
  assert.equal((await primaryDo.service.meta()).paused, true, "primary startup guard forced meta.paused = true");
  assert.equal(await primaryStorageSim.getAlarm(), null, "primary startup guard deleted DO alarm");

  // Side effects on primary blocked with 409 pitr_guard_active; resume returns 409
  const execViaDo = await primaryDo.runWorkflowStageStep("2026-10-18", "rngdle", "wf-blocked").then(() => null, (e) => e);
  assert.ok(execViaDo);
  assert.equal(execViaDo.statusCode, 409);
  assert.equal(execViaDo.code, "pitr_guard_active");

  const resumeViaFetch = await primaryDo.fetch(adminReq("/__admin/resume", {}, "POST"));
  assert.equal(resumeViaFetch.status, 409);

  // clear-guard via primary fetch -> guard record removed from guard DO, business still paused
  const clearViaFetch = await primaryDo.fetch(adminReq("/__admin/pitr/clear-guard", {}));
  assert.equal(clearViaFetch.status, 200);
  assert.equal(await guardDo.pitrGuardRead(), null);
  assert.equal((await primaryDo.service.meta()).paused, true);

  // Now resume succeeds
  const resumeOk = await primaryDo.fetch(adminReq("/__admin/resume", {}, "POST"));
  assert.equal(resumeOk.status, 200);
});

test("Worker entry routes /__admin/pitr/* ONLY for Access Service Token JWT (browser JWT gets 403 at Worker before reaching DO) and never exposes guard DO via HTTP", async () => {
  const { default: worker } = await (async () => {
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "cloudflare:workers") return { url: "virtual:cf-workers-pitr2", shortCircuit: true };
        if (specifier === "@astrojs/cloudflare/handler") return { url: "virtual:astro-handler-pitr2", shortCircuit: true };
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === "virtual:cf-workers-pitr2") {
          return {
            format: "module",
            source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
            shortCircuit: true,
          };
        }
        if (url === "virtual:astro-handler-pitr2") {
          return { format: "module", source: "export async function handle() { return new Response('astro'); }", shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
    try {
      return await import("../src/worker.js");
    } finally {
      hooks.deregister();
    }
  })();
  const jwt = await createJwtFixture();
  const adminToken = await jwt.adminJwt();
  const browserToken = await jwt.browserJwt();
  const calls = [];

  const env = {
    ...jwt.env,
    AUTOMATION: {
      getByName(name) {
        return {
          async fetch(request) {
            calls.push({ name, kind: request.headers.get(INTERNAL_HEADERS.kind), url: request.url });
            return Response.json({ reached: true, kind: request.headers.get(INTERNAL_HEADERS.kind) });
          },
        };
      },
    },
  };

  // Browser user token on /__admin/pitr/restore -> 403 not_service_token, DO NEVER called
  const browserTry = await worker.fetch(new Request(`${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/restore`, {
    method: "POST",
    headers: { "cf-access-jwt-assertion": browserToken, "content-type": "application/json" },
    body: JSON.stringify({ confirm: "RESTORE", bookmark: VALID_BM }),
  }), env, {});
  assert.equal(browserTry.status, 403);

  // Mint a token with correct admin audience but user identity (non-empty sub) -> rejected with not_service_token
  const wrongKindToken = await jwt.mint({ aud: jwt.env.ACCESS_ADMIN_AUD, sub: "user-sub-999" });
  const wrongKindTry = await worker.fetch(new Request(`${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/restore`, {
    method: "POST",
    headers: { "cf-access-jwt-assertion": wrongKindToken, "content-type": "application/json" },
    body: JSON.stringify({ confirm: "RESTORE", bookmark: VALID_BM }),
  }), env, {});
  assert.equal(wrongKindTry.status, 403);
  assert.equal((await wrongKindTry.json()).code, "not_service_token");
  assert.equal(calls.length, 0);

  // Anonymous request on /__admin/pitr/status -> 401 (or 302? Worker returns 401 for missing_token in authErrorResponse)
  const anonTry = await worker.fetch(new Request(`${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/status`), env, {});
  assert.equal(anonTry.status, 401);
  assert.equal(calls.length, 0);

  // Service Token admin JWT -> forwarded to primary DO with INTERNAL_HEADERS.kind = "admin" and client spoofed headers stripped
  const adminOk = await worker.fetch(new Request(`${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/status`, {
    headers: { "cf-access-jwt-assertion": adminToken, [INTERNAL_HEADERS.kind]: "browser" },
  }), env, {});
  assert.equal(adminOk.status, 200);
  assert.deepEqual(calls, [{ name: "primary", kind: "admin", url: `${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/status` }]);

  // Non-admin paths are NEVER sent to pitr-guard; client requesting arbitrary name cannot influence target DO
  const spoof = await worker.fetch(new Request(`${jwt.env.CONTROL_PUBLIC_URL}/__admin/pitr/status?do=pitr-guard`, {
    headers: { "cf-access-jwt-assertion": adminToken },
  }), env, {});
  assert.equal(spoof.status, 200);
  assert.ok(calls.every((c) => c.name === "primary"), "Worker must always route __admin to primary DO only");
});

test("P1 #1 regression: clear-guard is REFUSED in the same session after restore registration or uncertain outcome, even if armed persist failed", async () => {
  // Case A: onNextSessionRestoreBookmark succeeds, armed write fails all retries.
  // Old snapshot had paused: false; without protection next session would execute!
  {
    const storageSim = createSimulatedPitStorage();
    const gbInner = createMemoryGuardBackend();
    let failArmed = true;
    const guardBackend = {
      read: () => gbInner.read(),
      write: async (rec) => {
        if (failArmed && rec.phase === "armed") throw new Error("guard DO temporarily unreachable");
        return gbInner.write(rec);
      },
      clear: () => gbInner.clear(),
    };
    const ctx1 = createServiceWithPit({ storageSim, guardBackend, retries: 3, retryDelayMs: 0 });
    // Seed business meta paused:false in kv_meta via service storage
    await ctx1.service.storage.put("meta", { ...(await ctx1.service.storage.get("meta") || {}), paused: false });
    // Snapshot a known older state (generation with paused:false) to restore into
    storageSim.snapshots.clear();
    storageSim.generation = 0;
    storageSim.snapshotNow(); // gen 1, paused:false in kv_meta
    const oldBm = storageSim.bookmarkAtGeneration(1);

    const res = await ctx1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: oldBm, operationId: "op_persist_fail_1" }));
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "pitr_guard_persist_failed");
    assert.doesNotMatch(body.message, /was NOT triggered|NOT triggered/i, "error message must NOT falsely claim restore was not registered");
    assert.equal(ctx1.abortCalls.length, 0, "abort skipped when armed persist fails");
    assert.equal(storageSim.calls.onNextSessionRestoreBookmark.length, 1, "restore WAS registered once");
    assert.ok(await gbInner.read(), "guard record still present");

    // Operator now tries clear-guard in the SAME session -> MUST be refused
    const resClear = await ctx1.service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
    assert.equal(resClear.status, 409);
    assert.equal((await resClear.json()).code, "pitr_restore_pending_restart");
    assert.ok(await gbInner.read(), "guard record MUST NOT be deleted in same session after registration");

    // Starting a NEW unrelated restore in this session is also refused
    const resOther = await ctx1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: oldBm, operationId: "op_other_99999" }));
    assert.equal(resOther.status, 409);

    // Path 1 (operator follows CLI guidance): retry pitr-restore with SAME operationId in same session
    // after guard storage recovers -> reuses undoBookmark, persists armed, and aborts.
    failArmed = false;
    const resRetry = await ctx1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: oldBm, operationId: "op_persist_fail_1" }));
    // abortImpl throws __SIMULATED_DO_SESSION_ABORT__ -> non-2xx, not alreadyApplied
    assert.notEqual(resRetry.status, 200);
    const armedRec = await gbInner.read();
    assert.equal(armedRec.phase, "armed");
    assert.ok(armedRec.undoBookmark);
    assert.equal(storageSim.calls.onNextSessionRestoreBookmark.length, 1, "retry reused session undoBookmark without double-registering");
    assert.equal(ctx1.abortCalls.length, 1, "abort triggered once armed persisted");

    // Next session: platform applies old snapshot (kv_meta had paused:false!)
    assert.equal(storageSim.applyNextSessionRestore(), true);
    const metaAfterRestore = await ctx1.service.storage.get("meta");
    assert.equal(metaAfterRestore.paused, false, "old snapshot indeed restores paused:false");

    // New DO session (fresh PitCoordinator + service on the restored storage) runs startup():
    const ctx2 = createServiceWithPit({ storageSim, guardBackend });
    const startupResult = await ctx2.pit.startup();
    assert.equal(startupResult.guardActive, true);
    assert.equal(startupResult.record.phase, "restored_paused");
    assert.equal(startupResult.record.paused, true);
    const metaAfterStartup = await ctx2.service.storage.get("meta");
    assert.equal(metaAfterStartup.paused, true, "new session startup forces paused:true BEFORE serving traffic");
    assert.deepEqual(await ctx2.service.readWorkflowState("2026-10-18"), ctx2.pit.waitPlan("rngdle"));

    // In this NEW session (restore already applied, protection verified), clear-guard is safe and works:
    const resClear2 = await ctx2.service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
    assert.equal(resClear2.status, 200);
    assert.equal(await gbInner.read(), null);
    assert.equal((await ctx2.service.storage.get("meta")).paused, true, "clear-guard keeps business paused until explicit resume");

    // Path 2: session restarted by external crash BEFORE operator retried armed persist (guard still `preparing`).
    // New session startup still keeps meta.paused=true and phase `preparing` + uncertain:true, blocking all side effects.
    failArmed = true;
    const storageSimB = createSimulatedPitStorage();
    const ctxB1 = createServiceWithPit({ storageSim: storageSimB, guardBackend });
    await ctxB1.service.storage.put("meta", { ...(await ctxB1.service.storage.get("meta") || {}), paused: false });
    storageSimB.snapshots.clear();
    storageSimB.generation = 0;
    storageSimB.snapshotNow();
    const oldBmB = storageSimB.bookmarkAtGeneration(1);
    const resB = await ctxB1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: oldBmB, operationId: "op_persist_fail_2" }));
    assert.equal(resB.status, 503);
    assert.equal((await gbInner.read()).phase, "preparing");

    // Session restarts; platform applies old snapshot; guard record is still `preparing`
    assert.equal(storageSimB.applyNextSessionRestore(), true);
    const ctxB2 = createServiceWithPit({ storageSim: storageSimB, guardBackend });
    await ctxB2.pit.startup();
    const stB2 = await ctxB2.pit.statusPayload();
    assert.equal(stB2.phase, "preparing", "never falsely claims restored_paused without armed evidence");
    assert.equal(stB2.record.uncertain, true);
    assert.equal(stB2.paused, true);
    assert.equal((await ctxB2.service.storage.get("meta")).paused, true, "startup forces paused:true even for uncertain preparing guard");
    // Side effects are blocked (e.g. browser settings PATCH blocked, resume blocked)
    const resumeB = await ctxB2.service.fetch(adminReq("/__admin/resume", {}));
    assert.equal(resumeB.status, 409);
    // In this new session restore is already applied (no pending next-session restore) -> clear-guard is allowed and keeps paused:true
    const clearB2 = await ctxB2.service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
    assert.equal(clearB2.status, 200);
    assert.equal((await ctxB2.service.storage.get("meta")).paused, true);
  }

  // Case B: onNextSessionRestoreBookmark throws unknown error (outcome uncertain) -> clear-guard refused in same session
  {
    const storageSim = createSimulatedPitStorage();
    storageSim.override.onNextSessionRestoreBookmark = async () => { throw new Error("transient storage RPC failure"); };
    const gb = createMemoryGuardBackend();
    const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
    const res = await ctx.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_uncertain_01" }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "pitr_preparation_failed");
    assert.equal(ctx.pit._sessionRestoreRegistration, "uncertain");
    const resClear = await ctx.service.fetch(adminReq("/__admin/pitr/clear-guard", {}));
    assert.equal(resClear.status, 409);
    assert.equal((await resClear.json()).code, "pitr_restore_pending_restart");
    assert.ok(await gb.read(), "guard kept for uncertain registration");
  }
});

test("P1 #2 regression: preparing (before registration) NEVER converges to restored_paused after session restart, and never yields alreadyApplied", async () => {
  const storageSim = createSimulatedPitStorage();
  const gb = createMemoryGuardBackend();
  const targetBookmark = storageSim.bookmarkAtGeneration(0) ?? VALID_BM;
  // Simulate crash right after step 1 wrote `preparing` (before onNextSessionRestoreBookmark).
  await gb.write({
    operationId: "op_crash_pre_reg_1",
    mode: "restore",
    targetObjectId: "primary-object-id",
    requestedAt: "2026-10-18T04:59:00.000Z",
    targetBookmark,
    preRestoreBookmark: VALID_PRE_BM,
    undoBookmark: null,
    phase: "preparing",
    paused: true,
  });
  // Seed primary meta paused:false (as it would be if crash happened before pause or old state)
  const seedCtx = createServiceWithPit({ storageSim, guardBackend: gb });
  await seedCtx.service.storage.put("meta", { ...(await seedCtx.service.storage.get("meta") || {}), paused: false });
  await storageSim.put("alarm-keep", true);

  // Fresh DO session startup:
  const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
  const startup = await ctx.pit.startup();
  assert.equal(startup.guardActive, true);
  assert.equal(startup.record.phase, "preparing", "preparing must NEVER be promoted to restored_paused");
  assert.equal(startup.record.uncertain, true);
  assert.equal(startup.record.paused, true);
  assert.equal((await ctx.service.storage.get("meta")).paused, true, "startup still forces paused:true");
  assert.equal(storageSim.alarm, null, "startup clears DO alarm");

  const status = await ctx.pit.statusPayload();
  assert.equal(status.phase, "preparing");
  assert.equal(status.paused, true);
  assert.equal(status.guardUnavailable, false);
  assert.equal(status.phase === "restored_paused" && status.paused === true, false, "CLI success predicate must not match");

  // Same-operationId retry on a restarted session with `preparing`: must NOT return alreadyApplied,
  // and must NOT execute a restore on top of an already-applied state.
  // Scenario: targetBookmark already applied (restored_kv_meta has paused:false applied), retry continues -> aborts cleanly;
  // or if caller polls status without re-POST, status stays preparing (never confirms).
  // Test same-ID retry here from a still-running session that never restarted:
  const storageSim2 = createSimulatedPitStorage();
  const gb2 = createMemoryGuardBackend();
  // Simulate registration failing before persist armed without session restart:
  storageSim2.override.onNextSessionRestoreBookmark = async () => { throw new Error("simulated pre-registration error"); };
  const ctxLive = createServiceWithPit({ storageSim: storageSim2, guardBackend: gb2 });
  const r1 = await ctxLive.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_same_retry_01" }));
  assert.equal(r1.status, 503);
  const st1 = await ctxLive.pit.statusPayload();
  assert.equal(st1.phase, "preparing");
  assert.notEqual(st1.phase, "restored_paused");

  // Cross-session case where crash happened BEFORE onNextSessionRestoreBookmark and caller re-POSTs same operationId:
  // startup kept phase `preparing` + `uncertain: true`; re-POST with same operationId MUST actually perform registration
  // (calls onNextSessionRestoreBookmark > 0) and abort, NOT return alreadyApplied: true.
  const ctxNewSession = createServiceWithPit({ storageSim, guardBackend: gb });
  await ctxNewSession.pit.startup();
  const retryRes = await ctxNewSession.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: targetBookmark, operationId: "op_crash_pre_reg_1" }));
  // abortImpl throws __SIMULATED_DO_SESSION_ABORT__ which surfaces as non-2xx error, NOT alreadyApplied JSON
  assert.notEqual(retryRes.status, 200);
  assert.equal(storageSim.calls.onNextSessionRestoreBookmark.length, 1, "retry actually registers restore instead of claiming alreadyApplied");
  const afterRetryRec = await gb.read();
  assert.equal(afterRetryRec.phase, "armed");
  assert.ok(afterRetryRec.undoBookmark);
});

test("P2 #3 regression: createGuardDoBackend accepts a stub factory and re-acquires fresh stubs on every call/retry after disconnect", async () => {
  const backing = createMemoryGuardBackend();
  let calls = 0;
  const deadStub = {
    pitrGuardRead: async () => { throw new Error("Durable Object broken stub / connection closed"); },
    pitrGuardWrite: async () => { throw new Error("Durable Object broken stub / connection closed"); },
    pitrGuardClear: async () => { throw new Error("Durable Object broken stub / connection closed"); },
  };
  const healthyStub = {
    pitrGuardRead: () => backing.read(),
    pitrGuardWrite: (rec) => backing.write(rec),
    pitrGuardClear: () => backing.clear(),
  };
  // Factory returns dead stub on first acquisition (simulating cached broken stub -> getByName),
  // and healthy stubs afterwards (simulating namespace.getByName returning a live stub once guard recovers).
  let firstDeadReturned = false;
  const factory = () => {
    calls++;
    if (!firstDeadReturned) {
      firstDeadReturned = true;
      return deadStub;
    }
    return healthyStub;
  };
  const backend = createGuardDoBackend(factory, { timeoutMs: 1000 });
  await assert.rejects(() => backend.read(), /broken stub/);
  assert.equal(calls, 1);
  // Retry read must succeed because getStub() was called again:
  assert.equal(await backend.read(), null);
  assert.equal(calls, 2);

  // Now verify performPlan's armed-write retry loop recovers via fresh stub factory:
  const storageSim = createSimulatedPitStorage();
  let armedAttempts = 0;
  const retryFactory = () => ({
    pitrGuardRead: () => backing.read(),
    pitrGuardClear: () => backing.clear(),
    pitrGuardWrite: async (rec) => {
      if (rec.phase === "armed") {
        armedAttempts++;
        if (armedAttempts === 1) throw new Error("guard DO connection reset during write");
      }
      return backing.write(rec);
    },
  });
  const retryBackend = createGuardDoBackend(retryFactory, { timeoutMs: 1000 });
  const ctx = createServiceWithPit({ storageSim, guardBackend: retryBackend, retries: 3, retryDelayMs: 0 });
  await assert.rejects(
    () => ctx.pit.performPlan({ mode: "restore", bookmark: VALID_BM, operationId: "op_fresh_stub_01", nowMs: Date.now() }),
    /__SIMULATED_DO_SESSION_ABORT__/,
  );
  assert.equal(armedAttempts, 2, "second armed write attempt succeeded via a freshly acquired stub");
  assert.equal(ctx.abortCalls.length, 1, "abort called after armed persisted");
  const finalRec = await backing.read();
  assert.equal(finalRec.phase, "armed");
});

test("P2 #4 regression: startup convergence write failing once keeps pending retry state and converges on later status polling", async () => {
  for (const failureKind of ["write", "updateMeta"]) {
    const storageSim = createSimulatedPitStorage();
    const inner = createMemoryGuardBackend();
    await inner.write({
      operationId: `op_startup_retry_${failureKind}`,
      mode: "restore",
      targetObjectId: "primary-object-id",
      requestedAt: "2026-10-18T04:00:00.000Z",
      targetBookmark: VALID_BM,
      preRestoreBookmark: VALID_PRE_BM,
      undoBookmark: VALID_UNDO_BM,
      phase: "armed",
      paused: true,
    });

    let failNext = true;
    const guardBackend = {
      read: () => inner.read(),
      clear: () => inner.clear(),
      write: async (rec) => {
        if (failNext && failureKind === "write" && rec.phase === "restored_paused") {
          failNext = false;
          throw new Error("transient guard write failure on startup");
        }
        return inner.write(rec);
      },
    };
    const ctx = createServiceWithPit({ storageSim, guardBackend });
    if (failureKind === "updateMeta") {
      const origUpdate = ctx.service.storage.updateMeta.bind(ctx.service.storage);
      ctx.service.storage.updateMeta = async (fn) => {
        if (failNext) {
          failNext = false;
          throw new Error("transient primary SQL write failure on startup");
        }
        return origUpdate(fn);
      };
    }

    await ctx.pit.startup();
    assert.equal(ctx.pit._startupNeedsConvergence, true, `${failureKind}: startup convergence failure recorded`);

    // Even before write succeeds, business must be protected (guard active)
    const stBefore = await ctx.pit.statusPayload();
    assert.equal(stBefore.phase, "restored_paused", `${failureKind}: first statusPayload retries and succeeds once transient failure cleared`);
    assert.equal(stBefore.guardUnavailable, false);
    assert.equal(stBefore.paused, true);
    assert.equal(stBefore.operationId, `op_startup_retry_${failureKind}`);
    assert.equal(ctx.pit._startupNeedsConvergence, false);

    // Next statusPayload keeps reporting restored_paused consistently
    const stNext = await ctx.pit.statusPayload();
    assert.equal(stNext.phase, "restored_paused");
    assert.equal(stNext.guardUnavailable, false);
  }

  // Also verify persistent write failure: status stays guardUnavailable:true (or retries until success), and never flips guardUnavailable:false prematurely
  {
    const storageSim = createSimulatedPitStorage();
    const inner = createMemoryGuardBackend();
    await inner.write({
      operationId: "op_startup_sticky_fail",
      mode: "restore",
      targetObjectId: "primary-object-id",
      targetBookmark: VALID_BM,
      undoBookmark: VALID_UNDO_BM,
      phase: "armed",
      paused: true,
    });
    let allowWrite = false;
    const gb = {
      read: () => inner.read(),
      clear: () => inner.clear(),
      write: async (rec) => {
        if (!allowWrite) throw new Error("guard write still down");
        return inner.write(rec);
      },
    };
    const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
    await ctx.pit.startup();
    const s1 = await ctx.pit.statusPayload();
    assert.equal(s1.guardUnavailable, true, "must report guardUnavailable:true while convergence write is still failing");
    assert.equal(ctx.pit._startupNeedsConvergence, true);
    allowWrite = true;
    const s2 = await ctx.pit.statusPayload();
    assert.equal(s2.guardUnavailable, false);
    assert.equal(s2.phase, "restored_paused");
    assert.equal(s2.operationId, "op_startup_sticky_fail");
  }
});

test("PITR same-operationId conflict vs alreadyApplied and undo remain strict", async () => {
  const storageSim = createSimulatedPitStorage();
  const gb = createMemoryGuardBackend();
  const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
  await gb.write({
    operationId: "op_done_already_1",
    mode: "restore",
    targetBookmark: VALID_BM,
    preRestoreBookmark: VALID_PRE_BM,
    undoBookmark: VALID_UNDO_BM,
    phase: "restored_paused",
    paused: true,
  });
  await ctx.pit.startup();
  const resSame = await ctx.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_done_already_1" }));
  assert.equal(resSame.status, 200);
  assert.equal((await resSame.json()).alreadyApplied, true);
  assert.equal(storageSim.calls.onNextSessionRestoreBookmark.length, 0, "alreadyApplied does not call onNextSessionRestoreBookmark");

  // Different target conflict: same operationId, different mode
  const resConflict = await ctx.service.fetch(adminReq("/__admin/pitr/undo", { confirm: "RESTORE", operationId: "op_done_already_1" }));
  assert.equal(resConflict.status, 409);
});

test("Round 2 P2 #4a: failed convergence write NEVER reports unpersisted restored_paused (returns persisted armed + guardUnavailable:true)", async () => {
  const storageSim = createSimulatedPitStorage();
  const inner = createMemoryGuardBackend();
  await inner.write({
    operationId: "op_conv_persist_truth",
    mode: "restore",
    targetBookmark: VALID_BM,
    preRestoreBookmark: VALID_PRE_BM,
    undoBookmark: VALID_UNDO_BM,
    phase: "armed",
    paused: true,
  });
  let failWritesLeft = 2; // fail startup write AND first statusPayload write
  let successfulConvergenceWrites = 0;
  const gb = {
    read: () => inner.read(),
    clear: () => inner.clear(),
    write: async (rec) => {
      if (rec.phase === "restored_paused") {
        if (failWritesLeft > 0) {
          failWritesLeft--;
          throw new Error("simulated transient guard write failure");
        }
        successfulConvergenceWrites++;
      }
      return inner.write(rec);
    },
  };
  const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
  const startup = await ctx.pit.startup();
  assert.equal(startup.guardUnavailable, true);
  assert.equal(startup.record.phase, "armed", "startup must return persisted phase `armed`, not unpersisted `restored_paused`");
  assert.equal(successfulConvergenceWrites, 0);

  // First statusPayload: write fails 2nd time -> still reports persisted `armed` and guardUnavailable:true
  const st1 = await ctx.pit.statusPayload();
  assert.equal(st1.phase, "armed");
  assert.equal(st1.record.phase, "armed");
  assert.equal(st1.guardUnavailable, true);
  assert.equal(st1.paused, true);
  assert.equal(successfulConvergenceWrites, 0);
  assert.equal(st1.phase === "restored_paused" && st1.paused === true && st1.guardUnavailable !== true, false, "CLI predicate must NOT match before durable write");

  // Second statusPayload: write succeeds -> NOW returns restored_paused and guardUnavailable:false
  const st2 = await ctx.pit.statusPayload();
  assert.equal(st2.phase, "restored_paused");
  assert.equal(st2.guardUnavailable, false);
  assert.equal(st2.paused, true);
  assert.equal(successfulConvergenceWrites, 1);
  assert.equal((await inner.read()).phase, "restored_paused", "guard store actually persisted restored_paused");
});

test("Round 2 P2 #4b: rejected performPlan requests KEEP startup convergence retry for the observed operation", async () => {
  for (const rejection of ["new-op-conflict", "same-op-mode-conflict"]) {
    const storageSim = createSimulatedPitStorage();
    const inner = createMemoryGuardBackend();
    await inner.write({
      operationId: "op_observed_armed1",
      mode: "restore",
      targetBookmark: VALID_BM,
      preRestoreBookmark: VALID_PRE_BM,
      undoBookmark: VALID_UNDO_BM,
      phase: "armed",
      paused: true,
    });
    let failOnce = true;
    let convergenceAttempts = 0;
    const gb = {
      read: () => inner.read(),
      clear: () => inner.clear(),
      write: async (rec) => {
        if (rec.phase === "restored_paused") {
          convergenceAttempts++;
          if (failOnce) { failOnce = false; throw new Error("transient startup write failure"); }
        }
        return inner.write(rec);
      },
    };
    const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
    await ctx.pit.startup();
    assert.equal(ctx.pit._startupNeedsConvergence, true);
    assert.equal(convergenceAttempts, 1);

    // Now submit a request that will be REJECTED (409) BEFORE any write to guard/primary:
    const body = rejection === "new-op-conflict"
      ? { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_unrelated_new9" } // different opId while `armed` -> 409 pitr_operation_in_progress
      : { confirm: "RESTORE", operationId: "op_observed_armed1" }; // POST /pitr/undo with same opId (mode restore) -> 409 pitr_operation_conflict
    const path = rejection === "new-op-conflict" ? "/__admin/pitr/restore" : "/__admin/pitr/undo";
    const res = await ctx.service.fetch(adminReq(path, body));
    assert.equal(res.status, 409);
    assert.equal(ctx.pit._startupNeedsConvergence, true, `${rejection}: rejected request must NOT clear startup retry obligation`);
    assert.equal(convergenceAttempts, 1, `${rejection}: rejected request must not trigger an implicit convergence write`);

    // Subsequent status polling converges the original observed operation
    const st = await ctx.pit.statusPayload();
    assert.equal(st.phase, "restored_paused");
    assert.equal(st.operationId, "op_observed_armed1");
    assert.equal(st.guardUnavailable, false);
    assert.equal(convergenceAttempts, 2, `${rejection}: status polling retried the convergence write and succeeded`);
    assert.equal((await inner.read()).phase, "restored_paused");
  }

  // Also: a VALID replacement (undo over restored_paused... or new op after clear-guard) supersedes startup state only after persisting its own guard+pause
  {
    const storageSim = createSimulatedPitStorage();
    const inner = createMemoryGuardBackend();
    await inner.write({
      operationId: "op_superseded_prep",
      mode: "restore",
      targetBookmark: VALID_BM,
      preRestoreBookmark: VALID_PRE_BM,
      undoBookmark: VALID_UNDO_BM,
      phase: "preparing",
      paused: true,
    });
    let failOnce = true;
    const gb = {
      read: () => inner.read(),
      clear: () => inner.clear(),
      write: async (rec) => {
        if (failOnce && rec.uncertain === true) { failOnce = false; throw new Error("transient uncertain flag write failure"); }
        return inner.write(rec);
      },
    };
    const ctx = createServiceWithPit({ storageSim, guardBackend: gb });
    await ctx.pit.startup();
    assert.equal(ctx.pit._startupNeedsConvergence, true);
    // Same-op retry completes the operation and persists a fresh guard record + paused -> clears startup retry flag
    await assert.rejects(
      () => ctx.pit.performPlan({ mode: "restore", bookmark: VALID_BM, operationId: "op_superseded_prep", nowMs: Date.now() }),
      /__SIMULATED_DO_SESSION_ABORT__/,
    );
    assert.equal(ctx.pit._startupNeedsConvergence, false);
    assert.equal((await inner.read()).phase, "armed");
  }
});

test("Round 2 non-blocking P3: uncertain registration message directs operator to new session, and new-session same-ID retry succeeds", async () => {
  const storageSim = createSimulatedPitStorage();
  const gb = createMemoryGuardBackend();
  let throwOnce = true;
  storageSim.override.onNextSessionRestoreBookmark = async (bm) => {
    if (throwOnce) { throwOnce = false; throw new Error("transient storage RPC failure"); }
    storageSim.override = {}; // clear override before delegating so it doesn't recurse
    return storageSim.onNextSessionRestoreBookmark(bm);
  };
  const ctx1 = createServiceWithPit({ storageSim, guardBackend: gb });
  const res = await ctx1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_uncertain_msg1" }));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, "pitr_preparation_failed");
  assert.match(body.message, /new DO session|new session/i);

  // Same-session same-ID retry is refused (409) so operator isn't misled; new session startup + same-ID retry works:
  const resSameSession = await ctx1.service.fetch(adminReq("/__admin/pitr/restore", { confirm: "RESTORE", bookmark: VALID_BM, operationId: "op_uncertain_msg1" }));
  assert.equal(resSameSession.status, 409);

  const ctx2 = createServiceWithPit({ storageSim, guardBackend: gb });
  await ctx2.pit.startup();
  const st = await ctx2.pit.statusPayload();
  assert.equal(st.phase, "preparing");
  await assert.rejects(
    () => ctx2.pit.performPlan({ mode: "restore", bookmark: VALID_BM, operationId: "op_uncertain_msg1", nowMs: Date.now() }),
    /__SIMULATED_DO_SESSION_ABORT__/,
  );
  assert.equal(storageSim.calls.onNextSessionRestoreBookmark.length, 1, "registration completed in new session");
  assert.equal((await gb.read()).phase, "armed");
});
