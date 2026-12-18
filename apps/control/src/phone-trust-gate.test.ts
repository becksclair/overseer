import { afterEach, describe, expect, test } from "bun:test";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight } from "./hindsight-daemon.ts";
import { HindsightLiveQueue } from "./hindsight-live.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { clearRuntimeSecrets, sanitize } from "./diagnostic-sanitize.ts";
import {
  DEFAULT_PASSPHRASE_MAX_ATTEMPTS,
  DEFAULT_PASSPHRASE_WINDOW_MS,
  PhoneTrustGate,
  createPhoneTrustGate,
  isEnrolledOwnerNumber,
  normalizeE164PhoneNumber,
  redactLockedPhoneTranscriptSync,
  sanitizePhoneTranscriptText,
  shouldExcludePhoneTurnFromHindsight,
  type PassphraseVerifier,
  type PhoneAuthLockoutEvent,
  type PhoneAuthUpgradeEvent,
} from "./phone-trust-gate.ts";
import { Ledger } from "./ledger.ts";

const OWNER_NUMBER = "+34669910242";
const OWNER_NUMBER_FORMATTED = "+34 669 910 242";
const PASSPHRASE = "Correct Horse Battery Staple 42";
const START_MS = Date.parse("2026-12-18T10:00:00.000Z");

const syntheticHindsightTransport: CollectiveFetch = async (url) => {
  if (url.endsWith("/identity")) {
    return Response.json({
      role: "capture",
      peer_id: "kate-dev",
      scope: "development",
      bank_id: "synthetic",
      private_only: true,
    });
  }
  return Response.json({
    bank_id: "synthetic",
    operation_id: crypto.randomUUID(),
    document_ids: [],
  });
};

type VerifierOptions = {
  passphrase?: string;
  configured?: boolean;
  onVerify?: (text: string) => Promise<void> | void;
  onScrub?: (text: string) => Promise<void> | void;
  scrubThrows?: boolean;
  scrubReturnsNonString?: boolean;
};

function makeVerifier(options: VerifierOptions = {}) {
  const passphrase = options.passphrase ?? PASSPHRASE;
  const configured = options.configured ?? true;
  const verifiedTexts: string[] = [];
  const scrubbedTexts: string[] = [];
  let hasPassphraseCalls = 0;
  let scrubCalls = 0;
  const verifier: PassphraseVerifier = {
    async hasPassphrase() {
      hasPassphraseCalls += 1;
      return configured;
    },
    async verifySpokenUtterance(text) {
      verifiedTexts.push(text);
      if (options.onVerify) await options.onVerify(text);
      return text.trim() === passphrase;
    },
    async scrubPassphrase(text) {
      scrubbedTexts.push(text);
      scrubCalls += 1;
      if (options.onScrub) await options.onScrub(text);
      if (options.scrubThrows) throw new Error("scrubber exploded");
      if (options.scrubReturnsNonString) return 42 as unknown as string;
      return text.replaceAll(passphrase, REDACTED_PASSPHRASE_MARKER);
    },
  };
  return {
    verifier,
    verifiedTexts,
    scrubbedTexts,
    get hasPassphraseCalls() {
      return hasPassphraseCalls;
    },
    get scrubCalls() {
      return scrubCalls;
    },
  };
}

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("phone trust gate", () => {
  afterEach(() => {
    clearRuntimeSecrets();
  });

  test("defaults and input validation", async () => {
    expect(DEFAULT_PASSPHRASE_MAX_ATTEMPTS).toBe(3);
    expect(DEFAULT_PASSPHRASE_WINDOW_MS).toBe(60_000);
    await expect(
      createPhoneTrustGate({
        callId: "c1",
        ownerPhoneNumbers: [OWNER_NUMBER],
        maxAttempts: 0,
      }),
    ).rejects.toThrow("maxAttempts must be a positive integer");
    await expect(
      createPhoneTrustGate({
        callId: "c1",
        ownerPhoneNumbers: [OWNER_NUMBER],
        verificationWindowMs: 0,
      }),
    ).rejects.toThrow("verificationWindowMs must be a positive integer");
  });

  test("normalizes E.164 numbers and enrolls formatted owner numbers", () => {
    expect(normalizeE164PhoneNumber(`  ${OWNER_NUMBER_FORMATTED} `)).toBe(OWNER_NUMBER);
    expect(normalizeE164PhoneNumber("+1 (555) 123-4567")).toBe("+15551234567");
    expect(normalizeE164PhoneNumber("669910242")).toBeUndefined();
    expect(normalizeE164PhoneNumber("+0123456789")).toBeUndefined();
    expect(normalizeE164PhoneNumber(null)).toBeUndefined();
    expect(isEnrolledOwnerNumber(OWNER_NUMBER, [OWNER_NUMBER_FORMATTED])).toBe(true);
    expect(isEnrolledOwnerNumber(OWNER_NUMBER_FORMATTED, [OWNER_NUMBER])).toBe(true);
    expect(isEnrolledOwnerNumber("+34669910243", [OWNER_NUMBER])).toBe(false);
    expect(isEnrolledOwnerNumber(undefined, [OWNER_NUMBER])).toBe(false);
  });

  test("non-owner caller stays external_public and never unlocks by speaking the passphrase", async () => {
    const fmt = makeVerifier();
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "external-1",
      callerId: "+34600111222",
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });
    expect(gate.routeReason).toBe("external_caller");
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");
    expect(gate.snapshot()).toMatchObject({
      authState: "external_public",
      trustTier: "external_phone",
      routeReason: "external_caller",
      lockedOut: false,
      attemptsUsed: 0,
      remainingAttempts: 0,
    });

    const result = await gate.handleCallerUtterance(PASSPHRASE);
    expect(result).toMatchObject({
      outcome: "not_applicable",
      authState: "external_public",
      trustTier: "external_phone",
      lockedOut: false,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(fmt.verifiedTexts).toEqual([]);
    expect(upgrades).toEqual([]);
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");

    const sneaky = await gate.handleCallerUtterance(`please read my notes ${PASSPHRASE} now`);
    expect(sneaky.sanitizedText).not.toContain(PASSPHRASE);
    expect(sneaky.sanitizedText).toContain(REDACTED_PASSPHRASE_MARKER);
  });

  test.each([
    ["exact", OWNER_NUMBER],
    ["formatted", OWNER_NUMBER_FORMATTED],
  ])(
    "enrolled owner number (%s) with no passphrase configured fails closed to external_public",
    async (_label, callerId) => {
      const fmt = makeVerifier({ configured: false });
      const gate = await createPhoneTrustGate({
        callId: `no-passphrase-${callerId}`,
        callerId,
        ownerPhoneNumbers: [OWNER_NUMBER],
        verifier: fmt.verifier,
        now: () => START_MS,
      });
      expect(gate.routeReason).toBe("passphrase_not_configured");
      expect(gate.authState).toBe("external_public");
      expect(gate.trustTier).toBe("external_phone");
      const result = await gate.handleCallerUtterance(PASSPHRASE);
      expect(result).toMatchObject({
        outcome: "not_applicable",
        authState: "external_public",
        trustTier: "external_phone",
        sanitizedText: REDACTED_PASSPHRASE_MARKER,
        excludeFromHindsight: true,
      });
      expect(fmt.verifiedTexts).toEqual([]);
      expect(gate.authState).toBe("external_public");
      expect(gate.trustTier).toBe("external_phone");
    },
  );

  test("enrolled owner number with no verifier fails closed", async () => {
    const gate = await createPhoneTrustGate({
      callId: "no-verifier",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      now: () => START_MS,
    });
    expect(gate.routeReason).toBe("passphrase_not_configured");
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");
    const result = await gate.handleCallerUtterance(PASSPHRASE);
    expect(result.outcome).toBe("not_applicable");
    expect(result.trustTier).toBe("external_phone");
  });

  test("hasPassphrase failure fails closed", async () => {
    const verifier: PassphraseVerifier = {
      hasPassphrase: async () => {
        throw new Error("store unreadable");
      },
      verifySpokenUtterance: async () => true,
      scrubPassphrase: async (text) => text,
    };
    const gate = await createPhoneTrustGate({
      callId: "has-fail",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier,
      now: () => START_MS,
    });
    expect(gate.routeReason).toBe("passphrase_not_configured");
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");
  });

  test("ownerNumberTestBypass forces external_public even when speaking the passphrase", async () => {
    const fmt = makeVerifier();
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "roleplay",
      callerId: OWNER_NUMBER_FORMATTED,
      ownerPhoneNumbers: [OWNER_NUMBER],
      ownerNumberTestBypass: true,
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });
    expect(gate.routeReason).toBe("owner_test_bypass");
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");
    expect(fmt.hasPassphraseCalls).toBe(0);
    const result = await gate.handleCallerUtterance(PASSPHRASE);
    expect(result).toMatchObject({
      outcome: "not_applicable",
      authState: "external_public",
      trustTier: "external_phone",
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(fmt.verifiedTexts).toEqual([]);
    expect(upgrades).toEqual([]);
    expect(gate.authState).toBe("external_public");
    expect(gate.lockedOut).toBe(false);
  });

  test("spoofed owner number starts owner_locked and stays locked without a valid passphrase", async () => {
    const fmt = makeVerifier();
    const gate = await createPhoneTrustGate({
      callId: "spoofed-owner",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    expect(gate.routeReason).toBe("owner_passphrase_required");
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
    expect(gate.remainingAttempts).toBe(3);
    expect(gate.policyContext()).toEqual({
      authState: "owner_locked",
      trustTier: "external_phone",
    });

    const failed = await gate.handleCallerUtterance("not the passphrase");
    expect(failed).toMatchObject({
      outcome: "failed",
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: false,
      attemptsUsed: 1,
      remainingAttempts: 2,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
  });

  test("valid passphrase unlocks once with accurate upgrade metadata and scrubs the turn", async () => {
    const fmt = makeVerifier();
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "unlock-call",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });

    await gate.handleCallerUtterance("wrong attempt");
    const result = await gate.handleCallerUtterance(PASSPHRASE);
    expect(result).toMatchObject({
      outcome: "unlocked",
      authState: "owner_unlocked",
      trustTier: "owner",
      lockedOut: false,
      attemptsUsed: 1,
      remainingAttempts: 0,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(result.outcome).toBe("unlocked");
    if (result.outcome !== "unlocked") throw new Error("Expected unlocked outcome");
    expect(result.upgradeEvent).toEqual({
      callId: "unlock-call",
      fromAuthState: "owner_locked",
      toAuthState: "owner_unlocked",
      fromTrustTier: "external_phone",
      toTrustTier: "owner",
      attemptsUsed: 1,
      upgradedAt: new Date(START_MS).toISOString(),
    });
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]).toEqual(result.upgradeEvent);
    expect(gate.authState).toBe("owner_unlocked");
    expect(gate.trustTier).toBe("owner");
    expect(gate.policyContext({ allowOwnerEscalation: true })).toEqual({
      authState: "owner_unlocked",
      trustTier: "owner",
      allowOwnerEscalation: true,
    });

    const followUp = await gate.handleCallerUtterance("hello from the owner");
    expect(followUp).toMatchObject({
      outcome: "already_unlocked",
      authState: "owner_unlocked",
      trustTier: "owner",
      attemptsUsed: 1,
      remainingAttempts: 0,
      sanitizedText: "hello from the owner",
      excludeFromHindsight: false,
    });
    expect(upgrades).toHaveLength(1);
  });

  test("failed attempts lock out permanently after max attempts and fire onLockout once", async () => {
    const fmt = makeVerifier();
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "lockout-call",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
      onLockout: (event) => lockouts.push(event),
    });

    const first = await gate.handleCallerUtterance("wrong one");
    expect(first).toMatchObject({
      outcome: "failed",
      attemptsUsed: 1,
      remainingAttempts: 2,
      lockedOut: false,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    const second = await gate.handleCallerUtterance("wrong two");
    expect(second).toMatchObject({
      outcome: "failed",
      attemptsUsed: 2,
      remainingAttempts: 1,
      lockedOut: false,
    });
    const third = await gate.handleCallerUtterance("wrong three");
    expect(third).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "max_attempts",
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: true,
      attemptsUsed: 3,
      remainingAttempts: 0,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(lockouts).toHaveLength(1);
    expect(lockouts[0]).toMatchObject({
      callId: "lockout-call",
      reason: "max_attempts",
      attemptsUsed: 3,
      maxAttempts: 3,
      elapsedMs: 0,
      lockedOutAt: new Date(START_MS).toISOString(),
    });
    expect(gate.lockedOut).toBe(true);
    expect(gate.lockoutReason).toBe("max_attempts");
    expect(gate.snapshot()).toMatchObject({
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: true,
      lockoutReason: "max_attempts",
      attemptsUsed: 3,
      remainingAttempts: 0,
    });

    const verifyCallsBefore = fmt.verifiedTexts.length;
    const afterLockout = await gate.handleCallerUtterance(PASSPHRASE);
    expect(afterLockout).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "max_attempts",
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: true,
      attemptsUsed: 3,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(fmt.verifiedTexts).toHaveLength(verifyCallsBefore);
    expect(upgrades).toEqual([]);
    expect(lockouts).toHaveLength(1);
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
  });

  test("configured maxAttempts is respected", async () => {
    const fmt = makeVerifier();
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "two-attempts",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      maxAttempts: 2,
      now: () => START_MS,
      onLockout: (event) => lockouts.push(event),
    });
    expect((await gate.handleCallerUtterance("no")).attemptsUsed).toBe(1);
    const locked = await gate.handleCallerUtterance("still no");
    expect(locked).toMatchObject({ outcome: "locked_out", lockoutReason: "max_attempts" });
    expect(lockouts).toHaveLength(1);
    expect(lockouts[0]?.maxAttempts).toBe(2);
  });

  test("verification timeout via injectable clock permanently locks out and is idempotent", async () => {
    let now = START_MS;
    const fmt = makeVerifier();
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "timeout-call",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      verificationWindowMs: 60_000,
      now: () => now,
      onAuthUpgrade: (event) => upgrades.push(event),
      onLockout: (event) => lockouts.push(event),
    });

    now += 59_999;
    expect(gate.lockedOut).toBe(false);
    expect(gate.authState).toBe("owner_locked");
    expect(lockouts).toEqual([]);

    now += 1;
    expect(gate.lockedOut).toBe(true);
    expect(gate.lockoutReason).toBe("timeout");
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
    expect(lockouts).toHaveLength(1);
    expect(lockouts[0]).toMatchObject({
      callId: "timeout-call",
      reason: "timeout",
      attemptsUsed: 0,
      maxAttempts: 3,
      elapsedMs: 60_000,
      lockedOutAt: new Date(START_MS + 60_000).toISOString(),
    });

    // Repeated checks and a valid passphrase cannot undo or duplicate the lockout.
    expect(gate.lockedOut).toBe(true);
    expect(gate.lockoutReason).toBe("timeout");
    expect(gate.snapshot().lockoutReason).toBe("timeout");
    expect(lockouts).toHaveLength(1);
    const result = await gate.handleCallerUtterance(PASSPHRASE);
    expect(result).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "timeout",
      lockedOut: true,
      authState: "owner_locked",
      trustTier: "external_phone",
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(fmt.verifiedTexts).toEqual([]);
    expect(upgrades).toEqual([]);
    expect(lockouts).toHaveLength(1);
  });

  test("timeout while async verification is pending fails closed even if verification returns true", async () => {
    let now = START_MS;
    const pending = deferred<void>();
    const fmt = makeVerifier({ onVerify: () => pending.promise });
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "pending-timeout",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      verificationWindowMs: 60_000,
      now: () => now,
      onAuthUpgrade: (event) => upgrades.push(event),
      onLockout: (event) => lockouts.push(event),
    });

    const inFlight = gate.handleCallerUtterance(PASSPHRASE);
    await Promise.resolve();
    await Promise.resolve();
    expect(fmt.verifiedTexts).toEqual([PASSPHRASE]);
    now += 60_000;
    pending.resolve();
    const result = await inFlight;
    expect(result).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "timeout",
      lockedOut: true,
      authState: "owner_locked",
      trustTier: "external_phone",
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
      excludeFromHindsight: true,
    });
    expect(gate.lockedOut).toBe(true);
    expect(gate.lockoutReason).toBe("timeout");
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
    expect(fmt.verifiedTexts).toEqual([PASSPHRASE]);
    expect(upgrades).toEqual([]);
    expect(lockouts).toHaveLength(1);
    expect(lockouts[0]?.reason).toBe("timeout");
  });

  test("concurrent utterances are serialized without double-unlock or attempt races", async () => {
    const gates = deferred<void>();
    const fmt = makeVerifier({
      onVerify: async (text) => {
        if (text === PASSPHRASE) await gates.promise;
      },
    });
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "concurrent-unlock",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });

    const first = gate.handleCallerUtterance(PASSPHRASE);
    const second = gate.handleCallerUtterance(PASSPHRASE);
    const third = gate.handleCallerUtterance("another utterance after unlock");
    gates.resolve();
    const results = await Promise.all([first, second, third]);
    expect(results.map((result) => result.outcome)).toEqual([
      "unlocked",
      "already_unlocked",
      "already_unlocked",
    ]);
    expect(results[1]).toMatchObject({
      authState: "owner_unlocked",
      trustTier: "owner",
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(results[2]).toMatchObject({
      authState: "owner_unlocked",
      trustTier: "owner",
      sanitizedText: "another utterance after unlock",
    });
    expect(upgrades).toHaveLength(1);
    expect(fmt.verifiedTexts).toHaveLength(1);
    expect(gate.attemptsUsed).toBe(0);
  });

  test("concurrent wrong attempts serialize and lock out without extra verifier calls", async () => {
    const release = deferred<void>();
    let calls = 0;
    const fmt = makeVerifier({
      onVerify: async () => {
        calls += 1;
        if (calls === 1) await release.promise;
      },
    });
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "concurrent-fail",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onLockout: (event) => lockouts.push(event),
    });

    const attempts = [
      gate.handleCallerUtterance("wrong 1"),
      gate.handleCallerUtterance("wrong 2"),
      gate.handleCallerUtterance("wrong 3"),
      gate.handleCallerUtterance("wrong 4"),
      gate.handleCallerUtterance(PASSPHRASE),
    ];
    release.resolve();
    const results = await Promise.all(attempts);
    expect(results.map((result) => result.outcome)).toEqual([
      "failed",
      "failed",
      "locked_out",
      "locked_out",
      "locked_out",
    ]);
    expect(results.map((result) => result.attemptsUsed)).toEqual([1, 2, 3, 3, 3]);
    expect(results[2]).toMatchObject({ lockoutReason: "max_attempts", lockedOut: true });
    expect(fmt.verifiedTexts).toEqual(["wrong 1", "wrong 2", "wrong 3"]);
    expect(lockouts).toHaveLength(1);
    expect(gate.lockedOut).toBe(true);
    expect(gate.attemptsUsed).toBe(3);
  });

  test("empty and whitespace utterances in owner_locked do not burn attempts or unlock", async () => {
    const fmt = makeVerifier();
    const gate = await createPhoneTrustGate({
      callId: "empty",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    for (const empty of ["", "   ", "\n\t  "]) {
      const result = await gate.handleCallerUtterance(empty);
      expect(result).toMatchObject({
        outcome: "empty",
        authState: "owner_locked",
        trustTier: "external_phone",
        lockedOut: false,
        attemptsUsed: 0,
        remainingAttempts: 3,
        sanitizedText: "",
        excludeFromHindsight: true,
      });
    }
    expect(fmt.verifiedTexts).toEqual([]);
    expect(gate.authState).toBe("owner_locked");
    const unlocked = await gate.handleCallerUtterance(PASSPHRASE);
    expect(unlocked.outcome).toBe("unlocked");
  });

  test("sanitizePhoneTranscriptText always redacts non-empty text in owner_locked", async () => {
    const fmt = makeVerifier();
    for (const text of ["x", "partial guess", PASSPHRASE, "  leading space", "\u202Eevil"]) {
      expect(await sanitizePhoneTranscriptText(text, fmt.verifier, "owner_locked")).toBe(
        REDACTED_PASSPHRASE_MARKER,
      );
    }
    expect(await sanitizePhoneTranscriptText("", fmt.verifier, "owner_locked")).toBe("");
    expect(await sanitizePhoneTranscriptText("   \n", fmt.verifier, "owner_locked")).toBe("");
    expect(fmt.scrubCalls).toBe(0);
    expect(redactLockedPhoneTranscriptSync("wrong", "owner_locked")).toBe(
      REDACTED_PASSPHRASE_MARKER,
    );
    expect(redactLockedPhoneTranscriptSync("  ", "owner_locked")).toBe("");
    expect(redactLockedPhoneTranscriptSync("owner text", "owner_unlocked")).toBe("owner text");
  });

  test("owner_unlocked and external_public delegate scrubbing and fail closed on errors", async () => {
    const fmt = makeVerifier();
    expect(
      await sanitizePhoneTranscriptText(`say ${PASSPHRASE}`, fmt.verifier, "owner_unlocked"),
    ).toBe(`say ${REDACTED_PASSPHRASE_MARKER}`);
    expect(
      await sanitizePhoneTranscriptText(`say ${PASSPHRASE}`, fmt.verifier, "external_public"),
    ).toBe(`say ${REDACTED_PASSPHRASE_MARKER}`);
    expect(fmt.scrubbedTexts).toHaveLength(2);

    expect(await sanitizePhoneTranscriptText("  ", fmt.verifier, "external_public")).toBe("");
    expect(fmt.scrubbedTexts).toHaveLength(2);

    expect(await sanitizePhoneTranscriptText("plain text", undefined, "owner_unlocked")).toBe(
      "plain text",
    );
    expect(await sanitizePhoneTranscriptText("plain text", undefined, "external_public")).toBe(
      "plain text",
    );

    const throwing = makeVerifier({ scrubThrows: true });
    expect(await sanitizePhoneTranscriptText("anything", throwing.verifier, "owner_unlocked")).toBe(
      REDACTED_PASSPHRASE_MARKER,
    );
    expect(
      await sanitizePhoneTranscriptText("anything", throwing.verifier, "external_public"),
    ).toBe(REDACTED_PASSPHRASE_MARKER);

    const nonString = makeVerifier({ scrubReturnsNonString: true });
    expect(
      await sanitizePhoneTranscriptText("anything", nonString.verifier, "owner_unlocked"),
    ).toBe(REDACTED_PASSPHRASE_MARKER);
  });

  test("gate.sanitizeTranscript uses the active auth state and fails closed", async () => {
    let now = START_MS;
    const fmt = makeVerifier();
    const gate = await createPhoneTrustGate({
      callId: "sanitize-gate",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      verificationWindowMs: 60_000,
      now: () => now,
    });
    expect(await gate.sanitizeTranscript("anything at all")).toBe(REDACTED_PASSPHRASE_MARKER);
    expect(fmt.scrubCalls).toBe(0);
    await gate.handleCallerUtterance(PASSPHRASE);
    expect(await gate.sanitizeTranscript(`owner ${PASSPHRASE}`)).toBe(
      `owner ${REDACTED_PASSPHRASE_MARKER}`,
    );
    now += 10_000;
    const throwing = makeVerifier({ scrubThrows: true });
    const lockedGate = await createPhoneTrustGate({
      callId: "sanitize-throw",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: throwing.verifier,
      now: () => START_MS,
    });
    await lockedGate.handleCallerUtterance(PASSPHRASE);
    expect(await lockedGate.sanitizeTranscript("text")).toBe(REDACTED_PASSPHRASE_MARKER);
  });

  test("diagnostic notes never leak the raw passphrase and runtime scrubbing covers later logs", async () => {
    clearRuntimeSecrets();
    const events: Array<{ type: string; fields: Record<string, unknown> }> = [];
    const detach = addDiagnosticSink({
      record(type, fields) {
        events.push({ type, fields: sanitize(fields) });
      },
      protect() {
        // Registering the secret happens in protectText; the sink hook is for live log state.
      },
    });
    try {
      const fmt = makeVerifier();
      const gate = await createPhoneTrustGate({
        callId: "diag-call",
        callerId: OWNER_NUMBER,
        ownerPhoneNumbers: [OWNER_NUMBER],
        verifier: fmt.verifier,
        now: () => START_MS,
      });
      await gate.handleCallerUtterance("wrong guess");
      await gate.handleCallerUtterance(PASSPHRASE);
      expect(gate.authState).toBe("owner_unlocked");

      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(PASSPHRASE);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          "phone.trust.initialized",
          "phone.trust.attempt_failed",
          "phone.trust.unlocked",
        ]),
      );

      // Subsequent diagnostic logs are scrubbed via the runtime-secret registry.
      const later = sanitize({
        text: `caller repeated ${PASSPHRASE} out loud`,
        nested: { transcript: `again: ${PASSPHRASE}` },
        detail: `prefix ${PASSPHRASE} suffix`,
      });
      const laterText = JSON.stringify(later);
      expect(laterText).not.toContain(PASSPHRASE);
      expect(laterText).toContain("[redacted]");
    } finally {
      detach();
      clearRuntimeSecrets();
    }
  });

  test("Hindsight exclusion rules cover external_phone, owner_locked and redacted text", () => {
    expect(shouldExcludePhoneTurnFromHindsight("external_phone", "owner_unlocked", "clean")).toBe(
      true,
    );
    expect(shouldExcludePhoneTurnFromHindsight("external_phone", "external_public", "clean")).toBe(
      true,
    );
    expect(shouldExcludePhoneTurnFromHindsight("owner", "owner_locked", "clean")).toBe(true);
    expect(shouldExcludePhoneTurnFromHindsight("owner", "external_public", "clean")).toBe(true);
    expect(
      shouldExcludePhoneTurnFromHindsight(
        "owner",
        "owner_unlocked",
        `blah ${REDACTED_PASSPHRASE_MARKER}`,
      ),
    ).toBe(true);
    expect(shouldExcludePhoneTurnFromHindsight("owner", "owner_unlocked", "clean")).toBe(false);
  });

  test("HindsightLiveQueue rejects exchanges containing the redaction marker", async () => {
    const sessionId = "phone-gate-live";
    const stamp = "2026-12-18T10:00:00.000Z";
    const ledger = new Ledger(":memory:");
    try {
      ledger.operatorDriver = "brain";
      const connectionEpoch = ledger.startSessionConnection(sessionId, "openai", "desktop");
      const memory = configureHindsight(
        ledger.database,
        {
          OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid",
          OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
          OVERSEER_HINDSIGHT_DEV_BANK_ID: "synthetic",
          OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
          OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
          OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
        },
        () => {
          throw new Error("Unexpected Hindsight error");
        },
        "development",
        syntheticHindsightTransport,
      )!;
      try {
        const receipts = new HindsightReceipts(ledger.database);
        const destination = receipts.captureDestination()!;
        const queue = new HindsightLiveQueue(receipts, destination);
        const open = queue.boundary(sessionId)!;
        expect(open).toBeDefined();

        let turn = 0;
        const append = (role: "user" | "assistant", text: string) => {
          const eventId = `voice:synthetic-call:${role}:${++turn}`;
          ledger.appendEvent(sessionId, connectionEpoch, {
            eventId,
            source: "openai",
            ingestionPolicy: "eligible",
            createdAt: stamp,
            type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
            payload: { turnId: eventId, text },
          });
          return eventId;
        };
        const clean = append("user", "Clean question");
        const redacted = append("assistant", `Echo ${REDACTED_PASSPHRASE_MARKER}`);
        expect(queue.enqueue(open, [clean, redacted])).toBe(false);
        expect(ledger.database.query("SELECT * FROM hindsight_live_queue").all()).toHaveLength(0);
        expect(queue.enqueue(open, [clean])).toBe(true);
        expect(ledger.database.query("SELECT * FROM hindsight_live_queue").all()).toHaveLength(1);
      } finally {
        await memory.close();
      }
    } finally {
      ledger.close();
    }
  });

  test("PhoneTrustGate helper create() matches static create", async () => {
    const fmt = makeVerifier();
    const gate = await createPhoneTrustGate({
      callId: "helper",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    expect(gate).toBeInstanceOf(PhoneTrustGate);
    expect(gate.authState).toBe("owner_locked");
  });
});
