import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { VoiceLocale } from "@overseer/protocol";
import { note } from "./diagnostic-note.ts";

/** Global owner-auth throttle scope preventing bypass by alternating spoofed owner numbers. */
export const GLOBAL_OWNER_AUTH_SCOPE = "owner_phone:global" as const;

/** Default rolling window (15 minutes) for cross-call failed owner-auth attempts. */
export const DEFAULT_AUTH_THROTTLE_WINDOW_MS = 15 * 60_000;

/** Default rolling max failed attempts across calls before cooldown activates. */
export const DEFAULT_AUTH_THROTTLE_MAX_FAILED_ATTEMPTS = 5;

/** Default escalating cooldown schedule: 5 min -> 30 min -> 2 hours. */
export const DEFAULT_AUTH_COOLDOWN_SCHEDULE_MS = [
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
] as const;

/** Default failed-attempt threshold in the rolling window before firing a discreet security alert. */
export const DEFAULT_AUTH_ALERT_THRESHOLD_ATTEMPTS = 3;

/** Default minimum interval between discreet alerts per scope (5 minutes). */
export const DEFAULT_AUTH_ALERT_COOLDOWN_MS = 5 * 60_000;

/** Default TTL for a call-bound single-use enrolled-device unlock challenge (45 seconds). */
export const DEFAULT_ENROLLED_DEVICE_CHALLENGE_TTL_MS = 45_000;

/** Hard upper bound on enrolled-device unlock challenge TTL (60 seconds). */
export const MAX_ENROLLED_DEVICE_CHALLENGE_TTL_MS = 60_000;

const E164_PATTERN = /^\+[1-9]\d{6,14}$/u;
const MAX_TRACKED_CHALLENGES = 256;
const MAX_REVOKED_CALL_IDS = 512;

function normalizeE164(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const compact = raw.trim().replace(/[\s().-]+/gu, "");
  if (!E164_PATTERN.test(compact)) return undefined;
  return compact;
}

/** Builds a normalized per-caller throttle scope key (`owner_phone:<e164>`). */
export function ownerPhoneThrottleScope(callerId: string | null | undefined): string | undefined {
  const normalized = normalizeE164(callerId);
  return normalized ? `owner_phone:${normalized}` : undefined;
}

/** Masks an E.164 phone number down to its last 4 digits for discreet alerts and logs. */
export function maskCallerIdForAlert(callerId: string | null | undefined): string | undefined {
  const normalized = normalizeE164(callerId);
  if (!normalized) return undefined;
  return `***${normalized.slice(-4)}`;
}

function maskScopeKeyForAlert(scopeKey: string): string {
  if (scopeKey === GLOBAL_OWNER_AUTH_SCOPE) return GLOBAL_OWNER_AUTH_SCOPE;
  if (scopeKey.startsWith("owner_phone:")) {
    const masked = maskCallerIdForAlert(scopeKey.slice("owner_phone:".length));
    return masked ? `owner_phone:${masked}` : "owner_phone:masked";
  }
  return scopeKey;
}

function constantTimeHashEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

export type PhoneAuthThrottleRecord = Readonly<{
  scopeKey: string;
  windowStartedAt: number;
  failedAttempts: readonly number[];
  cooldownUntil: number | null;
  totalLockouts: number;
  lastAlertAt: number | null;
  updatedAt: number;
}>;

/**
 * Storage contract for cross-call owner authentication throttling.
 * Implemented by both `InMemoryPhoneAuthThrottleStore` and `SqlitePhoneAuthThrottleStore`.
 */
export interface PhoneAuthThrottleStore {
  get(scopeKey: string): PhoneAuthThrottleRecord | undefined;
  upsert(record: PhoneAuthThrottleRecord): void;
  delete(scopeKey: string): void;
  listScopes?(): readonly string[];
  withAlertTransaction?(deliver: () => boolean): boolean;
}

export class InMemoryPhoneAuthThrottleStore implements PhoneAuthThrottleStore {
  readonly #records = new Map<string, PhoneAuthThrottleRecord>();

  get(scopeKey: string): PhoneAuthThrottleRecord | undefined {
    const entry = this.#records.get(scopeKey);
    if (!entry) return undefined;
    return {
      ...entry,
      failedAttempts: [...entry.failedAttempts],
    };
  }

  upsert(record: PhoneAuthThrottleRecord): void {
    this.#records.set(record.scopeKey, {
      ...record,
      failedAttempts: [...record.failedAttempts],
    });
  }

  delete(scopeKey: string): void {
    this.#records.delete(scopeKey);
  }

  listScopes(): readonly string[] {
    return [...this.#records.keys()];
  }
}

/**
 * Shared SQLite DDL for cross-call owner-auth throttle persistence (schema v68).
 * Uses `INTEGER` epoch-ms columns matching `SqlitePhoneAuthThrottleStore`.
 */
export const PHONE_AUTH_THROTTLE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS phone_auth_throttle (
  scope_key TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL CHECK (window_started_at >= 0),
  failed_attempts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(failed_attempts_json)),
  cooldown_until INTEGER CHECK (cooldown_until IS NULL OR cooldown_until >= 0),
  total_lockouts INTEGER NOT NULL DEFAULT 0 CHECK (total_lockouts >= 0),
  last_alert_at INTEGER CHECK (last_alert_at IS NULL OR last_alert_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;`;

/** Alias kept for compatibility with existing callers/tests. */
export const SQLITE_PHONE_AUTH_THROTTLE_SCHEMA = PHONE_AUTH_THROTTLE_TABLE_SQL;

/** Idempotently creates the `phone_auth_throttle` table on a SQLite database. */
export function migratePhoneAuthThrottle(db: Database): void {
  db.exec(PHONE_AUTH_THROTTLE_TABLE_SQL);
}

type SqliteThrottleRow = {
  scope_key: string;
  window_started_at: number;
  failed_attempts_json: string;
  cooldown_until: number | null;
  total_lockouts: number;
  last_alert_at: number | null;
  updated_at: number;
};

function parseFailedAttemptsJson(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
  } catch {
    return [];
  }
}

/**
 * SQLite-backed `PhoneAuthThrottleStore` adapter ready to attach to Overseer's ledger database.
 */
export class SqlitePhoneAuthThrottleStore implements PhoneAuthThrottleStore {
  readonly #db: Database;

  constructor(db: Database, options?: { ensureSchema?: boolean }) {
    this.#db = db;
    if (options?.ensureSchema !== false) {
      this.ensureSchema();
    }
  }

  withAlertTransaction(deliver: () => boolean): boolean {
    return this.#db.transaction(deliver).immediate();
  }

  ensureSchema(): void {
    migratePhoneAuthThrottle(this.#db);
  }

  get(scopeKey: string): PhoneAuthThrottleRecord | undefined {
    const row = this.#db
      .query<SqliteThrottleRow, [string]>(
        `SELECT scope_key, window_started_at, failed_attempts_json, cooldown_until, total_lockouts, last_alert_at, updated_at
         FROM phone_auth_throttle
         WHERE scope_key = ?1`,
      )
      .get(scopeKey);
    if (!row) return undefined;
    return {
      scopeKey: row.scope_key,
      windowStartedAt: row.window_started_at,
      failedAttempts: parseFailedAttemptsJson(row.failed_attempts_json),
      cooldownUntil: row.cooldown_until,
      totalLockouts: Math.max(0, Math.floor(row.total_lockouts)),
      lastAlertAt: row.last_alert_at,
      updatedAt: row.updated_at,
    };
  }

  upsert(record: PhoneAuthThrottleRecord): void {
    this.#db
      .query(
        `INSERT INTO phone_auth_throttle (
           scope_key,
           window_started_at,
           failed_attempts_json,
           cooldown_until,
           total_lockouts,
           last_alert_at,
           updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(scope_key) DO UPDATE SET
           window_started_at = excluded.window_started_at,
           failed_attempts_json = excluded.failed_attempts_json,
           cooldown_until = excluded.cooldown_until,
           total_lockouts = excluded.total_lockouts,
           last_alert_at = excluded.last_alert_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.scopeKey,
        Math.floor(record.windowStartedAt),
        JSON.stringify([...record.failedAttempts]),
        record.cooldownUntil === null ? null : Math.floor(record.cooldownUntil),
        Math.max(0, Math.floor(record.totalLockouts)),
        record.lastAlertAt === null ? null : Math.floor(record.lastAlertAt),
        Math.floor(record.updatedAt),
      );
  }

  delete(scopeKey: string): void {
    this.#db.query("DELETE FROM phone_auth_throttle WHERE scope_key = ?1").run(scopeKey);
  }

  listScopes(): readonly string[] {
    const rows = this.#db
      .query<{ scope_key: string }, []>(
        "SELECT scope_key FROM phone_auth_throttle ORDER BY scope_key ASC",
      )
      .all();
    return rows.map((row) => row.scope_key);
  }
}

export type PhoneAuthSecurityAlertKind =
  | "repeated_failed_attempts"
  | "cooldown_activated"
  | "cooldown_blocked_call";

/**
 * Discreet private owner security alert emitted when repeated failed owner-auth attempts or
 * cooldowns trigger.
 *
 * SECURITY INVARIANT: Never contains spoken caller text, partial guesses, or raw passphrases.
 */
export type PhoneAuthSecurityAlert = Readonly<{
  kind: PhoneAuthSecurityAlertKind;
  scopeKey: string;
  callId: string;
  maskedCallerId?: string;
  failedAttemptsInWindow: number;
  rollingWindowMs: number;
  cooldownUntil: string | null;
  cooldownMs: number;
  totalLockouts: number;
  occurredAt: string;
}>;

export type PhoneAuthThrottleConfig = {
  store?: PhoneAuthThrottleStore;
  /** Rolling window in ms for counting failed attempts across calls (default 15 min). */
  rollingWindowMs?: number;
  /** Max failed attempts per normalized caller scope in the rolling window (default 5). */
  maxFailedAttempts?: number;
  /** Max failed attempts across ALL owner-auth scopes in the rolling window (default matches `maxFailedAttempts`). */
  globalMaxFailedAttempts?: number;
  /** Escalating cooldown durations in ms (default `[5m, 30m, 2h]`). */
  cooldownScheduleMs?: readonly number[];
  /** Failed attempts in rolling window before emitting a discreet warning alert (default 3). */
  alertThresholdAttempts?: number;
  /** Minimum ms between discreet alerts per scope (default 5 min). */
  alertCooldownMs?: number;
  /** Injectable wall-clock ms provider for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
  /** Synchronously persist to the private inbox; only true acknowledges delivery. */
  onSecurityAlert?: (alert: PhoneAuthSecurityAlert) => boolean;
};

export type PhoneAuthThrottleStatus = Readonly<{
  inCooldown: boolean;
  cooldownUntil: number | null;
  remainingCooldownMs: number;
  activeScopeKey?: string;
  failedAttemptsInWindow: number;
  remainingBudget: number;
  totalLockouts: number;
}>;

export type PhoneAuthThrottleDecision = Readonly<{
  cooldownTriggered: boolean;
  inCooldown: boolean;
  cooldownUntil: number | null;
  remainingCooldownMs: number;
  failedAttemptsInWindow: number;
  remainingBudget: number;
  totalLockouts: number;
  alertEmitted: boolean;
}>;

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function toIsoTimestamp(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

function formatDurationLabel(ms: number, units = ["h", "m", "s"]): string {
  const [hour, minute, second] = units;
  if (ms >= 60 * 60_000 && ms % (60 * 60_000) === 0) return `${ms / (60 * 60_000)}${hour}`;
  if (ms >= 60_000) return `${Math.ceil(ms / 60_000)}${minute}`;
  return `${Math.max(1, Math.ceil(ms / 1_000))}${second}`;
}

/** The alert as the owner reads it. */
export const SECURITY_ALERT: Record<
  VoiceLocale,
  { title: string; lockScreen: string; summary: (alert: PhoneAuthSecurityAlert) => string }
> = {
  en: {
    title: "Phone verification warning",
    lockScreen: "Open Overseer to review a security alert.",
    summary({ kind, maskedCallerId: caller = "enrolled number", ...alert }) {
      const cooldown = formatDurationLabel(alert.cooldownMs);
      const failed = alert.failedAttemptsInWindow;
      if (kind === "cooldown_activated")
        return `Owner phone auth cooldown (${cooldown}) activated after ${failed} failed attempts for ${caller}.`;
      if (kind === "cooldown_blocked_call")
        return `Incoming call claiming ${caller} was routed to public mode while owner phone auth cooldown is active (${cooldown} remaining).`;
      return `${failed} failed owner phone auth attempts detected within ${formatDurationLabel(alert.rollingWindowMs)} for ${caller}.`;
    },
  },
  "es-ES": {
    title: "Aviso sobre la verificación por teléfono",
    lockScreen: "Abre Overseer para ver un aviso de seguridad.",
    summary({ kind, maskedCallerId, ...alert }) {
      const units = [" h", " min", " s"];
      const caller = maskedCallerId ? `el número ${maskedCallerId}` : "uno de tus números";
      const fromCaller = maskedCallerId ? `del número ${maskedCallerId}` : "de uno de tus números";
      const cooldown = formatDurationLabel(alert.cooldownMs, units);
      const failed = `${alert.failedAttemptsInWindow} ${alert.failedAttemptsInWindow === 1 ? "intento fallido" : "intentos fallidos"}`;
      if (kind === "cooldown_activated")
        return `La verificación por teléfono queda bloqueada durante ${cooldown} tras ${failed} con ${caller}.`;
      if (kind === "cooldown_blocked_call")
        return `Ha entrado una llamada que decía venir ${fromCaller}. Se ha atendido como la de cualquier desconocido porque la verificación por teléfono está bloqueada (tiempo restante: ${cooldown}).`;
      return `${failed} de verificación por teléfono en ${formatDurationLabel(alert.rollingWindowMs, units)} con ${caller}.`;
    },
  },
  "it-IT": {
    title: "Avviso sulla verifica telefonica",
    lockScreen: "Apri Overseer per vedere un avviso di sicurezza.",
    summary({ kind, maskedCallerId, ...alert }) {
      const units = [" h", " min", " s"];
      const caller = maskedCallerId ? `il numero ${maskedCallerId}` : "uno dei tuoi numeri";
      const fromCaller = maskedCallerId ? `dal numero ${maskedCallerId}` : "da uno dei tuoi numeri";
      const cooldown = formatDurationLabel(alert.cooldownMs, units);
      const failed = `${alert.failedAttemptsInWindow} ${alert.failedAttemptsInWindow === 1 ? "tentativo fallito" : "tentativi falliti"}`;
      if (kind === "cooldown_activated")
        return `Verifica telefonica bloccata per ${cooldown} dopo ${failed} con ${caller}.`;
      if (kind === "cooldown_blocked_call")
        return `Una chiamata risultava provenire ${fromCaller}. È stata gestita come una chiamata da un numero sconosciuto perché la verifica telefonica è bloccata (tempo rimasto: ${cooldown}).`;
      return `${failed} di verifica telefonica in ${formatDurationLabel(alert.rollingWindowMs, units)} con ${caller}.`;
    },
  },
};

/**
 * Cross-call rolling owner authentication throttle with per-caller and global budgets,
 * escalating cooldowns, persistent storage support, and rate-limited discreet security alerts.
 *
 * SECURITY INVARIANT: Methods intentionally never accept spoken utterances or passphrases,
 * guaranteeing zero secret material can enter SQLite throttle rows or security alerts.
 */
export class PhoneAuthThrottle {
  readonly #store: PhoneAuthThrottleStore;
  readonly #rollingWindowMs: number;
  readonly #maxFailedAttempts: number;
  readonly #globalMaxFailedAttempts: number;
  readonly #cooldownScheduleMs: readonly number[];
  readonly #alertThresholdAttempts: number;
  readonly #alertCooldownMs: number;
  readonly #now: () => number;
  readonly #onSecurityAlert: PhoneAuthThrottleConfig["onSecurityAlert"];
  #attemptSerial: Promise<unknown> = Promise.resolve();

  constructor(config: PhoneAuthThrottleConfig = {}) {
    this.#store = config.store ?? new InMemoryPhoneAuthThrottleStore();
    this.#rollingWindowMs = validatePositiveInt(
      config.rollingWindowMs ?? DEFAULT_AUTH_THROTTLE_WINDOW_MS,
      "rollingWindowMs",
    );
    this.#maxFailedAttempts = validatePositiveInt(
      config.maxFailedAttempts ?? DEFAULT_AUTH_THROTTLE_MAX_FAILED_ATTEMPTS,
      "maxFailedAttempts",
    );
    this.#globalMaxFailedAttempts = validatePositiveInt(
      config.globalMaxFailedAttempts ?? this.#maxFailedAttempts,
      "globalMaxFailedAttempts",
    );
    const schedule = config.cooldownScheduleMs ?? DEFAULT_AUTH_COOLDOWN_SCHEDULE_MS;
    if (schedule.length === 0) {
      throw new Error("cooldownScheduleMs must contain at least one positive integer");
    }
    for (const duration of schedule) {
      validatePositiveInt(duration, "cooldownScheduleMs entry");
    }
    this.#cooldownScheduleMs = [...schedule];
    this.#alertThresholdAttempts = validatePositiveInt(
      config.alertThresholdAttempts ??
        Math.min(DEFAULT_AUTH_ALERT_THRESHOLD_ATTEMPTS, this.#maxFailedAttempts),
      "alertThresholdAttempts",
    );
    const alertCooldownMs = config.alertCooldownMs ?? DEFAULT_AUTH_ALERT_COOLDOWN_MS;
    if (!Number.isInteger(alertCooldownMs) || alertCooldownMs < 0) {
      throw new Error("alertCooldownMs must be a non-negative integer");
    }
    this.#alertCooldownMs = alertCooldownMs;
    this.#now = config.now ?? Date.now;
    this.#onSecurityAlert = config.onSecurityAlert;
  }

  /**
   * Inspects the active rolling budget and cooldown state across both the caller's E.164 scope
   * and the global owner-auth scope. Optionally emits a rate-limited discreet alert when an
   * incoming call is deflected by an active cooldown.
   */
  checkStatus(
    callerId: string | null | undefined,
    options?: { callId?: string; emitAlert?: boolean },
  ): PhoneAuthThrottleStatus {
    const nowMs = this.#now();
    const callerScope = ownerPhoneThrottleScope(callerId);
    const scopes = callerScope ? [callerScope, GLOBAL_OWNER_AUTH_SCOPE] : [GLOBAL_OWNER_AUTH_SCOPE];

    let maxCooldownUntil: number | null = null;
    let activeScopeKey: string | undefined;
    let maxFailedInWindow = 0;
    let minRemainingBudget = Number.POSITIVE_INFINITY;
    let maxLockouts = 0;

    for (const scopeKey of scopes) {
      const limit = this.#limitForScope(scopeKey);
      const record = this.#loadPruned(scopeKey, nowMs);
      const failedCount = record.failedAttempts.length;
      if (failedCount > maxFailedInWindow) maxFailedInWindow = failedCount;
      if (record.totalLockouts > maxLockouts) maxLockouts = record.totalLockouts;

      const isActiveCooldown = record.cooldownUntil !== null && nowMs < record.cooldownUntil;
      if (isActiveCooldown && record.cooldownUntil !== null) {
        if (maxCooldownUntil === null || record.cooldownUntil > maxCooldownUntil) {
          maxCooldownUntil = record.cooldownUntil;
          activeScopeKey = scopeKey;
        }
        minRemainingBudget = 0;
      } else {
        const remaining = Math.max(0, limit - failedCount);
        if (remaining < minRemainingBudget) minRemainingBudget = remaining;
      }
    }

    const inCooldown = maxCooldownUntil !== null && nowMs < maxCooldownUntil;
    const remainingCooldownMs =
      inCooldown && maxCooldownUntil !== null ? Math.max(0, maxCooldownUntil - nowMs) : 0;

    if (inCooldown && options?.emitAlert === true && options.callId) {
      const alertScope = activeScopeKey ?? callerScope ?? GLOBAL_OWNER_AUTH_SCOPE;
      const alertRecord = this.#loadPruned(alertScope, nowMs);
      this.#maybeEmitAlert({
        kind: "cooldown_blocked_call",
        record: alertRecord,
        callId: options.callId,
        callerId,
        nowMs,
        cooldownMs: remainingCooldownMs,
      });
    }

    return {
      inCooldown,
      cooldownUntil: inCooldown ? maxCooldownUntil : null,
      remainingCooldownMs,
      ...(activeScopeKey ? { activeScopeKey } : {}),
      failedAttemptsInWindow: maxFailedInWindow,
      remainingBudget: Number.isFinite(minRemainingBudget) ? minRemainingBudget : 0,
      totalLockouts: maxLockouts,
    };
  }

  /**
   * Records one failed owner-auth attempt across both the normalized caller scope and the global
   * owner-auth budget, activating an escalating cooldown when either budget is exhausted.
   */
  recordFailedAttempt(
    callerId: string | null | undefined,
    callId: string,
  ): PhoneAuthThrottleDecision {
    const nowMs = this.#now();
    const callerScope = ownerPhoneThrottleScope(callerId);
    const scopes = callerScope ? [callerScope, GLOBAL_OWNER_AUTH_SCOPE] : [GLOBAL_OWNER_AUTH_SCOPE];

    let cooldownTriggered = false;
    let maxCooldownUntil: number | null = null;
    let maxFailedInWindow = 0;
    let minRemainingBudget = Number.POSITIVE_INFINITY;
    let maxLockouts = 0;
    let primaryAlertRecord: PhoneAuthThrottleRecord | undefined;
    let primaryAlertKind: PhoneAuthSecurityAlertKind | undefined;
    let primaryCooldownMs = 0;

    for (const scopeKey of scopes) {
      const limit = this.#limitForScope(scopeKey);
      const current = this.#loadPruned(scopeKey, nowMs);

      const alreadyInCooldown = current.cooldownUntil !== null && nowMs < current.cooldownUntil;
      if (alreadyInCooldown && current.cooldownUntil !== null) {
        if (maxCooldownUntil === null || current.cooldownUntil > maxCooldownUntil) {
          maxCooldownUntil = current.cooldownUntil;
        }
        minRemainingBudget = 0;
        if (current.totalLockouts > maxLockouts) maxLockouts = current.totalLockouts;
        if (!primaryAlertRecord) {
          primaryAlertRecord = current;
          primaryAlertKind = "cooldown_blocked_call";
          primaryCooldownMs = Math.max(0, current.cooldownUntil - nowMs);
        }
        continue;
      }

      const nextAttempts = [...current.failedAttempts, nowMs];
      const windowStartedAt = nextAttempts[0] ?? nowMs;
      let nextCooldownUntil: number | null = null;
      let nextTotalLockouts = current.totalLockouts;
      let storedAttempts: number[] = nextAttempts;
      let triggeredHere = false;
      let cooldownDurationMs = 0;

      if (nextAttempts.length >= limit) {
        triggeredHere = true;
        cooldownTriggered = true;
        cooldownDurationMs = this.#cooldownForLockoutIndex(current.totalLockouts);
        nextCooldownUntil = nowMs + cooldownDurationMs;
        nextTotalLockouts = current.totalLockouts + 1;
        // Clear attempts on cooldown entry so each subsequent escalation tier starts fresh after expiry.
        storedAttempts = [];
      }

      const updated: PhoneAuthThrottleRecord = {
        scopeKey,
        windowStartedAt,
        failedAttempts: storedAttempts,
        cooldownUntil: nextCooldownUntil,
        totalLockouts: nextTotalLockouts,
        lastAlertAt: current.lastAlertAt,
        updatedAt: nowMs,
      };
      this.#store.upsert(updated);

      if (nextAttempts.length > maxFailedInWindow) maxFailedInWindow = nextAttempts.length;
      if (nextTotalLockouts > maxLockouts) maxLockouts = nextTotalLockouts;

      if (nextCooldownUntil !== null) {
        if (maxCooldownUntil === null || nextCooldownUntil > maxCooldownUntil) {
          maxCooldownUntil = nextCooldownUntil;
        }
        minRemainingBudget = 0;
      } else {
        const remaining = Math.max(0, limit - storedAttempts.length);
        if (remaining < minRemainingBudget) minRemainingBudget = remaining;
      }

      if (triggeredHere) {
        if (primaryAlertKind !== "cooldown_activated") {
          primaryAlertRecord = { ...updated, failedAttempts: nextAttempts };
          primaryAlertKind = "cooldown_activated";
          primaryCooldownMs = cooldownDurationMs;
        }
      } else if (nextAttempts.length >= this.#alertThresholdAttempts && !primaryAlertKind) {
        primaryAlertRecord = updated;
        primaryAlertKind = "repeated_failed_attempts";
        primaryCooldownMs = 0;
      }
    }

    let alertEmitted = false;
    if (primaryAlertRecord && primaryAlertKind) {
      alertEmitted = this.#maybeEmitAlert({
        kind: primaryAlertKind,
        record: primaryAlertRecord,
        callId,
        callerId,
        nowMs,
        cooldownMs: primaryCooldownMs,
      });
    }

    const inCooldown = maxCooldownUntil !== null && nowMs < maxCooldownUntil;
    const remainingCooldownMs =
      inCooldown && maxCooldownUntil !== null ? Math.max(0, maxCooldownUntil - nowMs) : 0;

    note("phone.trust.throttle.failed_attempt", {
      callId,
      maskedCallerId: maskCallerIdForAlert(callerId),
      failedAttemptsInWindow: maxFailedInWindow,
      cooldownTriggered,
      inCooldown,
      totalLockouts: maxLockouts,
      alertEmitted,
    });

    return {
      cooldownTriggered,
      inCooldown,
      cooldownUntil: inCooldown ? maxCooldownUntil : null,
      remainingCooldownMs,
      failedAttemptsInWindow: maxFailedInWindow,
      remainingBudget: Number.isFinite(minRemainingBudget) ? minRemainingBudget : 0,
      totalLockouts: maxLockouts,
      alertEmitted,
    };
  }

  /** Clears rolling failed attempts, active cooldown, and lockout escalation after verified owner unlock. */
  recordUnlockSuccess(callerId: string | null | undefined): void {
    const nowMs = this.#now();
    const callerScope = ownerPhoneThrottleScope(callerId);
    const scopes = callerScope ? [callerScope, GLOBAL_OWNER_AUTH_SCOPE] : [GLOBAL_OWNER_AUTH_SCOPE];

    for (const scopeKey of scopes) {
      const existing = this.#store.get(scopeKey);
      if (!existing) continue;
      this.#store.upsert({
        scopeKey,
        windowStartedAt: nowMs,
        failedAttempts: [],
        cooldownUntil: null,
        totalLockouts: 0,
        lastAlertAt: existing.lastAlertAt,
        updatedAt: nowMs,
      });
    }
  }

  /** Explicitly clears a throttle scope record (admin/test reset). */
  resetScope(scopeKey: string): void {
    this.#store.delete(scopeKey);
  }

  /**
   * Serializes an async owner-auth verification or unlock step across concurrent calls sharing
   * this throttle instance so parallel calls cannot bypass the rolling attempt budget or active
   * cooldown before earlier attempts finish recording.
   */
  serializeAttempt<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#attemptSerial.then(work);
    this.#attemptSerial = run.catch(() => undefined);
    return run;
  }

  #limitForScope(scopeKey: string): number {
    return scopeKey === GLOBAL_OWNER_AUTH_SCOPE
      ? this.#globalMaxFailedAttempts
      : this.#maxFailedAttempts;
  }

  #cooldownForLockoutIndex(lockoutIndex: number): number {
    const clamped = Math.min(Math.max(0, lockoutIndex), this.#cooldownScheduleMs.length - 1);
    return this.#cooldownScheduleMs[clamped]!;
  }

  #loadPruned(scopeKey: string, nowMs: number): PhoneAuthThrottleRecord {
    const existing = this.#store.get(scopeKey);
    if (!existing) {
      return {
        scopeKey,
        windowStartedAt: nowMs,
        failedAttempts: [],
        cooldownUntil: null,
        totalLockouts: 0,
        lastAlertAt: null,
        updatedAt: nowMs,
      };
    }

    const cutoff = nowMs - this.#rollingWindowMs;
    const activeAttempts = existing.failedAttempts.filter(
      (ts) => Number.isFinite(ts) && ts > cutoff,
    );
    const activeCooldown =
      existing.cooldownUntil !== null && nowMs < existing.cooldownUntil
        ? existing.cooldownUntil
        : null;

    return {
      scopeKey,
      windowStartedAt: activeAttempts[0] ?? existing.windowStartedAt,
      failedAttempts: activeAttempts,
      cooldownUntil: activeCooldown,
      totalLockouts: existing.totalLockouts,
      lastAlertAt: existing.lastAlertAt,
      updatedAt: existing.updatedAt,
    };
  }

  #maybeEmitAlert(params: {
    kind: PhoneAuthSecurityAlertKind;
    record: PhoneAuthThrottleRecord;
    callId: string;
    callerId: string | null | undefined;
    nowMs: number;
    cooldownMs: number;
  }): boolean {
    const { kind, record, callId, callerId, nowMs, cooldownMs } = params;
    const sink = this.#onSecurityAlert;
    if (!sink) return false;

    const maskedCallerId = maskCallerIdForAlert(callerId);

    const alert: PhoneAuthSecurityAlert = {
      kind,
      scopeKey: maskScopeKeyForAlert(record.scopeKey),
      callId,
      ...(maskedCallerId ? { maskedCallerId } : {}),
      failedAttemptsInWindow: record.failedAttempts.length,
      rollingWindowMs: this.#rollingWindowMs,
      cooldownUntil: record.cooldownUntil !== null ? toIsoTimestamp(record.cooldownUntil) : null,
      cooldownMs,
      totalLockouts: record.totalLockouts,
      occurredAt: toIsoTimestamp(nowMs),
    };

    const deliver = () => {
      const stored = this.#store.get(record.scopeKey) ?? record;
      if (stored.lastAlertAt !== null && nowMs - stored.lastAlertAt < this.#alertCooldownMs)
        return false;
      if (sink(alert) !== true) throw new Error("Security alert was not persisted");
      this.#store.upsert({ ...stored, lastAlertAt: nowMs, updatedAt: nowMs });
      return true;
    };
    try {
      const delivered = this.#store.withAlertTransaction?.(deliver) ?? deliver();
      if (delivered)
        note("phone.trust.security_alert", { kind, totalLockouts: record.totalLockouts });
      return delivered;
    } catch {
      note("phone.trust.security_alert_failed", { kind });
      return false;
    }
  }
}

export type EnrolledDeviceUnlockChallenge = Readonly<{
  callId: string;
  enrolledDeviceId: string;
  oneTimeChallengeNonce: string;
  issuedAt: string;
  expiresAt: string;
  expiresAtMs: number;
}>;

export type EnrolledDeviceUnlockApproval = Readonly<{
  callId: string;
  enrolledDeviceId: string;
  oneTimeChallengeNonce: string;
  /**
   * Must be `true` ONLY when `overseerd` has already authenticated this enrolled owner device
   * via its control token / enrolled device key on the control channel.
   */
  deviceAuthenticated: boolean;
  /**
   * Optional local user-presence attestation from the client (Touch ID / Face ID / Android
   * BiometricPrompt / OS unlock). Required when `requireLocalUserPresence` is enabled.
   */
  localUserPresenceVerified?: boolean;
}>;

export type EnrolledDeviceUnlockRejectionReason =
  | "device_not_authenticated"
  | "device_not_enrolled"
  | "local_presence_required"
  | "challenge_not_found"
  | "call_id_mismatch"
  | "device_id_mismatch"
  | "challenge_nonce_mismatch"
  | "challenge_expired"
  | "challenge_reused"
  | "call_ended";

export type EnrolledDeviceChallengeCheckResult =
  | { ok: true; challenge: EnrolledDeviceUnlockChallenge }
  | { ok: false; reason: EnrolledDeviceUnlockRejectionReason };

export type PhoneEnrolledDeviceUnlockConfig = {
  /** Challenge TTL in ms (default 45_000ms, capped at 60_000ms). */
  challengeTtlMs?: number;
  /** Optional allowlist predicate confirming `enrolledDeviceId` is an active enrolled owner device. */
  isEnrolledDevice?: (enrolledDeviceId: string) => boolean;
  /** When true, requires client-side biometric / local device-auth attestation on approval. */
  requireLocalUserPresence?: boolean;
  /** Injectable clock in ms for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
};

type StoredChallenge = {
  challenge: EnrolledDeviceUnlockChallenge;
  consumed: boolean;
};

/**
 * Challenge-bound enrolled-device unlock coordinator for `owner_locked` phone calls.
 *
 * Security tradeoffs alongside spoken passphrase unlock:
 * - **Spoofed caller ID resistance**: PSTN/SIP Caller ID is trivially spoofed, so caller ID alone
 *   never unlocks owner mode. Both factors require independent proof: either the encrypted spoken
 *   passphrase or an out-of-band approval from an already-authenticated enrolled owner device.
 * - **Public/shoulder-surfing fallback**: When Bex is in public and speaking the owner passphrase
 *   aloud would expose it to eavesdroppers, an enrolled device (Mac/Android/iOS) can silently
 *   approve the active `owner_locked` call without uttering any secret over audio.
 * - **Stolen-phone / unlocked-device mitigation**: Each approval is strictly bound to
 *   `(callId, enrolledDeviceId, oneTimeChallengeNonce, expiresAt)`, verified in constant time,
 *   single-use, short-lived (<= 60s, clamped to the call's verification window), and revoked as
 *   soon as the call unlocks, locks out, or ends. Clients should pair approval with local
 *   biometric/device-auth confirmation (`requireLocalUserPresence: true`) so an unlocked or
 *   borrowed device cannot silently unlock a spoofed call without owner presence.
 * - **No privilege widening**: Non-owner calls (`external_public`), `ownerNumberTestBypass` calls,
 *   and calls deflected by `owner_auth_cooldown` never accept enrolled-device unlock.
 */
export class PhoneEnrolledDeviceUnlockCoordinator {
  readonly #challengeTtlMs: number;
  readonly #isEnrolledDevice: ((enrolledDeviceId: string) => boolean) | undefined;
  readonly #requireLocalUserPresence: boolean;
  readonly #now: () => number;

  readonly #challengesByNonce = new Map<string, StoredChallenge>();
  readonly #revokedCallIds = new Set<string>();

  constructor(config: PhoneEnrolledDeviceUnlockConfig = {}) {
    const ttl = config.challengeTtlMs ?? DEFAULT_ENROLLED_DEVICE_CHALLENGE_TTL_MS;
    validatePositiveInt(ttl, "challengeTtlMs");
    if (ttl > MAX_ENROLLED_DEVICE_CHALLENGE_TTL_MS) {
      throw new Error(`challengeTtlMs must not exceed ${MAX_ENROLLED_DEVICE_CHALLENGE_TTL_MS}ms`);
    }
    this.#challengeTtlMs = ttl;
    this.#isEnrolledDevice = config.isEnrolledDevice;
    this.#requireLocalUserPresence = config.requireLocalUserPresence === true;
    this.#now = config.now ?? Date.now;
  }

  /**
   * Issues a fresh single-use cryptographic challenge bound strictly to `(callId, enrolledDeviceId, nonce, expiresAt)`.
   * Any prior unconsumed challenge for the same `(callId, enrolledDeviceId)` is marked consumed to prevent replay.
   */
  issueChallenge(input: {
    callId: string;
    enrolledDeviceId: string;
    ttlMs?: number;
  }): EnrolledDeviceUnlockChallenge {
    const callId = input.callId.trim();
    const enrolledDeviceId = input.enrolledDeviceId.trim();
    if (!callId) throw new Error("callId must be a non-empty string");
    if (!enrolledDeviceId) throw new Error("enrolledDeviceId must be a non-empty string");
    if (this.#revokedCallIds.has(callId)) {
      throw new Error("Cannot issue enrolled-device unlock challenge for an ended call");
    }
    if (this.#isEnrolledDevice && !this.#isEnrolledDevice(enrolledDeviceId)) {
      throw new Error("Device is not an enrolled owner device");
    }

    const nowMs = this.#now();
    this.#pruneOldEntries(nowMs);

    const effectiveTtlMs = Math.min(
      this.#challengeTtlMs,
      input.ttlMs !== undefined ? validatePositiveInt(input.ttlMs, "ttlMs") : this.#challengeTtlMs,
    );

    // Supersede any existing unconsumed challenge for the same (callId, enrolledDeviceId).
    for (const entry of this.#challengesByNonce.values()) {
      if (
        !entry.consumed &&
        entry.challenge.callId === callId &&
        entry.challenge.enrolledDeviceId === enrolledDeviceId
      ) {
        entry.consumed = true;
      }
    }

    const oneTimeChallengeNonce = randomBytes(32).toString("hex");
    const expiresAtMs = nowMs + effectiveTtlMs;
    const challenge: EnrolledDeviceUnlockChallenge = {
      callId,
      enrolledDeviceId,
      oneTimeChallengeNonce,
      issuedAt: toIsoTimestamp(nowMs),
      expiresAt: toIsoTimestamp(expiresAtMs),
      expiresAtMs,
    };

    this.#challengesByNonce.set(oneTimeChallengeNonce, {
      challenge,
      consumed: false,
    });

    note("phone.trust.device_challenge.issued", {
      callId,
      enrolledDeviceId,
      expiresAt: challenge.expiresAt,
    });

    return challenge;
  }

  /**
   * Verifies an enrolled-device approval in constant time and atomically consumes the challenge on success.
   * Fails closed on unauthenticated devices, unenrolled devices, wrong `callId`, wrong `enrolledDeviceId`,
   * expired challenges, reused challenges, or ended calls.
   */
  verifyAndConsume(approval: EnrolledDeviceUnlockApproval): EnrolledDeviceChallengeCheckResult {
    const nowMs = this.#now();
    const callId = typeof approval.callId === "string" ? approval.callId.trim() : "";
    const enrolledDeviceId =
      typeof approval.enrolledDeviceId === "string" ? approval.enrolledDeviceId.trim() : "";
    const nonce =
      typeof approval.oneTimeChallengeNonce === "string"
        ? approval.oneTimeChallengeNonce.trim()
        : "";

    if (approval.deviceAuthenticated !== true) {
      return { ok: false, reason: "device_not_authenticated" };
    }
    if (
      !enrolledDeviceId ||
      (this.#isEnrolledDevice && !this.#isEnrolledDevice(enrolledDeviceId))
    ) {
      return { ok: false, reason: "device_not_enrolled" };
    }
    if (this.#requireLocalUserPresence && approval.localUserPresenceVerified !== true) {
      return { ok: false, reason: "local_presence_required" };
    }
    if (!callId || this.#revokedCallIds.has(callId)) {
      return { ok: false, reason: "call_ended" };
    }
    if (!nonce) {
      return { ok: false, reason: "challenge_nonce_mismatch" };
    }

    // Constant-time scan across tracked challenges so nonce comparison never short-circuits on prefix/length.
    let matchedEntry: StoredChallenge | undefined;
    let hasActiveForPair = false;
    for (const [storedNonce, entry] of this.#challengesByNonce.entries()) {
      if (constantTimeHashEquals(storedNonce, nonce)) {
        matchedEntry = entry;
      }
      if (
        !entry.consumed &&
        entry.challenge.callId === callId &&
        entry.challenge.enrolledDeviceId === enrolledDeviceId &&
        nowMs < entry.challenge.expiresAtMs
      ) {
        hasActiveForPair = true;
      }
    }

    if (!matchedEntry) {
      return {
        ok: false,
        reason: hasActiveForPair ? "challenge_nonce_mismatch" : "challenge_not_found",
      };
    }

    if (!constantTimeHashEquals(matchedEntry.challenge.callId, callId)) {
      return { ok: false, reason: "call_id_mismatch" };
    }
    if (!constantTimeHashEquals(matchedEntry.challenge.enrolledDeviceId, enrolledDeviceId)) {
      return { ok: false, reason: "device_id_mismatch" };
    }
    if (matchedEntry.consumed) {
      return { ok: false, reason: "challenge_reused" };
    }
    if (!Number.isFinite(nowMs) || nowMs >= matchedEntry.challenge.expiresAtMs) {
      return { ok: false, reason: "challenge_expired" };
    }

    // Single-use consumption + invalidate any sibling pending challenges for this call.
    matchedEntry.consumed = true;
    for (const entry of this.#challengesByNonce.values()) {
      if (entry.challenge.callId === callId) {
        entry.consumed = true;
      }
    }

    return { ok: true, challenge: matchedEntry.challenge };
  }

  /** Revokes all challenges for `callId` and marks the call ended so late approvals fail closed. */
  revokeCall(callId: string): void {
    const trimmed = callId.trim();
    if (!trimmed) return;
    this.#revokedCallIds.add(trimmed);
    if (this.#revokedCallIds.size > MAX_REVOKED_CALL_IDS) {
      const oldest = this.#revokedCallIds.values().next().value;
      if (oldest !== undefined) this.#revokedCallIds.delete(oldest);
    }
    for (const entry of this.#challengesByNonce.values()) {
      if (entry.challenge.callId === trimmed) {
        entry.consumed = true;
      }
    }
  }

  #pruneOldEntries(nowMs: number): void {
    if (this.#challengesByNonce.size < MAX_TRACKED_CHALLENGES) return;
    const retentionCutoff = nowMs - MAX_ENROLLED_DEVICE_CHALLENGE_TTL_MS * 2;
    for (const [nonce, entry] of this.#challengesByNonce.entries()) {
      if (entry.challenge.expiresAtMs < retentionCutoff) {
        this.#challengesByNonce.delete(nonce);
      }
    }
    while (this.#challengesByNonce.size >= MAX_TRACKED_CHALLENGES) {
      const oldest = this.#challengesByNonce.keys().next().value;
      if (oldest === undefined) break;
      this.#challengesByNonce.delete(oldest);
    }
  }
}
