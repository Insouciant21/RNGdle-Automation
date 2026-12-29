import crypto from "node:crypto";

export const PITR_GUARD_NAME = "pitr-guard";
export const PITR_CONFIRM_PHRASE = "RESTORE";
export const PITR_GUARD_DO_KEY = "pitr_guard_record";

// Active guard phases block all business side effects. Any non-null guard
// record blocks side effects (fail-closed), while these distinguish protocol
// progress for status reporting and idempotency.
export const GUARD_PROGRESS_PHASES = new Set(["preparing", "armed"]);

const BOOKMARK_ALPHABET = /^[A-Za-z0-9_-]+$/;

// Real Cloudflare bookmarks are long opaque tokens (never all-zero placeholders).
// Local workerd returns an all-zero 74-char string from getCurrentBookmark()
// because local SQLite storage has no PITR journal backend.
export function isUsableBookmark(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 16 || trimmed.length > 512) return false;
  if (!BOOKMARK_ALPHABET.test(trimmed)) return false;
  if (/^0+$/.test(trimmed.replaceAll("-", ""))) return false;
  return true;
}

export function isPitrUnsupportedError(error) {
  const message = String(error?.message ?? error ?? "");
  return /does not implement point-in-time recovery|point-in-time recovery.*(?:not supported|not available|unsupported)|PITR.*(?:not supported|not available)/i.test(message);
}

export class PitError extends Error {
  constructor(message, statusCode = 400, code = "pitr_error") {
    super(message);
    this.name = "PitError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createMemoryGuardBackend(initial = null) {
  let record = initial ? structuredClone(initial) : null;
  return {
    async read() { return record ? structuredClone(record) : null; },
    async write(rec) { record = structuredClone(rec); return structuredClone(record); },
    async clear() { record = null; },
  };
}

/**
 * Guard backend backed by a separate guard DO instance ("pitr-guard") which
 * stores the guard record in its OWN ctx.storage KV (separate SQLite database
 * from "primary", never rolled back by restoring "primary").
 */
export function createGuardDoBackend(guardStub, { timeoutMs = 8000 } = {}) {
  if (!guardStub || typeof guardStub.pitrGuardRead !== "function") {
    throw new Error("Guard Durable Object stub must implement pitrGuardRead/pitrGuardWrite/pitrGuardClear");
  }
  return {
    async read() {
      const rec = await withTimeout(Promise.resolve(guardStub.pitrGuardRead()), timeoutMs, "Guard DO read");
      return rec ?? null;
    },
    async write(record) {
      const rec = await withTimeout(Promise.resolve(guardStub.pitrGuardWrite(structuredClone(record))), timeoutMs, "Guard DO write");
      return rec ?? structuredClone(record);
    },
    async clear() {
      await withTimeout(Promise.resolve(guardStub.pitrGuardClear()), timeoutMs, "Guard DO clear");
    },
  };
}

export function generateOperationId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Validates request body for restore or undo. Pure & deterministic given `now`.
 * Note: an explicit all-zero bookmark is rejected up front so a local developer
 * never arms a restore pointing at workerd's placeholder zero bookmark.
 */
export function parseRestoreRequest(body, { now = () => new Date(), forcedMode = "restore" } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PitError("Request body must be a JSON object", 400, "invalid_request");
  }
  if (body.confirm !== PITR_CONFIRM_PHRASE) {
    throw new PitError(`Confirmation phrase must be exactly "${PITR_CONFIRM_PHRASE}"`, 400, "confirmation_required");
  }
  const operationId = body.operationId !== undefined ? body.operationId : generateOperationId();
  if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(operationId)) {
    throw new PitError("operationId must be 8-64 alphanumeric, underscore, or hyphen characters", 400, "invalid_operation_id");
  }
  const nowMs = now().getTime();

  if (forcedMode === "undo") {
    if (body.bookmark !== undefined || body.timestamp !== undefined) {
      throw new PitError("pitr undo does not accept bookmark or timestamp", 400, "invalid_request");
    }
    return { mode: "undo", operationId, nowMs };
  }

  const hasBookmark = body.bookmark !== undefined && body.bookmark !== null;
  const hasTimestamp = body.timestamp !== undefined && body.timestamp !== null;
  if (hasBookmark === hasTimestamp) {
    throw new PitError("Provide exactly one of bookmark or timestamp", 400, "invalid_target");
  }
  if (hasBookmark) {
    if (typeof body.bookmark !== "string" || !isUsableBookmark(body.bookmark)) {
      throw new PitError("bookmark is not a valid non-zero PITR bookmark string", 400, "invalid_bookmark");
    }
    return { mode: "restore", bookmark: body.bookmark.trim(), operationId, nowMs };
  }

  const ts = body.timestamp;
  let ms;
  if (ts instanceof Date) ms = ts.getTime();
  else if (typeof ts === "number") ms = ts;
  else if (typeof ts === "string") {
    const t = ts.trim();
    ms = /^\d+$/.test(t) ? Number(t) : Date.parse(t);
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > 8.64e15) {
    throw new PitError("timestamp must be a valid ISO-8601 string or positive epoch milliseconds", 400, "invalid_timestamp");
  }
  return { mode: "restore", timestampMs: ms, operationId, nowMs };
}

/**
 * Coordinates PITR guard state and safe restore/undo protocol for the primary DO.
 * Used by AutomationService; all external PITR HTTP routes go through here and
 * all side-effect entry points in AutomationService consult guardState().
 */
export class PitCoordinator {
  /**
   * @param {object} opts
   * @param {object} opts.rawStorage Raw DurableObjectStorage (must expose PITR methods on PITR-capable backends)
   * @param {object} opts.serviceStorage Cloud store adapter (AutomationService.storage)
   * @param {object|null} opts.guardBackend Guard DO backend or memory backend; null disables PITR in legacy unit tests
   * @param {string} [opts.objectId] Hex ID of this DO (targetObjectId recorded in guard)
   * @param {(reason: string, options: { retryAlarm: boolean }) => void} opts.abortFn Calls ctx.abort
   * @param {() => Date} [opts.now]
   * @param {number} [opts.guardWriteRetries] Retry count for persisting armed undoBookmark
   * @param {number} [opts.retryDelayMs] Delay between retries
   */
  constructor({
    rawStorage,
    serviceStorage,
    guardBackend,
    objectId = "unknown",
    abortFn,
    now = () => new Date(),
    guardWriteRetries = 3,
    retryDelayMs = 250,
  }) {
    this.rawStorage = rawStorage;
    this.serviceStorage = serviceStorage;
    this.guardBackend = guardBackend ?? null;
    this.objectId = String(objectId);
    this.abortFn = abortFn;
    this.now = now;
    this.guardWriteRetries = Math.max(1, guardWriteRetries);
    this.retryDelayMs = Math.max(0, retryDelayMs);

    // Cached startup snapshot for read-only surfaces; side-effect guards always
    // do a fresh guardBackend.read() to avoid stale-cache TOCTOU.
    this.guardUnavailable = false;
    this.cachedRecord = null;
    // Set ONLY when startup (new DO session) saw an active guard record but
    // could not yet persist paused/convergence state due to a transient guard
    // error. Never set during live performPlan in this session.
    this._startupNeedsConvergence = false;
  }

  enabled() {
    return Boolean(this.guardBackend);
  }

  async startup() {
    if (!this.guardBackend) return { guardActive: false, guardUnavailable: false, record: null };
    let record;
    try {
      record = await this.guardBackend.read();
    } catch (error) {
      this.guardUnavailable = true;
      this.cachedRecord = null;
      this._startupNeedsConvergence = true;
      await this.#forcePausedBestEffort();
      return { guardActive: false, guardUnavailable: true, record: null };
    }

    if (!record) {
      this.guardUnavailable = false;
      this.cachedRecord = null;
      // In case guard was cleared while this object was in memory, leave meta as
      // stored (it was forced paused while guard existed).
      return { guardActive: false, guardUnavailable: false, record: null };
    }

    return this.#convergePausedGuard(record);
  }

  // Forces business paused, clears DO alarm, and advances preparing/armed phases
  // to `restored_paused` once we know a new session is running under the guard.
  async #convergePausedGuard(record) {
    try {
      await this.serviceStorage.updateMeta((current) => ({ ...current, paused: true }));
      await this.rawStorage.deleteAlarm();
    } catch {
      this.guardUnavailable = true;
      this.cachedRecord = record;
      return { guardActive: true, guardUnavailable: true, record };
    }

    let nextRecord = { ...record, paused: true };
    if (record.phase === "preparing" || record.phase === "armed") {
      nextRecord = {
        ...nextRecord,
        phase: "restored_paused",
        restoredSessionAt: this.now().toISOString(),
      };
      try {
        await this.guardBackend.write(nextRecord);
      } catch {
        this.guardUnavailable = true;
        this.cachedRecord = nextRecord;
        return { guardActive: true, guardUnavailable: true, record: nextRecord };
      }
    }

    this.guardUnavailable = false;
    this.cachedRecord = nextRecord;
    this._startupNeedsConvergence = false;
    return { guardActive: true, guardUnavailable: false, record: nextRecord };
  }

  async #forcePausedBestEffort() {
    try { await this.serviceStorage.updateMeta((current) => ({ ...current, paused: true })); } catch { /* ignore */ }
    try { await this.rawStorage.deleteAlarm(); } catch { /* ignore */ }
  }

  /**
   * Live fail-closed guard evaluation for side-effecting entry points.
   * - No guardBackend configured (legacy pure-service unit tests): not blocked.
   * - guardBackend.read() throws or times out: BLOCKED with code pitr_guard_unavailable (503).
   * - Guard record non-null: BLOCKED with code pitr_guard_active (409).
   */
  async evaluateSideEffects() {
    if (!this.guardBackend) return { blocked: false, active: false, unavailable: false, record: null };
    let record = null;
    try {
      record = await this.guardBackend.read();
      this.guardUnavailable = false;
      this.cachedRecord = record;
    } catch {
      this.guardUnavailable = true;
      return { blocked: true, active: false, unavailable: true, record: null };
    }
    if (record) {
      // Ensure pause flag reflects active guard for status/UI reads.
      return { blocked: true, active: true, unavailable: false, record };
    }
    return { blocked: false, active: false, unavailable: false, record: null };
  }

  async assertSideEffectsAllowed() {
    const state = await this.evaluateSideEffects();
    if (state.blocked) {
      if (state.unavailable) {
        throw new PitError(
          "Automation is temporarily blocked because the PITR guard store is unreachable (fail-closed). Retry or inspect with `pnpm run cloudflare pitr-status`.",
          503,
          "pitr_guard_unavailable",
        );
      }
      throw new PitError(
        `Automation side effects are blocked by an active PITR guard (operation ${state.record.operationId}, phase ${state.record.phase}, automation paused). Run \`pnpm run cloudflare pitr-clear-guard\` after verifying the restored state, then \`resume\` explicitly.`,
        409,
        "pitr_guard_active",
      );
    }
  }

  /**
   * Non-throwing guard status used by readWorkflowState, tickReturnLikes,
   * schedule, workflowWatchdogSnapshot, and the Worker's daily-create cron.
   */
  async snapshot() {
    if (!this.guardBackend) return { enabled: false, active: false, unavailable: false, blocked: false, record: null };
    return this.evaluateSideEffects();
  }

  /**
   * readWorkflowState uses this: while guard is active/unavailable return a calm
   * "wait" so running DailyWorkflow instances stay alive (neither executing nor
   * finishing permanently) and re-check after timeoutMs.
   */
  waitPlan(stage = "rngdle") {
    return { action: "wait", stage, timeoutMs: 60_000, stepTimeout: 300_000, guardPaused: true };
  }

  async statusPayload() {
    let record = null;
    let guardUnavailable = false;
    if (this.guardBackend) {
      try {
        record = await this.guardBackend.read();
        this.guardUnavailable = false;
        this.cachedRecord = record;
        // ONLY advance phase to `restored_paused` from status if a PRIOR session's
        // startup could not converge due to guard storage unavailability. We
        // NEVER advance phase from `pitr-status` for a live in-progress restore
        // in this process (that would falsely signal completion before abort).
        if (this._startupNeedsConvergence && !this._operationInProgress) {
          if (record) {
            const conv = await this.#convergePausedGuard(record);
            record = conv.record;
            guardUnavailable = conv.guardUnavailable;
          } else {
            this._startupNeedsConvergence = false;
          }
        }
      } catch {
        guardUnavailable = true;
        this.guardUnavailable = true;
      }
    }
    const meta = await this.serviceStorage.get("meta");
    const paused = this.guardBackend && (record || guardUnavailable) ? true : Boolean(meta?.paused);
    return {
      enabled: this.enabled(),
      guardActive: Boolean(record),
      guardUnavailable,
      paused,
      operationId: record?.operationId ?? null,
      phase: record?.phase ?? null,
      record,
    };
  }

  async bookmarkPayload() {
    const getCurrent = this.rawStorage?.getCurrentBookmark;
    if (typeof getCurrent !== "function") {
      throw new PitError("PITR is not supported by this storage back-end", 501, "pitr_unsupported");
    }
    let bookmark;
    try {
      bookmark = await getCurrent.call(this.rawStorage);
    } catch (error) {
      if (isPitrUnsupportedError(error)) {
        throw new PitError("PITR is not supported by this storage back-end", 501, "pitr_unsupported");
      }
      throw new PitError("Unable to read current PITR bookmark from storage", 503, "pitr_bookmark_failed");
    }
    if (!isUsableBookmark(bookmark)) {
      throw new PitError("PITR bookmark backend returned an unusable/placeholder bookmark (local storage does not support PITR)", 501, "pitr_unsupported");
    }
    return { bookmark, objectId: this.objectId, fetchedAt: this.now().toISOString() };
  }

  /**
   * Main restore / undo entry point. Called inside AutomationService.exclusive()
   * so it never races concurrent side effects on the primary DO.
   *
   * Returns a status payload ONLY if abortFn unexpectedly returned without
   * restarting the session -> throws 503 pitr_abort_not_effective instead so a
   * caller NEVER mistakes an un-restarted process for a completed restore.
   */
  async performPlan(plan) {
    this._operationInProgress = true;
    try {
      return await this.#performPlanInner(plan);
    } finally {
      this._operationInProgress = false;
    }
  }

  async #performPlanInner(plan) {
    if (!this.guardBackend) {
      throw new PitError("PITR guard backend is not configured", 503, "pitr_guard_unavailable");
    }

    const existing = await this.#readGuardOrThrow();
    if (existing && existing.operationId === plan.operationId) {
      if ((existing.mode ?? "restore") !== plan.mode) {
        throw new PitError(`operationId ${plan.operationId} was already used for a ${existing.mode ?? "restore"} operation`, 409, "pitr_operation_conflict");
      }
      if (existing.phase === "restored_paused") {
        // Strictly idempotent: same operationId already completed in a prior
        // session -> report restored_paused state WITHOUT re-arming or aborting.
        return { ok: true, alreadyApplied: true, paused: true, operationId: plan.operationId, phase: "restored_paused", guard: existing };
      }
    } else if (existing) {
      // Any existing guard record with a DIFFERENT operationId:
      // - another in-flight operation (`preparing`/`armed`) or completed guard
      //   (`restored_paused`) blocks starting a brand-new `restore` -> 409.
      // - `undo` is explicitly permitted on top of a `restored_paused` guard
      //   (that's its purpose: roll back the most recent restore).
      if (GUARD_PROGRESS_PHASES.has(existing.phase)) {
        throw new PitError(`Another PITR operation (${existing.operationId}, phase ${existing.phase}) is currently in progress`, 409, "pitr_operation_in_progress");
      }
      if (plan.mode === "restore") {
        throw new PitError(`A PITR guard is already active (operation ${existing.operationId}, phase ${existing.phase}). Run pitr-clear-guard first or use pitr-undo to revert the previous restore.`, 409, "pitr_guard_active");
      }
    }

    const isRetryInFlight = Boolean(existing && existing.operationId === plan.operationId && GUARD_PROGRESS_PHASES.has(existing.phase));
    // On an in-flight retry of the SAME operationId, reuse the exact targetBookmark
    // and preRestoreBookmark persisted in guard so a partial state is never used
    // as the undo target.
    const targetBookmark = isRetryInFlight
      ? existing.targetBookmark
      : await this.#resolveTargetBookmark(plan, existing);

    // Best-effort preRestoreBookmark of the current state so operators can
    // always undo back to "where we were just before this restore".
    let preRestoreBookmark = null;
    try {
      const bm = await this.rawStorage.getCurrentBookmark?.();
      if (isUsableBookmark(bm)) preRestoreBookmark = bm;
    } catch (error) {
      if (isPitrUnsupportedError(error)) {
        throw new PitError("PITR is not supported by this storage back-end", 501, "pitr_unsupported");
      }
    }

    const requestedAtIso = new Date(plan.nowMs).toISOString();
    let record = {
      operationId: plan.operationId,
      mode: plan.mode,
      targetObjectId: this.objectId,
      requestedAt: existing && existing.operationId === plan.operationId && existing.requestedAt
        ? existing.requestedAt
        : requestedAtIso,
      targetBookmark,
      preRestoreBookmark: isRetryInFlight ? (existing.preRestoreBookmark ?? null) : (preRestoreBookmark ?? existing?.preRestoreBookmark ?? null),
      undoBookmark: existing && existing.operationId === plan.operationId ? (existing.undoBookmark ?? null) : null,
      phase: "preparing",
      paused: true,
    };

    // 1. Write guard FIRST in the independent guard DO. If this fails we have
    //    not touched primary or abort -> safe to abort with error.
    try {
      await this.guardBackend.write(record);
    } catch {
      throw new PitError("Unable to write PITR guard record to the guard store; restore was not started", 503, "pitr_guard_write_failed");
    }
    this.guardUnavailable = false;
    this.cachedRecord = record;

    // 2. Force business paused and clear alarms on primary.
    try {
      await this.serviceStorage.updateMeta((current) => ({ ...current, paused: true }));
      await this.rawStorage.deleteAlarm();
    } catch {
      throw new PitError("PITR guard is armed (automation held paused) but clearing primary state failed; refusing to restore", 503, "pitr_pause_failed");
    }

    // 3. Schedule session restore via onNextSessionRestoreBookmark and obtain
    //    the undoBookmark (bookmark to return to THIS pre-restore state).
    let undoBookmark = record.undoBookmark ?? null;
    try {
      const returned = await this.rawStorage.onNextSessionRestoreBookmark(targetBookmark);
      if (isUsableBookmark(returned)) undoBookmark = returned;
    } catch (error) {
      if (isPitrUnsupportedError(error)) {
        // Local / unsupported back-end: clear guard so operator is NOT locked out,
        // keep automation paused (safe), and report 501.
        try { await this.guardBackend.clear(); } catch { /* keep fail-closed */ }
        this.guardUnavailable = false;
        this.cachedRecord = null;
        throw new PitError("PITR is not supported by this storage back-end; guard was cleared and automation remains paused", 501, "pitr_unsupported");
      }
      // Unknown failure during preparation: KEEP guard active (fail-closed).
      throw new PitError("Failed to prepare PITR session restore; guard remains active and automation paused. Inspect with pitr-status or run pitr-clear-guard to clear.", 503, "pitr_preparation_failed");
    }

    // 4. Persist { undoBookmark, phase: "armed" } to guard DO with bounded retry.
    record = { ...record, undoBookmark, phase: "armed", armedAt: this.now().toISOString() };
    let persisted = false;
    for (let attempt = 0; attempt < this.guardWriteRetries; attempt++) {
      try {
        await this.guardBackend.write(record);
        persisted = true;
        break;
      } catch {
        if (attempt + 1 < this.guardWriteRetries && this.retryDelayMs > 0) {
          await sleep(this.retryDelayMs);
        }
      }
    }
    if (!persisted) {
      // Do NOT abort without persisted undoBookmark! Guard DO still holds the
      // `preparing` record from step 1 so side effects remain blocked.
      throw new PitError("Unable to persist undoBookmark to guard store; session restore was NOT triggered (abort skipped). Guard remains active.", 503, "pitr_guard_persist_failed");
    }
    this.cachedRecord = record;

    // 5. Abort the current Durable Object session to trigger restore on next session.
    //    Never returns normally in production workerd.
    this.abortFn("PITR restore requested", { retryAlarm: false });

    // Reached only if runtime/mock abortFn returned without restarting:
    // do NOT report success — CLI polling decides once restored_paused appears.
    throw new PitError("Session abort did not terminate the current execution context; check pitr-status to verify operation phase", 503, "pitr_abort_not_effective");
  }

  async #readGuardOrThrow() {
    try {
      return await this.guardBackend.read();
    } catch {
      throw new PitError("Unable to read PITR guard store (fail-closed); restore was not started", 503, "pitr_guard_unavailable");
    }
  }

  async #resolveTargetBookmark(plan, existing) {
    if (plan.mode === "undo") {
      const candidate = existing?.undoBookmark || existing?.preRestoreBookmark;
      if (!isUsableBookmark(candidate)) {
        throw new PitError("No usable undoBookmark or preRestoreBookmark is recorded in the guard store", 409, "pitr_undo_unavailable");
      }
      return candidate;
    }

    if (plan.bookmark) return plan.bookmark;

    const getForTime = this.rawStorage?.getBookmarkForTime;
    if (typeof getForTime !== "function") {
      throw new PitError("PITR timestamp lookup is not supported by this storage back-end", 501, "pitr_unsupported");
    }
    let bookmark;
    try {
      bookmark = await getForTime.call(this.rawStorage, new Date(plan.timestampMs));
    } catch (error) {
      if (isPitrUnsupportedError(error)) {
        throw new PitError("PITR timestamp lookup is not supported by this storage back-end", 501, "pitr_unsupported");
      }
      throw new PitError("Failed to resolve PITR bookmark for the requested timestamp", 400, "pitr_timestamp_unavailable");
    }
    if (!isUsableBookmark(bookmark)) {
      throw new PitError("PITR storage returned an unusable bookmark for the requested timestamp (check timestamp is within 30-day retention)", 400, "pitr_timestamp_unavailable");
    }
    return bookmark;
  }

  async clearGuard() {
    if (!this.guardBackend) {
      throw new PitError("PITR guard backend is not configured", 503, "pitr_guard_unavailable");
    }
    // Ensure business stays paused and never auto-resumes when clearing guard.
    try {
      await this.serviceStorage.updateMeta((current) => ({ ...current, paused: true }));
      await this.rawStorage.deleteAlarm();
    } catch {
      throw new PitError("Unable to hold automation paused before clearing PITR guard; guard was NOT cleared", 503, "pitr_clear_failed");
    }
    try {
      await this.guardBackend.clear();
    } catch {
      this.guardUnavailable = true;
      throw new PitError("Failed to clear PITR guard record; guard remains fail-closed active", 503, "pitr_clear_failed");
    }
    const after = await this.#readGuardOrThrow();
    if (after !== null) {
      this.guardUnavailable = true;
      throw new PitError("PITR guard record is still present after clear; automation remains protected", 503, "pitr_clear_failed");
    }
    this.guardUnavailable = false;
    this.cachedRecord = null;
    return { cleared: true, guard: null, paused: true };
  }
}
