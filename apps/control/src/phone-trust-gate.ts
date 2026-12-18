import { timingSafeEqual } from "node:crypto";
import {
  REDACTED_PASSPHRASE_MARKER,
  trustTierForPhoneAuthState,
  type PhoneAuthState,
  type TrustTier,
} from "@overseer/protocol";
import { note, protectText } from "./diagnostic-note.ts";
import { registerRuntimePassphrase } from "./diagnostic-sanitize.ts";

/** Maximum failed spoken passphrase attempts before permanent per-call lockout. */
export const DEFAULT_PASSPHRASE_MAX_ATTEMPTS = 3;

/** Maximum verification window (ms) before permanent per-call lockout. */
export const DEFAULT_PASSPHRASE_WINDOW_MS = 60_000;

/**
 * Injectable verifier contract backed by Track 1A's encrypted `PhoneLinePassphraseStore`
 * (or a deterministic test double).
 */
export interface PassphraseVerifier {
  hasPassphrase(): Promise<boolean>;
  verifySpokenUtterance(text: string): Promise<boolean>;
  scrubPassphrase(text: string): Promise<string>;
}

export type PhoneTrustRouteReason =
  | "external_caller"
  | "owner_test_bypass"
  | "passphrase_not_configured"
  | "owner_passphrase_required";

export type PhoneLockoutReason = "max_attempts" | "timeout";

export type PhoneAuthUpgradeEvent = Readonly<{
  callId: string;
  fromAuthState: "owner_locked";
  toAuthState: "owner_unlocked";
  fromTrustTier: "external_phone";
  toTrustTier: "owner";
  attemptsUsed: number;
  upgradedAt: string;
}>;

export type PhoneAuthLockoutEvent = Readonly<{
  callId: string;
  reason: PhoneLockoutReason;
  attemptsUsed: number;
  maxAttempts: number;
  elapsedMs: number;
  lockedOutAt: string;
}>;

export type PhoneTrustGateConfig = {
  callId: string;
  callerId?: string | null;
  ownerPhoneNumbers: readonly string[];
  /** When true, an enrolled owner number enters live external roleplay (`external_public`). */
  ownerNumberTestBypass?: boolean;
  verifier?: PassphraseVerifier;
  /** Defaults to 3. */
  maxAttempts?: number;
  /** Defaults to 60_000ms. */
  verificationWindowMs?: number;
  /** Injectable clock for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
  /** Fired once when a locked call successfully verifies the spoken passphrase. */
  onAuthUpgrade?: (event: PhoneAuthUpgradeEvent) => void;
  /** Fired once when a locked call hits max attempts or verification timeout. */
  onLockout?: (event: PhoneAuthLockoutEvent) => void;
};

export type PhoneUtteranceAuthResult =
  | {
      outcome: "unlocked";
      authState: "owner_unlocked";
      trustTier: "owner";
      lockedOut: false;
      attemptsUsed: number;
      remainingAttempts: number;
      sanitizedText: string;
      excludeFromHindsight: true;
      upgradeEvent: PhoneAuthUpgradeEvent;
    }
  | {
      outcome: "failed";
      authState: "owner_locked";
      trustTier: "external_phone";
      lockedOut: false;
      attemptsUsed: number;
      remainingAttempts: number;
      sanitizedText: string;
      excludeFromHindsight: true;
    }
  | {
      outcome: "locked_out";
      lockoutReason: PhoneLockoutReason;
      authState: "owner_locked";
      trustTier: "external_phone";
      lockedOut: true;
      attemptsUsed: number;
      remainingAttempts: 0;
      sanitizedText: string;
      excludeFromHindsight: true;
    }
  | {
      outcome: "empty";
      authState: "owner_locked";
      trustTier: "external_phone";
      lockedOut: false;
      attemptsUsed: number;
      remainingAttempts: number;
      sanitizedText: "";
      excludeFromHindsight: true;
    }
  | {
      outcome: "not_applicable";
      authState: "external_public";
      trustTier: "external_phone";
      lockedOut: false;
      attemptsUsed: 0;
      remainingAttempts: 0;
      sanitizedText: string;
      excludeFromHindsight: true;
    }
  | {
      outcome: "already_unlocked";
      authState: "owner_unlocked";
      trustTier: "owner";
      lockedOut: false;
      attemptsUsed: number;
      remainingAttempts: number;
      sanitizedText: string;
      excludeFromHindsight: boolean;
    };

export type PhoneTrustSnapshot = Readonly<{
  callId: string;
  authState: PhoneAuthState;
  trustTier: TrustTier;
  routeReason: PhoneTrustRouteReason;
  lockedOut: boolean;
  lockoutReason?: PhoneLockoutReason;
  attemptsUsed: number;
  maxAttempts: number;
  remainingAttempts: number;
}>;

const E164_PATTERN = /^\+[1-9]\d{6,14}$/u;

/** Normalizes a phone number into strict E.164 format, or returns undefined if invalid. */
export function normalizeE164PhoneNumber(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const compact = raw.trim().replace(/[\s().-]+/gu, "");
  if (!E164_PATTERN.test(compact)) return undefined;
  return compact;
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Checks whether a caller ID matches an enrolled owner number.
 *
 * SECURITY INVARIANT: Caller ID is a routing hint ONLY and NEVER standalone authentication,
 * because PSTN/SIP Caller ID is trivially spoofable.
 */
export function isEnrolledOwnerNumber(
  callerId: string | null | undefined,
  ownerPhoneNumbers: readonly string[],
): boolean {
  const normalizedCaller = normalizeE164PhoneNumber(callerId);
  if (!normalizedCaller) return false;
  let matched = false;
  for (const candidate of ownerPhoneNumbers) {
    const normalizedOwner = normalizeE164PhoneNumber(candidate);
    if (normalizedOwner && constantTimeEquals(normalizedCaller, normalizedOwner)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Extracts only the matched secret substring that `scrubPassphrase` removed so diagnostic
 * redaction scrubs the passphrase (case-insensitively) without polluting global redaction with
 * arbitrary surrounding conversation prose.
 */
function extractRedactedFragment(raw: string, scrubbed: string): string | undefined {
  if (raw === scrubbed) return undefined;
  let prefix = 0;
  const minLen = Math.min(raw.length, scrubbed.length);
  while (prefix < minLen && raw[prefix] === scrubbed[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    raw[raw.length - 1 - suffix] === scrubbed[scrubbed.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const fragment = raw.slice(prefix, raw.length - suffix).trim();
  if (fragment.length < 4 || fragment.length > 256) return undefined;
  return fragment;
}

function registerMatchedPassphraseFragment(raw: string, scrubbed: string): void {
  const fragment = extractRedactedFragment(raw, scrubbed);
  if (!fragment) return;
  registerRuntimePassphrase(fragment);
  protectText(fragment);
}

/**
 * Mandatory passphrase scrubbing for any phone transcript text before it may reach SQLite
 * transcripts, diagnostic logs, live UI streams, or Hindsight capture.
 *
 * - While in `owner_locked`, every non-empty caller utterance is redacted completely to
 *   `[REDACTED_PASSPHRASE]` so failed, partial, or ASR-mangled attempts never leak.
 * - In `owner_unlocked` and `external_public`, delegates to `verifier.scrubPassphrase(text)` and
 *   fails closed to `[REDACTED_PASSPHRASE]` if scrubbing throws.
 */
export async function sanitizePhoneTranscriptText(
  text: string,
  verifier: Pick<PassphraseVerifier, "scrubPassphrase"> | undefined,
  authState: PhoneAuthState,
): Promise<string> {
  if (text.trim().length === 0) return "";
  if (authState === "owner_locked") {
    return REDACTED_PASSPHRASE_MARKER;
  }
  if (!verifier) return text;
  try {
    const scrubbed = await verifier.scrubPassphrase(text);
    if (typeof scrubbed !== "string") return REDACTED_PASSPHRASE_MARKER;
    if (scrubbed !== text) {
      registerMatchedPassphraseFragment(text, scrubbed);
    }
    return scrubbed;
  } catch {
    return REDACTED_PASSPHRASE_MARKER;
  }
}

/**
 * Synchronous fail-closed redaction used on synchronous transcript write paths (e.g., `recordVoiceTurn`)
 * where awaiting an async verifier is not possible.
 */
export function redactLockedPhoneTranscriptSync(text: string, authState: PhoneAuthState): string {
  if (text.trim().length === 0) return "";
  return authState === "owner_locked" ? REDACTED_PASSPHRASE_MARKER : text;
}

/** Returns true when a phone call turn must be excluded from Hindsight memory capture. */
export function shouldExcludePhoneTurnFromHindsight(
  trustTier: TrustTier,
  authState: PhoneAuthState,
  sanitizedText: string,
): boolean {
  return (
    trustTier !== "owner" ||
    authState !== "owner_unlocked" ||
    sanitizedText.includes(REDACTED_PASSPHRASE_MARKER)
  );
}

/**
 * Per-call telephony trust and spoken-passphrase gate.
 *
 * Inbound call routing:
 * 1. Non-owner caller ID -> `external_public` / `external_phone`.
 * 2. Enrolled owner caller ID + `ownerNumberTestBypass: true` -> `external_public` / `external_phone`.
 * 3. Enrolled owner caller ID + `ownerNumberTestBypass: false`:
 *    - No passphrase configured -> fail closed to `external_public` / `external_phone`.
 *    - Passphrase configured -> `owner_locked` / `external_phone` (ZERO private tools/data) until
 *      verified within `maxAttempts` (default 3) and `verificationWindowMs` (default 60_000ms).
 */
export class PhoneTrustGate {
  readonly callId: string;
  readonly routeReason: PhoneTrustRouteReason;
  readonly #verifier: PassphraseVerifier | undefined;
  readonly #maxAttempts: number;
  readonly #verificationWindowMs: number;
  readonly #startedAtMs: number;
  readonly #elapsedClock: () => number;
  readonly #wallClock: () => number;
  readonly #onAuthUpgrade: ((event: PhoneAuthUpgradeEvent) => void) | undefined;
  readonly #onLockout: ((event: PhoneAuthLockoutEvent) => void) | undefined;

  #authState: PhoneAuthState;
  #trustTier: TrustTier;
  #attemptsUsed = 0;
  #lockedOut = false;
  #lockoutReason: PhoneLockoutReason | undefined;
  #unlockingUtteranceNormalized: string | undefined;
  #serial: Promise<unknown> = Promise.resolve();

  private constructor(params: {
    callId: string;
    authState: PhoneAuthState;
    routeReason: PhoneTrustRouteReason;
    verifier: PassphraseVerifier | undefined;
    maxAttempts: number;
    verificationWindowMs: number;
    startedAtMs: number;
    elapsedClock: () => number;
    wallClock: () => number;
    onAuthUpgrade: ((event: PhoneAuthUpgradeEvent) => void) | undefined;
    onLockout: ((event: PhoneAuthLockoutEvent) => void) | undefined;
  }) {
    this.callId = params.callId;
    this.#authState = params.authState;
    this.#trustTier = trustTierForPhoneAuthState(params.authState);
    this.routeReason = params.routeReason;
    this.#verifier = params.verifier;
    this.#maxAttempts = params.maxAttempts;
    this.#verificationWindowMs = params.verificationWindowMs;
    this.#startedAtMs = params.startedAtMs;
    this.#elapsedClock = params.elapsedClock;
    this.#wallClock = params.wallClock;
    this.#onAuthUpgrade = params.onAuthUpgrade;
    this.#onLockout = params.onLockout;
  }

  static async create(config: PhoneTrustGateConfig): Promise<PhoneTrustGate> {
    const maxAttempts = config.maxAttempts ?? DEFAULT_PASSPHRASE_MAX_ATTEMPTS;
    const verificationWindowMs = config.verificationWindowMs ?? DEFAULT_PASSPHRASE_WINDOW_MS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error("maxAttempts must be a positive integer");
    }
    if (!Number.isInteger(verificationWindowMs) || verificationWindowMs < 1) {
      throw new Error("verificationWindowMs must be a positive integer");
    }
    // Use monotonic performance.now() by default so NTP wall-clock steps cannot extend the window.
    const elapsedClock = config.now ?? (() => performance.now());
    const wallClock = config.now ?? Date.now;
    const callerMatchesOwner = isEnrolledOwnerNumber(config.callerId, config.ownerPhoneNumbers);

    let authState: PhoneAuthState = "external_public";
    let routeReason: PhoneTrustRouteReason = "external_caller";

    if (callerMatchesOwner) {
      if (config.ownerNumberTestBypass === true) {
        authState = "external_public";
        routeReason = "owner_test_bypass";
      } else {
        const hasPassphrase = config.verifier
          ? await config.verifier.hasPassphrase().catch(() => false)
          : false;
        if (hasPassphrase) {
          authState = "owner_locked";
          routeReason = "owner_passphrase_required";
        } else {
          // Fail closed: caller ID alone can NEVER unlock owner mode.
          authState = "external_public";
          routeReason = "passphrase_not_configured";
        }
      }
    }

    const gate = new PhoneTrustGate({
      callId: config.callId,
      authState,
      routeReason,
      verifier: config.verifier,
      maxAttempts,
      verificationWindowMs,
      startedAtMs: elapsedClock(),
      elapsedClock,
      wallClock,
      onAuthUpgrade: config.onAuthUpgrade,
      onLockout: config.onLockout,
    });

    note("phone.trust.initialized", {
      callId: config.callId,
      authState,
      trustTier: gate.trustTier,
      routeReason,
    });

    return gate;
  }

  get authState(): PhoneAuthState {
    this.#checkTimeoutLockout();
    return this.#authState;
  }

  get trustTier(): TrustTier {
    this.#checkTimeoutLockout();
    return this.#trustTier;
  }

  get lockedOut(): boolean {
    this.#checkTimeoutLockout();
    return this.#lockedOut;
  }

  get lockoutReason(): PhoneLockoutReason | undefined {
    this.#checkTimeoutLockout();
    return this.#lockoutReason;
  }

  get attemptsUsed(): number {
    return this.#attemptsUsed;
  }

  get remainingAttempts(): number {
    this.#checkTimeoutLockout();
    if (this.#authState !== "owner_locked" || this.#lockedOut) return 0;
    return Math.max(0, this.#maxAttempts - this.#attemptsUsed);
  }

  /** Evaluates a spoken caller utterance against the active auth state and returns scrubbed text. */
  handleCallerUtterance(utterance: string): Promise<PhoneUtteranceAuthResult> {
    const run = this.#serial.then(() => this.#processUtterance(utterance));
    this.#serial = run.catch(() => undefined);
    return run;
  }

  /** Scrubs any transcript text using the call's verifier and current auth state. */
  async sanitizeTranscript(text: string): Promise<string> {
    this.#checkTimeoutLockout();
    if (
      this.#unlockingUtteranceNormalized !== undefined &&
      text.trim().toLowerCase() === this.#unlockingUtteranceNormalized
    ) {
      return REDACTED_PASSPHRASE_MARKER;
    }
    return sanitizePhoneTranscriptText(text, this.#verifier, this.#authState);
  }

  /** Returns the current policy context for tool sandboxing. */
  policyContext(options?: { allowOwnerEscalation?: boolean }): {
    trustTier: TrustTier;
    authState: PhoneAuthState;
    allowOwnerEscalation?: boolean;
  } {
    this.#checkTimeoutLockout();
    return {
      trustTier: this.#trustTier,
      authState: this.#authState,
      ...(options?.allowOwnerEscalation === true ? { allowOwnerEscalation: true } : {}),
    };
  }

  /** Immutable metadata snapshot safe for diagnostics and UI state (never contains passphrases). */
  snapshot(): PhoneTrustSnapshot {
    this.#checkTimeoutLockout();
    return {
      callId: this.callId,
      authState: this.#authState,
      trustTier: this.#trustTier,
      routeReason: this.routeReason,
      lockedOut: this.#lockedOut,
      ...(this.#lockoutReason ? { lockoutReason: this.#lockoutReason } : {}),
      attemptsUsed: this.#attemptsUsed,
      maxAttempts: this.#maxAttempts,
      remainingAttempts: this.remainingAttempts,
    };
  }

  async #processUtterance(utterance: string): Promise<PhoneUtteranceAuthResult> {
    if (this.#authState === "owner_unlocked") {
      const sanitizedText = await sanitizePhoneTranscriptText(
        utterance,
        this.#verifier,
        "owner_unlocked",
      );
      const excludeFromHindsight = shouldExcludePhoneTurnFromHindsight(
        this.#trustTier,
        this.#authState,
        sanitizedText,
      );
      return {
        outcome: "already_unlocked",
        authState: "owner_unlocked",
        trustTier: "owner",
        lockedOut: false,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: 0,
        sanitizedText,
        excludeFromHindsight,
      };
    }

    if (this.#authState === "external_public") {
      const sanitizedText = await sanitizePhoneTranscriptText(
        utterance,
        this.#verifier,
        "external_public",
      );
      return {
        outcome: "not_applicable",
        authState: "external_public",
        trustTier: "external_phone",
        lockedOut: false,
        attemptsUsed: 0,
        remainingAttempts: 0,
        sanitizedText,
        excludeFromHindsight: true,
      };
    }

    // authState === "owner_locked"
    if (this.#checkTimeoutLockout() || this.#lockedOut) {
      const sanitizedText = await sanitizePhoneTranscriptText(
        utterance,
        this.#verifier,
        "owner_locked",
      );
      return {
        outcome: "locked_out",
        lockoutReason: this.#lockoutReason ?? "max_attempts",
        authState: "owner_locked",
        trustTier: "external_phone",
        lockedOut: true,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: 0,
        sanitizedText,
        excludeFromHindsight: true,
      };
    }

    if (utterance.trim().length === 0) {
      return {
        outcome: "empty",
        authState: "owner_locked",
        trustTier: "external_phone",
        lockedOut: false,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: Math.max(0, this.#maxAttempts - this.#attemptsUsed),
        sanitizedText: "",
        excludeFromHindsight: true,
      };
    }

    const verified = this.#verifier
      ? await this.#verifier.verifySpokenUtterance(utterance).catch(() => false)
      : false;

    // Re-check verification window after async check: fail closed if the window elapsed.
    if (this.#checkTimeoutLockout()) {
      const sanitizedText = await sanitizePhoneTranscriptText(
        utterance,
        this.#verifier,
        "owner_locked",
      );
      return {
        outcome: "locked_out",
        lockoutReason: "timeout",
        authState: "owner_locked",
        trustTier: "external_phone",
        lockedOut: true,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: 0,
        sanitizedText,
        excludeFromHindsight: true,
      };
    }

    if (verified === true) {
      // Extract only the matched passphrase fragment via scrubPassphrase so global redaction
      // scrubs casing variants without registering arbitrary surrounding prose.
      let registeredFragment = false;
      if (this.#verifier) {
        try {
          const scrubbed = await this.#verifier.scrubPassphrase(utterance);
          if (typeof scrubbed === "string" && scrubbed !== utterance) {
            const fragment = extractRedactedFragment(utterance, scrubbed);
            if (fragment) {
              registerRuntimePassphrase(fragment);
              protectText(fragment);
              registeredFragment = true;
            }
          }
        } catch {
          // Fall back to registering the exact unlocking utterance below if short enough.
        }
      }
      if (!registeredFragment) {
        const trimmed = utterance.trim();
        if (trimmed.length >= 4 && trimmed.length <= 256) {
          registerRuntimePassphrase(trimmed);
          protectText(trimmed);
        }
      }
      this.#unlockingUtteranceNormalized = utterance.trim().toLowerCase();
      this.#authState = "owner_unlocked";
      this.#trustTier = "owner";
      const upgradedWallMs = this.#wallClock();
      const upgradedAt = Number.isFinite(upgradedWallMs)
        ? new Date(upgradedWallMs).toISOString()
        : new Date().toISOString();
      const upgradeEvent: PhoneAuthUpgradeEvent = {
        callId: this.callId,
        fromAuthState: "owner_locked",
        toAuthState: "owner_unlocked",
        fromTrustTier: "external_phone",
        toTrustTier: "owner",
        attemptsUsed: this.#attemptsUsed,
        upgradedAt,
      };
      note("phone.trust.unlocked", {
        callId: this.callId,
        attemptsUsed: this.#attemptsUsed,
      });
      try {
        this.#onAuthUpgrade?.(upgradeEvent);
      } catch {
        // Listener failures must not revert or leak passphrase verification state.
      }
      return {
        outcome: "unlocked",
        authState: "owner_unlocked",
        trustTier: "owner",
        lockedOut: false,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: 0,
        sanitizedText: REDACTED_PASSPHRASE_MARKER,
        excludeFromHindsight: true,
        upgradeEvent,
      };
    }

    this.#attemptsUsed += 1;
    const sanitizedText = await sanitizePhoneTranscriptText(
      utterance,
      this.#verifier,
      "owner_locked",
    );
    if (this.#attemptsUsed >= this.#maxAttempts) {
      this.#enterLockout("max_attempts");
      return {
        outcome: "locked_out",
        lockoutReason: "max_attempts",
        authState: "owner_locked",
        trustTier: "external_phone",
        lockedOut: true,
        attemptsUsed: this.#attemptsUsed,
        remainingAttempts: 0,
        sanitizedText,
        excludeFromHindsight: true,
      };
    }

    const remainingAttempts = Math.max(0, this.#maxAttempts - this.#attemptsUsed);
    note("phone.trust.attempt_failed", {
      callId: this.callId,
      attemptsUsed: this.#attemptsUsed,
      remainingAttempts,
    });
    return {
      outcome: "failed",
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: false,
      attemptsUsed: this.#attemptsUsed,
      remainingAttempts,
      sanitizedText,
      excludeFromHindsight: true,
    };
  }

  #checkTimeoutLockout(): boolean {
    if (this.#authState !== "owner_locked") return false;
    if (this.#lockedOut) return true;
    const elapsedMs = this.#elapsedClock() - this.#startedAtMs;
    if (!Number.isFinite(elapsedMs) || elapsedMs >= this.#verificationWindowMs) {
      this.#enterLockout(
        "timeout",
        Number.isFinite(elapsedMs) ? elapsedMs : this.#verificationWindowMs,
      );
      return true;
    }
    return false;
  }

  #enterLockout(
    reason: PhoneLockoutReason,
    elapsedMs = this.#elapsedClock() - this.#startedAtMs,
  ): void {
    if (this.#lockedOut) return;
    this.#lockedOut = true;
    this.#lockoutReason = reason;
    const wallMs = this.#wallClock();
    const lockedOutAt = Number.isFinite(wallMs)
      ? new Date(wallMs).toISOString()
      : new Date().toISOString();
    const event: PhoneAuthLockoutEvent = {
      callId: this.callId,
      reason,
      attemptsUsed: this.#attemptsUsed,
      maxAttempts: this.#maxAttempts,
      elapsedMs: Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : this.#verificationWindowMs,
      lockedOutAt,
    };
    note("phone.trust.locked_out", {
      callId: this.callId,
      reason,
      attemptsUsed: this.#attemptsUsed,
      maxAttempts: this.#maxAttempts,
    });
    try {
      this.#onLockout?.(event);
    } catch {
      // Listener errors must never bypass lockout.
    }
  }
}

export function createPhoneTrustGate(config: PhoneTrustGateConfig): Promise<PhoneTrustGate> {
  return PhoneTrustGate.create(config);
}
