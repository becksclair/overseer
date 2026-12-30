import { timingSafeEqual } from "node:crypto";
import {
  REDACTED_PASSPHRASE_MARKER,
  trustTierForPhoneAuthState,
  type PhoneAuthState,
  type TrustTier,
  type VoiceLocale,
} from "@overseer/protocol";
import { note, protectText } from "./diagnostic-note.ts";
import { normalizeSpokenTokens } from "./phone-line-passphrase.ts";
import { registerRuntimePassphrase } from "./diagnostic-sanitize.ts";
import type {
  EnrolledDeviceUnlockApproval,
  EnrolledDeviceUnlockChallenge,
  EnrolledDeviceUnlockRejectionReason,
  PhoneAuthThrottle,
  PhoneEnrolledDeviceUnlockCoordinator,
} from "./phone-auth-throttle.ts";

/** Maximum failed spoken passphrase attempts before permanent per-call lockout. */
export const DEFAULT_PASSPHRASE_MAX_ATTEMPTS = 3;

/** Maximum verification window (ms) before permanent per-call lockout. */
export const DEFAULT_PASSPHRASE_WINDOW_MS = 60_000;

/** Non-secret chime/audio token emitted ONLY upon transitioning into `owner_unlocked`. */
export const OWNER_VERIFICATION_CHIME_TOKEN = "owner_verified_chime" as const;

/** Deterministic, non-secret confirmation phrases emitted ONLY on `owner_unlocked`. */
export const OWNER_VERIFICATION_SPOKEN_PHRASES: Readonly<Record<VoiceLocale, string>> =
  Object.freeze({
    en: "Owner mode verified.",
    "es-ES": "Modo propietario verificado.",
    "it-IT": "Identità della proprietaria verificata.",
  });

export type PhoneAuthUnlockMethod = "passphrase" | "enrolled_device";

/**
 * Unmistakable non-secret verification cue exposed ONLY after `owner_unlocked`.
 * NEVER exposed while `owner_locked` or `external_public`.
 */
export type PhoneVerificationCue = Readonly<{
  chimeToken: typeof OWNER_VERIFICATION_CHIME_TOKEN;
  spokenPhraseByLocale: Readonly<Record<VoiceLocale, string>>;
  unlockMethod: PhoneAuthUnlockMethod;
  enrolledDeviceId?: string;
}>;

export function buildPhoneVerificationCue(
  unlockMethod: PhoneAuthUnlockMethod,
  enrolledDeviceId?: string,
): PhoneVerificationCue {
  return Object.freeze({
    chimeToken: OWNER_VERIFICATION_CHIME_TOKEN,
    spokenPhraseByLocale: OWNER_VERIFICATION_SPOKEN_PHRASES,
    unlockMethod,
    ...(unlockMethod === "enrolled_device" && enrolledDeviceId ? { enrolledDeviceId } : {}),
  });
}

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
  | "own_call"
  | "owner_number"
  | "owner_test_bypass"
  | "passphrase_not_configured"
  | "owner_auth_cooldown"
  | "owner_passphrase_required";

export type PhoneLockoutReason = "max_attempts" | "timeout" | "cooldown";

export type PhoneAuthUpgradeEvent = Readonly<{
  callId: string;
  fromAuthState: "owner_locked";
  toAuthState: "owner_unlocked";
  fromTrustTier: "external_phone";
  toTrustTier: "owner";
  attemptsUsed: number;
  unlockMethod: PhoneAuthUnlockMethod;
  enrolledDeviceId?: string;
  verificationCue: PhoneVerificationCue;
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
  /** The owner's setting. Unless it is on, an enrolled number is the owner from the first word. */
  askOwnerPassphrase?: boolean;
  /** Overseer rang its own line from a phone of the owner's, so nobody on it is the owner. */
  isOwnCall?: boolean;
  verifier?: PassphraseVerifier;
  /** Optional cross-call rolling failed-attempt throttle and cooldown manager. */
  throttle?: PhoneAuthThrottle;
  /** Optional challenge-bound enrolled-device unlock coordinator. */
  enrolledDeviceUnlock?: PhoneEnrolledDeviceUnlockCoordinator;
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
  /** Fired whenever the stored passphrase could not be used for a check. */
  onCheckFailed?: (error: unknown) => void;
};

export type PhoneUtteranceAuthResult =
  | {
      outcome: "unlocked";
      /** The whole turn stays private. Tell the owner if other words went with the passphrase. */
      discardedWords?: true;
      authState: "owner_unlocked";
      trustTier: "owner";
      lockedOut: false;
      attemptsUsed: number;
      remainingAttempts: number;
      sanitizedText: string;
      excludeFromHindsight: true;
      unlockMethod: "passphrase";
      verificationCue: PhoneVerificationCue;
      upgradeEvent: PhoneAuthUpgradeEvent;
    }
  | {
      /** `unchecked`: the passphrase could not be compared, so nothing was attempted. */
      outcome: "failed" | "unchecked";
      /** The last turn can include the passphrase and other words as the call closes. */
      discardedWords?: true;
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

export type PhoneEnrolledDeviceUnlockResult =
  | {
      outcome: "unlocked";
      authState: "owner_unlocked";
      trustTier: "owner";
      lockedOut: false;
      unlockMethod: "enrolled_device";
      enrolledDeviceId: string;
      verificationCue: PhoneVerificationCue;
      upgradeEvent: PhoneAuthUpgradeEvent;
    }
  | {
      outcome: "already_unlocked";
      authState: "owner_unlocked";
      trustTier: "owner";
      lockedOut: false;
      verificationCue: PhoneVerificationCue;
    }
  | {
      outcome: "locked_out";
      lockoutReason: PhoneLockoutReason;
      authState: "owner_locked";
      trustTier: "external_phone";
      lockedOut: true;
    }
  | {
      outcome: "not_applicable";
      reason: "external_public" | "enrolled_device_unlock_not_configured";
      authState: "external_public" | "owner_locked";
      trustTier: "external_phone";
      lockedOut: boolean;
    }
  | {
      outcome: "rejected";
      reason: EnrolledDeviceUnlockRejectionReason;
      authState: "owner_locked";
      trustTier: "external_phone";
      lockedOut: boolean;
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
  unlockMethod?: PhoneAuthUnlockMethod;
  verificationCue?: PhoneVerificationCue;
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

/** Checks whether a caller ID matches an enrolled owner number. */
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

/** The same checks, and `report` hears of each one that failed. */
const reporting = (
  verifier: PassphraseVerifier,
  report: (error: unknown) => void,
): PassphraseVerifier => {
  const reported = async <T>(check: Promise<T>) => {
    try {
      return await check;
    } catch (error) {
      report(error);
      throw error;
    }
  };
  return {
    hasPassphrase: () => reported(verifier.hasPassphrase()),
    verifySpokenUtterance: (text) => reported(verifier.verifySpokenUtterance(text)),
    scrubPassphrase: (text) => reported(verifier.scrubPassphrase(text)),
  };
};

/**
 * Per-call telephony trust and spoken-passphrase gate.
 *
 * Inbound call routing:
 * 1. Non-owner caller ID -> `external_public` / `external_phone`.
 * 2. Enrolled owner caller ID + `ownerNumberTestBypass: true` -> `external_public` / `external_phone`.
 * 3. Overseer calling its own line from the owner's phone -> `external_public` / `external_phone`.
 * 4. Enrolled owner caller ID, unless `askOwnerPassphrase` -> `owner_unlocked` / `owner`. A caller ID
 *    can be faked. The owner knows and decided that their number is enough.
 * 5. Enrolled owner caller ID + `askOwnerPassphrase: true`:
 *    - No passphrase configured -> fail closed to `external_public` / `external_phone`.
 *    - Passphrase configured -> `owner_locked` / `external_phone` (ZERO private tools/data) until
 *      verified within `maxAttempts` (default 3) and `verificationWindowMs` (default 60_000ms).
 */
export class PhoneTrustGate {
  readonly callId: string;
  readonly routeReason: PhoneTrustRouteReason;
  readonly #normalizedCallerId: string | undefined;
  readonly #verifier: PassphraseVerifier | undefined;
  readonly #throttle: PhoneAuthThrottle | undefined;
  readonly #enrolledDeviceUnlock: PhoneEnrolledDeviceUnlockCoordinator | undefined;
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
  #unlockMethod: PhoneAuthUnlockMethod | undefined;
  #verificationCue: PhoneVerificationCue | undefined;
  #ended = false;
  #unlockingUtteranceNormalized: string | undefined;
  #serial: Promise<unknown> = Promise.resolve();

  private constructor(params: {
    callId: string;
    normalizedCallerId: string | undefined;
    authState: PhoneAuthState;
    routeReason: PhoneTrustRouteReason;
    verifier: PassphraseVerifier | undefined;
    throttle: PhoneAuthThrottle | undefined;
    enrolledDeviceUnlock: PhoneEnrolledDeviceUnlockCoordinator | undefined;
    maxAttempts: number;
    verificationWindowMs: number;
    startedAtMs: number;
    elapsedClock: () => number;
    wallClock: () => number;
    onAuthUpgrade: ((event: PhoneAuthUpgradeEvent) => void) | undefined;
    onLockout: ((event: PhoneAuthLockoutEvent) => void) | undefined;
  }) {
    this.callId = params.callId;
    this.#normalizedCallerId = params.normalizedCallerId;
    this.#authState = params.authState;
    this.#trustTier = trustTierForPhoneAuthState(params.authState);
    this.routeReason = params.routeReason;
    this.#verifier = params.verifier;
    this.#throttle = params.throttle;
    this.#enrolledDeviceUnlock = params.enrolledDeviceUnlock;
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
    const normalizedCallerId = normalizeE164PhoneNumber(config.callerId);
    const callerMatchesOwner = isEnrolledOwnerNumber(config.callerId, config.ownerPhoneNumbers);
    const { onCheckFailed } = config;
    const verifier =
      config.verifier && onCheckFailed
        ? reporting(config.verifier, onCheckFailed)
        : config.verifier;

    let authState: PhoneAuthState = "external_public";
    let routeReason: PhoneTrustRouteReason = "external_caller";

    if (callerMatchesOwner) {
      if (config.ownerNumberTestBypass === true) {
        authState = "external_public";
        routeReason = "owner_test_bypass";
      } else if (config.isOwnCall) {
        routeReason = "own_call";
      } else if (!config.askOwnerPassphrase) {
        authState = "owner_unlocked";
        routeReason = "owner_number";
      } else {
        const hasPassphrase = verifier ? await verifier.hasPassphrase().catch(() => false) : false;
        if (!hasPassphrase) {
          // Fail closed: caller ID alone can NEVER unlock owner mode.
          authState = "external_public";
          routeReason = "passphrase_not_configured";
        } else if (
          config.throttle?.checkStatus(normalizedCallerId, {
            callId: config.callId,
            emitAlert: true,
          }).inCooldown
        ) {
          // Fail closed silently to external_public without leaking cooldown state to the caller.
          authState = "external_public";
          routeReason = "owner_auth_cooldown";
        } else {
          authState = "owner_locked";
          routeReason = "owner_passphrase_required";
        }
      }
    }

    const gate = new PhoneTrustGate({
      callId: config.callId,
      normalizedCallerId,
      authState,
      routeReason,
      verifier,
      throttle: config.throttle,
      enrolledDeviceUnlock: config.enrolledDeviceUnlock,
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
    if (this.#authState !== "owner_locked" || this.#lockedOut || this.#ended) return 0;
    return Math.max(0, this.#maxAttempts - this.#attemptsUsed);
  }

  /** Exposed ONLY after transitioning to `owner_unlocked`; always `undefined` while locked or public. */
  get verificationCue(): PhoneVerificationCue | undefined {
    this.#checkTimeoutLockout();
    return this.#authState === "owner_unlocked" ? this.#verificationCue : undefined;
  }

  get ended(): boolean {
    return this.#ended;
  }

  /** Marks the call ended and revokes any outstanding enrolled-device unlock challenges. */
  markCallEnded(): void {
    this.#ended = true;
    this.#enrolledDeviceUnlock?.revokeCall(this.callId);
  }

  /**
   * Issues a call-bound single-use challenge for an enrolled owner device, clamped to this call's
   * remaining verification window. Returns `undefined` unless the call is actively `owner_locked`.
   */
  issueEnrolledDeviceUnlockChallenge(
    enrolledDeviceId: string,
  ): EnrolledDeviceUnlockChallenge | undefined {
    if (
      !this.#enrolledDeviceUnlock ||
      this.#ended ||
      this.#authState !== "owner_locked" ||
      this.#checkTimeoutLockout() ||
      this.#lockedOut
    ) {
      return undefined;
    }
    if (
      this.#throttle?.checkStatus(this.#normalizedCallerId, {
        callId: this.callId,
        emitAlert: true,
      }).inCooldown
    ) {
      this.#enterLockout("cooldown");
      return undefined;
    }
    const elapsedMs = this.#elapsedClock() - this.#startedAtMs;
    const remainingWindowMs = Math.max(1, Math.ceil(this.#verificationWindowMs - elapsedMs));
    return this.#enrolledDeviceUnlock.issueChallenge({
      callId: this.callId,
      enrolledDeviceId,
      ttlMs: remainingWindowMs,
    });
  }

  /**
   * Evaluates a spoken caller utterance against the active auth state and returns scrubbed text.
   * The passphrase only unlocks while `isCurrent`: a check can outlast the call that it was said on,
   * and the next call may keep this gate. A wrong guess counts either way.
   */
  handleCallerUtterance(
    utterance: string,
    isCurrent?: () => boolean,
  ): Promise<PhoneUtteranceAuthResult> {
    const run = this.#serial.then(() => this.#processUtterance(utterance, isCurrent));
    this.#serial = run.catch(() => undefined);
    return run;
  }

  /**
   * Unlocks an active `owner_locked` call using a challenge-bound approval from an authenticated
   * enrolled owner device. Serialized on the exact same mutex queue as spoken passphrase attempts
   * so passphrase and device unlock can NEVER race or double-unlock.
   */
  unlockViaEnrolledDevice(
    approval: EnrolledDeviceUnlockApproval,
    isCurrent?: () => boolean,
  ): Promise<PhoneEnrolledDeviceUnlockResult> {
    const run = this.#serial.then(() => this.#processEnrolledDeviceUnlock(approval, isCurrent));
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
      ...(this.#authState === "owner_unlocked" && this.#unlockMethod
        ? { unlockMethod: this.#unlockMethod }
        : {}),
      ...(this.#authState === "owner_unlocked" && this.#verificationCue
        ? { verificationCue: this.#verificationCue }
        : {}),
    };
  }

  /** Nothing was opened, and no attempt was used. */
  #stillLocked(outcome: "failed" | "unchecked", discardedWords = false): PhoneUtteranceAuthResult {
    return {
      outcome,
      ...(discardedWords && { discardedWords: true }),
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: false,
      attemptsUsed: this.#attemptsUsed,
      remainingAttempts: this.remainingAttempts,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    };
  }

  async #processUtterance(
    utterance: string,
    isCurrent?: () => boolean,
  ): Promise<PhoneUtteranceAuthResult> {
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
    const runLockedVerification = async (): Promise<PhoneUtteranceAuthResult> => {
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

      if (this.#ended) {
        const sanitizedText = await sanitizePhoneTranscriptText(
          utterance,
          this.#verifier,
          "owner_locked",
        );
        return {
          outcome: "locked_out",
          lockoutReason: this.#lockoutReason ?? "timeout",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: true,
          attemptsUsed: this.#attemptsUsed,
          remainingAttempts: 0,
          sanitizedText,
          excludeFromHindsight: true,
        };
      }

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

      if (
        this.#throttle?.checkStatus(this.#normalizedCallerId, {
          callId: this.callId,
          emitAlert: true,
        }).inCooldown
      ) {
        this.#enterLockout("cooldown");
        const sanitizedText = await sanitizePhoneTranscriptText(
          utterance,
          this.#verifier,
          "owner_locked",
        );
        return {
          outcome: "locked_out",
          lockoutReason: "cooldown",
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

      let verified = false;
      try {
        verified = (await this.#verifier?.verifySpokenUtterance(utterance)) === true;
      } catch {
        // The time to say it can have run out meanwhile.
        if (this.#ended || this.#checkTimeoutLockout() || this.#lockedOut)
          return {
            outcome: "locked_out",
            lockoutReason: this.#lockoutReason ?? "timeout",
            authState: "owner_locked",
            trustTier: "external_phone",
            lockedOut: true,
            attemptsUsed: this.#attemptsUsed,
            remainingAttempts: 0,
            sanitizedText: REDACTED_PASSPHRASE_MARKER,
            excludeFromHindsight: true,
          };
        return this.#stillLocked("unchecked");
      }

      if (verified) {
        // Re-check call lifetime, verification window, and cross-call cooldown before scrubbing.
        if (this.#ended || this.#checkTimeoutLockout() || this.#lockedOut) {
          const sanitizedText = await sanitizePhoneTranscriptText(
            utterance,
            this.#verifier,
            "owner_locked",
          );
          return {
            outcome: "locked_out",
            lockoutReason: this.#lockoutReason ?? "timeout",
            authState: "owner_locked",
            trustTier: "external_phone",
            lockedOut: true,
            attemptsUsed: this.#attemptsUsed,
            remainingAttempts: 0,
            sanitizedText,
            excludeFromHindsight: true,
          };
        }

        if (
          this.#throttle?.checkStatus(this.#normalizedCallerId, {
            callId: this.callId,
            emitAlert: true,
          }).inCooldown
        ) {
          this.#enterLockout("cooldown");
          const sanitizedText = await sanitizePhoneTranscriptText(
            utterance,
            this.#verifier,
            "owner_locked",
          );
          return {
            outcome: "locked_out",
            lockoutReason: "cooldown",
            authState: "owner_locked",
            trustTier: "external_phone",
            lockedOut: true,
            attemptsUsed: this.#attemptsUsed,
            remainingAttempts: 0,
            sanitizedText,
            excludeFromHindsight: true,
          };
        }

        // Extract only the matched passphrase fragment via scrubPassphrase so global redaction
        // scrubs casing variants without registering arbitrary surrounding prose.
        let registeredFragment = false;
        let discardedWords = false;
        if (this.#verifier) {
          try {
            const scrubbed = await this.#verifier.scrubPassphrase(utterance);
            if (typeof scrubbed === "string" && scrubbed !== utterance) {
              discardedWords =
                scrubbed.includes(REDACTED_PASSPHRASE_MARKER) &&
                normalizeSpokenTokens(scrubbed.replaceAll(REDACTED_PASSPHRASE_MARKER, " ")).length >
                  0;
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

        // Re-check call lifetime, timeout, and cooldown AGAIN after async scrubPassphrase before unlocking.
        if (this.#ended || this.#checkTimeoutLockout() || this.#lockedOut) {
          return {
            outcome: "locked_out",
            lockoutReason: this.#lockoutReason ?? "timeout",
            authState: "owner_locked",
            trustTier: "external_phone",
            lockedOut: true,
            attemptsUsed: this.#attemptsUsed,
            remainingAttempts: 0,
            sanitizedText: REDACTED_PASSPHRASE_MARKER,
            excludeFromHindsight: true,
          };
        }

        if (
          this.#throttle?.checkStatus(this.#normalizedCallerId, {
            callId: this.callId,
            emitAlert: true,
          }).inCooldown
        ) {
          this.#enterLockout("cooldown");
          return {
            outcome: "locked_out",
            lockoutReason: "cooldown",
            authState: "owner_locked",
            trustTier: "external_phone",
            lockedOut: true,
            attemptsUsed: this.#attemptsUsed,
            remainingAttempts: 0,
            sanitizedText: REDACTED_PASSPHRASE_MARKER,
            excludeFromHindsight: true,
          };
        }

        if (isCurrent && !isCurrent()) return this.#stillLocked("failed", discardedWords);

        this.#unlockingUtteranceNormalized = utterance.trim().toLowerCase();
        const { upgradeEvent, verificationCue } = this.#completeUnlock("passphrase");
        return {
          outcome: "unlocked",
          ...(discardedWords && { discardedWords: true }),
          authState: "owner_unlocked",
          trustTier: "owner",
          lockedOut: false,
          attemptsUsed: this.#attemptsUsed,
          remainingAttempts: 0,
          sanitizedText: REDACTED_PASSPHRASE_MARKER,
          excludeFromHindsight: true,
          unlockMethod: "passphrase",
          verificationCue,
          upgradeEvent,
        };
      }

      // Always record failed guesses in the cross-call throttle even if the call timed out or ended
      // mid-await, so late or hung-up wrong guesses can never evade the rolling throttle budget.
      this.#attemptsUsed += 1;
      const throttleDecision = this.#throttle?.recordFailedAttempt(
        this.#normalizedCallerId,
        this.callId,
      );
      const sanitizedText = await sanitizePhoneTranscriptText(
        utterance,
        this.#verifier,
        "owner_locked",
      );

      if (throttleDecision?.cooldownTriggered || throttleDecision?.inCooldown) {
        this.#enterLockout("cooldown");
        return {
          outcome: "locked_out",
          lockoutReason: this.#lockoutReason ?? "cooldown",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: true,
          attemptsUsed: this.#attemptsUsed,
          remainingAttempts: 0,
          sanitizedText,
          excludeFromHindsight: true,
        };
      }

      if (this.#ended || this.#checkTimeoutLockout() || this.#lockedOut) {
        return {
          outcome: "locked_out",
          lockoutReason: this.#lockoutReason ?? "timeout",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: true,
          attemptsUsed: this.#attemptsUsed,
          remainingAttempts: 0,
          sanitizedText,
          excludeFromHindsight: true,
        };
      }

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
    };

    return this.#throttle
      ? this.#throttle.serializeAttempt(runLockedVerification)
      : runLockedVerification();
  }

  async #processEnrolledDeviceUnlock(
    approval: EnrolledDeviceUnlockApproval,
    isCurrent?: () => boolean,
  ): Promise<PhoneEnrolledDeviceUnlockResult> {
    const runUnlock = async (): Promise<PhoneEnrolledDeviceUnlockResult> => {
      if (this.#authState === "owner_unlocked") {
        return {
          outcome: "already_unlocked",
          authState: "owner_unlocked",
          trustTier: "owner",
          lockedOut: false,
          verificationCue:
            this.#verificationCue ?? buildPhoneVerificationCue(this.#unlockMethod ?? "passphrase"),
        };
      }

      if (this.#authState === "external_public") {
        return {
          outcome: "not_applicable",
          reason: "external_public",
          authState: "external_public",
          trustTier: "external_phone",
          lockedOut: false,
        };
      }

      if (this.#ended) {
        return {
          outcome: "rejected",
          reason: "call_ended",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: this.#lockedOut,
        };
      }

      if (!this.#enrolledDeviceUnlock) {
        return {
          outcome: "not_applicable",
          reason: "enrolled_device_unlock_not_configured",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: this.#lockedOut,
        };
      }

      if (this.#checkTimeoutLockout() || this.#lockedOut) {
        return {
          outcome: "locked_out",
          lockoutReason: this.#lockoutReason ?? "max_attempts",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: true,
        };
      }

      if (
        this.#throttle?.checkStatus(this.#normalizedCallerId, {
          callId: this.callId,
          emitAlert: true,
        }).inCooldown
      ) {
        this.#enterLockout("cooldown");
        return {
          outcome: "locked_out",
          lockoutReason: "cooldown",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: true,
        };
      }

      const submittedCallId = typeof approval.callId === "string" ? approval.callId.trim() : "";
      if (!submittedCallId || !constantTimeEquals(submittedCallId, this.callId)) {
        return {
          outcome: "rejected",
          reason: "call_id_mismatch",
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: false,
        };
      }

      const check = this.#enrolledDeviceUnlock.verifyAndConsume(
        isCurrent && !isCurrent() ? { ...approval, deviceAuthenticated: false } : approval,
      );
      if (!check.ok) {
        return {
          outcome: "rejected",
          reason: check.reason,
          authState: "owner_locked",
          trustTier: "external_phone",
          lockedOut: this.#lockedOut,
        };
      }

      const enrolledDeviceId = check.challenge.enrolledDeviceId;
      const { upgradeEvent, verificationCue } = this.#completeUnlock(
        "enrolled_device",
        enrolledDeviceId,
      );
      return {
        outcome: "unlocked",
        authState: "owner_unlocked",
        trustTier: "owner",
        lockedOut: false,
        unlockMethod: "enrolled_device",
        enrolledDeviceId,
        verificationCue,
        upgradeEvent,
      };
    };

    return this.#throttle ? this.#throttle.serializeAttempt(runUnlock) : runUnlock();
  }

  #completeUnlock(
    unlockMethod: PhoneAuthUnlockMethod,
    enrolledDeviceId?: string,
  ): { upgradeEvent: PhoneAuthUpgradeEvent; verificationCue: PhoneVerificationCue } {
    const verificationCue = buildPhoneVerificationCue(unlockMethod, enrolledDeviceId);
    this.#authState = "owner_unlocked";
    this.#trustTier = "owner";
    this.#unlockMethod = unlockMethod;
    this.#verificationCue = verificationCue;
    this.#throttle?.recordUnlockSuccess(this.#normalizedCallerId);
    this.#enrolledDeviceUnlock?.revokeCall(this.callId);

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
      unlockMethod,
      ...(unlockMethod === "enrolled_device" && enrolledDeviceId ? { enrolledDeviceId } : {}),
      verificationCue,
      upgradedAt,
    };
    note("phone.trust.unlocked", {
      callId: this.callId,
      attemptsUsed: this.#attemptsUsed,
      unlockMethod,
      ...(unlockMethod === "enrolled_device" && enrolledDeviceId ? { enrolledDeviceId } : {}),
      chimeToken: verificationCue.chimeToken,
    });
    try {
      this.#onAuthUpgrade?.(upgradeEvent);
    } catch {
      // Listener failures must not revert or leak passphrase verification state.
    }
    return { upgradeEvent, verificationCue };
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
    this.#enrolledDeviceUnlock?.revokeCall(this.callId);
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
