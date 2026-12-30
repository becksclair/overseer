import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight } from "./hindsight-daemon.ts";
import { HindsightSpeech } from "./hindsight-live.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { addDiagnosticSink, note } from "./diagnostic-note.ts";
import { clearRuntimeSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { loadBundledPersonas, personaContracts } from "@overseer/personas";
import {
  DEFAULT_PASSPHRASE_MAX_ATTEMPTS,
  DEFAULT_PASSPHRASE_WINDOW_MS,
  OWNER_VERIFICATION_CHIME_TOKEN,
  OWNER_VERIFICATION_SPOKEN_PHRASES,
  PhoneTrustGate,
  buildPhoneVerificationCue,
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
import {
  PhoneAuthThrottle,
  PhoneEnrolledDeviceUnlockCoordinator,
  type PhoneAuthSecurityAlert,
} from "./phone-auth-throttle.ts";
import {
  buildOwnerLockedVerificationPrompt,
  buildOwnerLockoutPrompt,
  buildOwnerUnlockedHotSwapPrompt,
  buildPhoneCallContextBlock,
} from "./phone-call-prompt.ts";
import { Ledger } from "./ledger.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { liveStandingGuidance } from "./standing-instructions.ts";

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

const keptOf = (words: string) => sanitize({ text: `Was it ${words} again?` });

async function withStore(work: (store: PhoneLinePassphraseStore) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "phone-trust-gate-"));
  clearRuntimeSecrets();
  try {
    await work(new PhoneLinePassphraseStore(directory));
  } finally {
    clearRuntimeSecrets();
    rmSync(directory, { recursive: true, force: true });
  }
}
async function openWith(verifier: PhoneLinePassphraseStore, said: string) {
  const gate = await createPhoneTrustGate({
    callId: "finders",
    callerId: OWNER_NUMBER,
    ownerPhoneNumbers: [OWNER_NUMBER],
    askOwnerPassphrase: true,
    verifier,
  });
  expect(await gate.handleCallerUtterance(said)).toMatchObject({ outcome: "unlocked" });
}
/** How often a text is split into words, and how often a word is compared. */
function workOn(text: string) {
  const split = spyOn(String.prototype, "matchAll");
  const compare = spyOn(String.prototype, "startsWith");
  try {
    sanitize({ text });
    return { splits: split.mock.calls.length, compared: compare.mock.calls.length };
  } finally {
    split.mockRestore();
    compare.mockRestore();
  }
}
const callsWith = (one: string, other: string) =>
  Array.from({ length: 40 }, (_, call) => `${one}${",".repeat(call + 1)} ${other}`);

describe("phone trust gate", () => {
  afterEach(() => {
    clearRuntimeSecrets();
  });

  test.each([
    ["harbour 42 grey", ["harbor 42 gray", "harbour forty-two gray", "Harbor, forty two, grey"]],
    ["faroles 42 psicología", ["faroles cuarenta y dos sicologia", "faroles 42 sicología"]],
  ])("%s opens in another spelling, which then stays nowhere", async (passphrase, said) => {
    const directory = mkdtempSync(join(tmpdir(), "phone-trust-gate-"));
    const closing = new AbortController();
    try {
      const verifier = new PhoneLinePassphraseStore(directory);
      await verifier.setPassphrase(passphrase);
      void verifier.keepSpellings(
        async () => [
          { part: "harbour", spellings: ["harbor"] },
          { part: "grey", spellings: ["gray"] },
          { part: "psicología", spellings: ["sicología"] },
          { part: "42", spellings: ["forty two", "cuarenta y dos"] },
        ],
        { signal: closing.signal, onError: () => {} },
      );
      await until(() => verifier.verifySpokenUtterance(said[0]!));

      for (const words of said) {
        clearRuntimeSecrets();
        const gate = await createPhoneTrustGate({
          callId: "spelled",
          callerId: OWNER_NUMBER,
          ownerPhoneNumbers: [OWNER_NUMBER],
          askOwnerPassphrase: true,
          verifier,
        });
        const wrong = await gate.handleCallerUtterance("Hi, it's the harbour 43 grey");
        expect(wrong).toMatchObject({ outcome: "failed", attemptsUsed: 1, remainingAttempts: 2 });
        const opened = await gate.handleCallerUtterance(`Hi, it's ${words}, thanks`);
        expect(opened).toMatchObject({
          outcome: "unlocked",
          sanitizedText: REDACTED_PASSPHRASE_MARKER,
          excludeFromHindsight: true,
        });
        // What she or the owner says of it later, and what the diagnostics keep.
        expect(await gate.sanitizeTranscript(`You said ${words}.`)).toBe(
          `You said ${REDACTED_PASSPHRASE_MARKER}.`,
        );
        const kept = JSON.stringify(sanitize({ text: `You said ${words}.` }));
        expect(kept).not.toContain(words);
      }
    } finally {
      closing.abort();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("what the diagnostics keep after an unlock", () => {
    const PARTS = [
      { part: "grey", spellings: ["gray"] },
      { part: "harbour", spellings: ["harbor"] },
      { part: "42", spellings: ["forty two"] },
    ];
    const EVERY_WAY = [
      "grey harbour 42",
      "gray harbor forty two",
      "gray-harbor 42",
      "grayharbor 42",
      "grey harbor forty-two",
      "GREY, HARBOUR, 42",
    ];

    /** The turns as they are logged, before anything else has looked at them. */
    async function loggedAfter(said: string, spelled: "before" | "after" | "never") {
      const directory = mkdtempSync(join(tmpdir(), "phone-trust-gate-"));
      const closing = new AbortController();
      const logged: string[] = [];
      const stop = addDiagnosticSink({
        record: (_, fields) => logged.push(JSON.stringify(sanitize(fields))),
        protect() {},
      });
      try {
        const verifier = new PhoneLinePassphraseStore(directory);
        await verifier.setPassphrase("grey harbour 42");
        const spell = async () => {
          // Trying one would already tell the diagnostics, so this looks at the file alone.
          const before = readFileSync(verifier.encryptedPath, "utf8");
          void verifier.keepSpellings(async () => PARTS, {
            signal: closing.signal,
            onError: () => {},
          });
          await until(() => readFileSync(verifier.encryptedPath, "utf8") !== before);
          await verifier.hasPassphrase();
        };
        if (spelled === "before") await spell();
        clearRuntimeSecrets();
        const gate = await createPhoneTrustGate({
          callId: "logged",
          callerId: OWNER_NUMBER,
          ownerPhoneNumbers: [OWNER_NUMBER],
          askOwnerPassphrase: true,
          verifier,
        });
        expect(await gate.handleCallerUtterance(said)).toMatchObject({ outcome: "unlocked" });
        if (spelled === "after") await spell();
        logged.length = 0;
        for (const text of EVERY_WAY) note("turn", { text: `Was it ${text} again?` });
        note("turn", { text: "The grey boat left the harbour at 42 knots" });
        return logged;
      } finally {
        stop();
        closing.abort();
        rmSync(directory, { recursive: true, force: true });
      }
    }
    const HIDDEN = JSON.stringify({ text: "Was it [redacted] again?" });
    const OTHER = JSON.stringify({ text: "The grey boat left the harbour at 42 knots" });

    test.each([
      "gray harbor forty two",
      "It's grayharbor 42, hello",
      "grey harbour 42, grey harbour 42",
      "gray harbor 42. I said grey harbour forty two!",
    ])("holds it in no spelling, opened with: %s", async (said) => {
      expect(await loggedAfter(said, "before")).toEqual([...EVERY_WAY.map(() => HIDDEN), OTHER]);
    });

    test("holds none that was only written down after the unlock", async () => {
      const logged = await loggedAfter("grey harbour 42", "after");
      expect(logged).toEqual([...EVERY_WAY.map(() => HIDDEN), OTHER]);
    });

    test("holds a single one no longer after it was said twice, without any spellings", async () => {
      const [first] = await loggedAfter("grey harbour 42 grey harbour 42", "never");
      expect(first).toBe(HIDDEN);
    });
  });

  describe("what finds the passphrase in the diagnostics", () => {
    const HIDDEN = { text: "Was it [redacted] again?" };

    test("is one, however many calls opened with other wordings", () =>
      withStore(async (store) => {
        await store.setPassphrase("bluebird fireplace");
        await openWith(store, "bluebird fireplace");
        const text = "A blue bird sat on the bluebird box by the fire";
        const afterOne = workOn(text);
        expect(afterOne).toMatchObject({ splits: 1 });
        expect(afterOne.compared).toBeGreaterThan(0);

        for (const said of callsWith("bluebird", "fireplace")) await openWith(store, said);
        expect(workOn(text)).toEqual(afterOne);
        expect(workOn("Nothing of it is in here")).toEqual({ splits: 0, compared: 0 });
        // None of those wordings pushed it out.
        expect(keptOf("blue bird fire place")).toEqual(HIDDEN);
      }));

    test("splits a text once for the passphrase and the one it replaced", () =>
      withStore(async (store) => {
        for (const passphrase of ["copper lantern", "silver lantern", "bluebird fireplace"]) {
          await store.setPassphrase(passphrase);
          await openWith(store, passphrase);
        }
        expect(workOn("A silver bluebird").splits).toBe(1);
        expect(keptOf("sil-ver lan-tern")).toEqual(HIDDEN);
        expect(keptOf("blue bird fire place")).toEqual(HIDDEN);
        // Of the one before those only the wording that was said is still known.
        expect(keptOf("copper lantern")).toEqual(HIDDEN);
        expect(keptOf("cop-per lan-tern")).not.toEqual(HIDDEN);
      }));

    test("stays for a cleared passphrase, and starts anew for the next", () =>
      withStore(async (store) => {
        await store.setPassphrase("silver lantern");
        await openWith(store, "silver lantern");
        await store.clearPassphrase();
        expect(keptOf("sil-ver lan-tern")).toEqual(HIDDEN);

        await store.setPassphrase("grey harbour");
        const closing = new AbortController();
        const before = readFileSync(store.encryptedPath, "utf8");
        void store.keepSpellings(async () => [{ part: "grey", spellings: ["gray"] }], {
          signal: closing.signal,
          onError: () => {},
        });
        await until(() => readFileSync(store.encryptedPath, "utf8") !== before);
        await store.hasPassphrase();
        closing.abort();
        // Nobody has said this one, so the diagnostics are not told of it.
        expect(keptOf("gray harbour")).not.toEqual(HIDDEN);
        await openWith(store, "grey harbour");
        expect(keptOf("gray har-bour")).toEqual(HIDDEN);
        expect(keptOf("sil-ver lan-tern")).toEqual(HIDDEN);
      }));
  });

  test("defaults and input validation", async () => {
    expect(DEFAULT_PASSPHRASE_MAX_ATTEMPTS).toBe(3);
    expect(DEFAULT_PASSPHRASE_WINDOW_MS).toBe(60_000);
    await expect(
      createPhoneTrustGate({
        callId: "c1",
        ownerPhoneNumbers: [OWNER_NUMBER],
        askOwnerPassphrase: true,
        maxAttempts: 0,
      }),
    ).rejects.toThrow("maxAttempts must be a positive integer");
    await expect(
      createPhoneTrustGate({
        callId: "c1",
        ownerPhoneNumbers: [OWNER_NUMBER],
        askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
        askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
      verifier,
      now: () => START_MS,
    });
    expect(gate.routeReason).toBe("passphrase_not_configured");
    expect(gate.authState).toBe("external_public");
    expect(gate.trustTier).toBe("external_phone");
  });

  test.each([
    ["with a passphrase saved", true],
    ["with none", false],
  ])("the owner's number is the owner from the first word, %s", async (_label, configured) => {
    const fmt = makeVerifier({ configured });
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "owner-number",
      callerId: OWNER_NUMBER_FORMATTED,
      ownerPhoneNumbers: [OWNER_NUMBER],
      verifier: fmt.verifier,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });
    expect(gate.snapshot()).toMatchObject({
      authState: "owner_unlocked",
      trustTier: "owner",
      routeReason: "owner_number",
      lockedOut: false,
    });
    expect(gate.verificationCue).toBeUndefined();
    expect(await gate.handleCallerUtterance("What is on today?")).toMatchObject({
      outcome: "already_unlocked",
      sanitizedText: "What is on today?",
      excludeFromHindsight: false,
    });
    expect(fmt.hasPassphraseCalls).toBe(0);
    expect(upgrades).toEqual([]);
  });

  test.each([
    ["with the number enough", false],
    ["with the passphrase asked for", true],
  ])(
    "Overseer calling its own line is asked for nothing and is not the owner, %s",
    async (_label, askOwnerPassphrase) => {
      const gate = await createPhoneTrustGate({
        callId: "own-call",
        callerId: OWNER_NUMBER,
        ownerPhoneNumbers: [OWNER_NUMBER],
        askOwnerPassphrase,
        isOwnCall: true,
        verifier: makeVerifier().verifier,
        now: () => START_MS,
      });
      expect(gate.snapshot()).toMatchObject({
        authState: "external_public",
        trustTier: "external_phone",
        routeReason: "own_call",
      });
    },
  );

  test("a check that fails is reported and is no attempt", async () => {
    const failure = new Error("store unreadable");
    let isReadable = false;
    const { verifier } = makeVerifier({
      onVerify: () => {
        if (!isReadable) throw failure;
      },
    });
    const failures: unknown[] = [];
    const gate = await createPhoneTrustGate({
      callId: "check-fail",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      askOwnerPassphrase: true,
      verifier,
      maxAttempts: 1,
      now: () => START_MS,
      onCheckFailed: (error) => failures.push(error),
    });
    expect(await gate.handleCallerUtterance(PASSPHRASE)).toMatchObject({
      outcome: "unchecked",
      attemptsUsed: 0,
      remainingAttempts: 1,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(gate.authState).toBe("owner_locked");
    expect(failures).toEqual([failure]);
    isReadable = true;
    expect((await gate.handleCallerUtterance(PASSPHRASE)).outcome).toBe("unlocked");
    expect(failures).toEqual([failure]);
  });

  test("a check that fails after the time to say it is over leaves the call locked out", async () => {
    let now = START_MS;
    const { verifier } = makeVerifier({
      onVerify: () => {
        now += DEFAULT_PASSPHRASE_WINDOW_MS + 1;
        throw new Error("store unreadable");
      },
    });
    const gate = await createPhoneTrustGate({
      callId: "check-fail-late",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      askOwnerPassphrase: true,
      verifier,
      now: () => now,
    });
    expect(await gate.handleCallerUtterance(PASSPHRASE)).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "timeout",
      attemptsUsed: 0,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
  });

  test("ownerNumberTestBypass forces external_public even when speaking the passphrase", async () => {
    const fmt = makeVerifier();
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "roleplay",
      callerId: OWNER_NUMBER_FORMATTED,
      ownerPhoneNumbers: [OWNER_NUMBER],
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      unlockMethod: "passphrase",
      verificationCue: buildPhoneVerificationCue("passphrase"),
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
    const pending = Promise.withResolvers<void>();
    const fmt = makeVerifier({ onVerify: () => pending.promise });
    const lockouts: PhoneAuthLockoutEvent[] = [];
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "pending-timeout",
      callerId: OWNER_NUMBER,
      ownerPhoneNumbers: [OWNER_NUMBER],
      askOwnerPassphrase: true,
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
    const gates = Promise.withResolvers<void>();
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
      askOwnerPassphrase: true,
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
    const release = Promise.withResolvers<void>();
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
      askOwnerPassphrase: true,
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
        askOwnerPassphrase: true,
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

  test("what is saved of a call leaves out a turn with the redaction marker", async () => {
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
        for (const [turn, text] of [
          "Clean question",
          `Echo ${REDACTED_PASSPHRASE_MARKER}`,
          "Another one",
        ].entries()) {
          const eventId = `voice:synthetic-call:user:${turn}`;
          ledger.appendEvent(sessionId, connectionEpoch, {
            eventId,
            source: "openai",
            ingestionPolicy: "eligible",
            createdAt: stamp,
            type: "UserTurnFinal",
            payload: { turnId: eventId, text },
          });
        }
        const speech = new HindsightSpeech(new HindsightReceipts(ledger.database));
        expect(speech.next({ sessionId, threadGeneration: 1 })?.text).toBe(
          "Clean question\nAnother one",
        );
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
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    expect(gate).toBeInstanceOf(PhoneTrustGate);
    expect(gate.authState).toBe("owner_locked");
  });

  test("cross-call rolling failed attempts trigger owner_auth_cooldown and fail closed to external_public", async () => {
    let now = START_MS;
    const syntheticOwner = "+34600000111";
    const alerts: PhoneAuthSecurityAlert[] = [];
    const throttle = new PhoneAuthThrottle({
      rollingWindowMs: 15 * 60_000,
      maxFailedAttempts: 5,
      cooldownScheduleMs: [5 * 60_000, 30 * 60_000],
      alertThresholdAttempts: 3,
      alertCooldownMs: 60_000,
      now: () => now,
      onSecurityAlert: (alert) => {
        alerts.push(alert);
        return true;
      },
    });
    const fmt = makeVerifier();

    // Call 1: 3 failed attempts -> per-call lockout, 3/5 rolling attempts used.
    const gate1 = await createPhoneTrustGate({
      callId: "cross-1",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      now: () => now,
    });
    expect(gate1.authState).toBe("owner_locked");
    expect((await gate1.handleCallerUtterance("guess one")).outcome).toBe("failed");
    expect((await gate1.handleCallerUtterance("guess two")).outcome).toBe("failed");
    expect((await gate1.handleCallerUtterance("guess three")).outcome).toBe("locked_out");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("repeated_failed_attempts");

    // Call 2 (2 min later): 2 more failed attempts hit 5/5 -> cooldown triggers immediately on attempt 2!
    now += 2 * 60_000;
    const gate2 = await createPhoneTrustGate({
      callId: "cross-2",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      now: () => now,
    });
    expect(gate2.authState).toBe("owner_locked");
    expect((await gate2.handleCallerUtterance("guess four")).outcome).toBe("failed");
    const fifth = await gate2.handleCallerUtterance("guess five");
    expect(fifth).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "cooldown",
      authState: "owner_locked",
      trustTier: "external_phone",
    });

    // Call 3 during cooldown: fails closed silently to external_public (`owner_auth_cooldown`)!
    now += 60_000;
    const verifyCountBefore = fmt.verifiedTexts.length;
    const gate3 = await createPhoneTrustGate({
      callId: "cross-3",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      now: () => now,
    });
    expect(gate3.routeReason).toBe("owner_auth_cooldown");
    expect(gate3.authState).toBe("external_public");
    expect(gate3.trustTier).toBe("external_phone");
    expect(gate3.verificationCue).toBeUndefined();
    const attemptDuringCooldown = await gate3.handleCallerUtterance(PASSPHRASE);
    expect(attemptDuringCooldown).toMatchObject({
      outcome: "not_applicable",
      authState: "external_public",
      trustTier: "external_phone",
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(fmt.verifiedTexts).toHaveLength(verifyCountBefore);

    // Zero spoken guess text or raw passphrase ever appears in discreet security alerts.
    const serializedAlerts = JSON.stringify(alerts);
    expect(serializedAlerts).not.toContain("guess one");
    expect(serializedAlerts).not.toContain("guess five");
    expect(serializedAlerts).not.toContain(PASSPHRASE);
    expect(serializedAlerts).not.toContain(syntheticOwner);

    // After 5-min cooldown expires, Call 4 enters owner_locked and can unlock normally.
    now += 4 * 60_000 + 1;
    const gate4 = await createPhoneTrustGate({
      callId: "cross-4",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      now: () => now,
    });
    expect(gate4.routeReason).toBe("owner_passphrase_required");
    expect(gate4.authState).toBe("owner_locked");
    const unlocked = await gate4.handleCallerUtterance(PASSPHRASE);
    expect(unlocked.outcome).toBe("unlocked");
    expect(throttle.checkStatus(syntheticOwner).totalLockouts).toBe(0);
  });

  test("enrolled-device unlock happy path, replay/expiry/wrong-callId rejection, and fail-closed boundaries", async () => {
    let now = START_MS;
    const syntheticOwner = "+34600000111";
    const fmt = makeVerifier();
    const coordinator = new PhoneEnrolledDeviceUnlockCoordinator({
      challengeTtlMs: 30_000,
      isEnrolledDevice: (id) => id === "mac-owner-1",
      requireLocalUserPresence: true,
      now: () => now,
    });
    const upgrades: PhoneAuthUpgradeEvent[] = [];

    const gate = await createPhoneTrustGate({
      callId: "dev-unlock-1",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
      onAuthUpgrade: (event) => upgrades.push(event),
    });

    expect(gate.verificationCue).toBeUndefined();
    expect(gate.snapshot().verificationCue).toBeUndefined();

    const challenge = gate.issueEnrolledDeviceUnlockChallenge("mac-owner-1");
    expect(challenge).toBeDefined();

    // Wrong callId fails closed
    const wrongCall = await gate.unlockViaEnrolledDevice({
      callId: "wrong-call",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: challenge!.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(wrongCall).toMatchObject({ outcome: "rejected", reason: "call_id_mismatch" });
    expect(gate.authState).toBe("owner_locked");

    let current = true;
    const revoked = gate.unlockViaEnrolledDevice(
      {
        ...challenge!,
        deviceAuthenticated: true,
        localUserPresenceVerified: true,
      },
      () => current,
    );
    current = false;
    expect(await revoked).toMatchObject({
      outcome: "rejected",
      reason: "device_not_authenticated",
    });
    expect(gate.authState).toBe("owner_locked");

    // Happy path unlocks with unmistakable verificationCue
    const unlocked = await gate.unlockViaEnrolledDevice({
      callId: "dev-unlock-1",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: challenge!.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(unlocked).toMatchObject({
      outcome: "unlocked",
      authState: "owner_unlocked",
      trustTier: "owner",
      unlockMethod: "enrolled_device",
      enrolledDeviceId: "mac-owner-1",
      verificationCue: {
        chimeToken: OWNER_VERIFICATION_CHIME_TOKEN,
        spokenPhraseByLocale: OWNER_VERIFICATION_SPOKEN_PHRASES,
        unlockMethod: "enrolled_device",
        enrolledDeviceId: "mac-owner-1",
      },
    });
    expect(gate.verificationCue).toEqual(
      buildPhoneVerificationCue("enrolled_device", "mac-owner-1"),
    );
    expect(gate.snapshot().verificationCue).toEqual(gate.verificationCue);
    expect(upgrades).toHaveLength(1);

    // Replay on same gate returns already_unlocked without firing a second upgrade event
    const replaySame = await gate.unlockViaEnrolledDevice({
      callId: "dev-unlock-1",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: challenge!.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(replaySame.outcome).toBe("already_unlocked");
    expect(upgrades).toHaveLength(1);

    // Replay of consumed nonce on a brand-new call is rejected
    const gate2 = await createPhoneTrustGate({
      callId: "dev-unlock-2",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
    });
    const c2 = gate2.issueEnrolledDeviceUnlockChallenge("mac-owner-1")!;
    now += 30_000;
    const expired = await gate2.unlockViaEnrolledDevice({
      callId: "dev-unlock-2",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: c2.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(expired).toMatchObject({ outcome: "rejected", reason: "challenge_expired" });
    expect(gate2.authState).toBe("owner_locked");

    // Non-owner external_public and ownerNumberTestBypass can NEVER escalate via enrolled-device unlock
    const publicGate = await createPhoneTrustGate({
      callId: "public-no-escalate",
      callerId: "+34600000999",
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
    });
    expect(publicGate.issueEnrolledDeviceUnlockChallenge("mac-owner-1")).toBeUndefined();
    const publicAttempt = await publicGate.unlockViaEnrolledDevice({
      callId: "public-no-escalate",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: c2.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(publicAttempt).toMatchObject({
      outcome: "not_applicable",
      reason: "external_public",
      authState: "external_public",
      trustTier: "external_phone",
    });

    const bypassGate = await createPhoneTrustGate({
      callId: "bypass-no-escalate",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      ownerNumberTestBypass: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
    });
    expect(bypassGate.issueEnrolledDeviceUnlockChallenge("mac-owner-1")).toBeUndefined();
    const bypassAttempt = await bypassGate.unlockViaEnrolledDevice({
      callId: "bypass-no-escalate",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: c2.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(bypassAttempt).toMatchObject({ outcome: "not_applicable", reason: "external_public" });

    // Ended call fails closed and revokes challenge
    const endedGate = await createPhoneTrustGate({
      callId: "ended-call",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
    });
    const endedChallenge = endedGate.issueEnrolledDeviceUnlockChallenge("mac-owner-1")!;
    endedGate.markCallEnded();
    const afterEnd = await endedGate.unlockViaEnrolledDevice({
      callId: "ended-call",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: endedChallenge.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(afterEnd).toMatchObject({ outcome: "rejected", reason: "call_ended" });
    expect(endedGate.authState).toBe("owner_locked");
  });

  test("enrolled-device unlock fails closed during active cross-call cooldown", async () => {
    let now = START_MS;
    const syntheticOwner = "+34600000111";
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 2,
      cooldownScheduleMs: [5 * 60_000],
      now: () => now,
    });
    const coordinator = new PhoneEnrolledDeviceUnlockCoordinator({ now: () => now });
    const fmt = makeVerifier();

    const gate = await createPhoneTrustGate({
      callId: "cooldown-device-1",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      enrolledDeviceUnlock: coordinator,
      now: () => now,
    });
    const challenge = gate.issueEnrolledDeviceUnlockChallenge("mac-owner-1")!;

    // Trigger cross-call cooldown from another call while gate is open.
    throttle.recordFailedAttempt(syntheticOwner, "other-call");
    throttle.recordFailedAttempt(syntheticOwner, "other-call");
    expect(throttle.checkStatus(syntheticOwner).inCooldown).toBe(true);

    const result = await gate.unlockViaEnrolledDevice({
      callId: "cooldown-device-1",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
      deviceAuthenticated: true,
    });
    expect(result).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "cooldown",
      authState: "owner_locked",
      trustTier: "external_phone",
    });
    expect(gate.verificationCue).toBeUndefined();
  });

  test("concurrent spoken passphrase and enrolled-device unlock serialize without racing or double-unlock", async () => {
    const release = Promise.withResolvers<void>();
    const fmt = makeVerifier({
      onVerify: async () => {
        await release.promise;
      },
    });
    const coordinator = new PhoneEnrolledDeviceUnlockCoordinator({ now: () => START_MS });
    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "race-call",
      callerId: "+34600000111",
      ownerPhoneNumbers: ["+34600000111"],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      enrolledDeviceUnlock: coordinator,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });
    const challenge = gate.issueEnrolledDeviceUnlockChallenge("mac-owner-1")!;

    const spokenPromise = gate.handleCallerUtterance(PASSPHRASE);
    const devicePromise = gate.unlockViaEnrolledDevice({
      callId: "race-call",
      enrolledDeviceId: "mac-owner-1",
      oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
      deviceAuthenticated: true,
    });
    release.resolve();

    const [spokenResult, deviceResult] = await Promise.all([spokenPromise, devicePromise]);
    expect(spokenResult.outcome).toBe("unlocked");
    expect(deviceResult.outcome).toBe("already_unlocked");
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]?.unlockMethod).toBe("passphrase");
  });

  test("verificationCue is emitted ONLY on owner_unlocked and prompts enforce cue discipline", async () => {
    const fmt = makeVerifier();
    const publicGate = await createPhoneTrustGate({
      callId: "cue-public",
      callerId: "+34600000999",
      ownerPhoneNumbers: ["+34600000111"],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    expect(publicGate.verificationCue).toBeUndefined();
    expect(publicGate.snapshot().verificationCue).toBeUndefined();

    const lockedGate = await createPhoneTrustGate({
      callId: "cue-locked",
      callerId: "+34600000111",
      ownerPhoneNumbers: ["+34600000111"],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      now: () => START_MS,
    });
    expect(lockedGate.verificationCue).toBeUndefined();
    expect(lockedGate.snapshot().verificationCue).toBeUndefined();

    const unlocked = await lockedGate.handleCallerUtterance(PASSPHRASE);
    expect(unlocked.outcome).toBe("unlocked");
    expect(lockedGate.verificationCue).toEqual(buildPhoneVerificationCue("passphrase"));
    expect(lockedGate.snapshot().verificationCue).toEqual(buildPhoneVerificationCue("passphrase"));

    const personas = loadBundledPersonas();
    const ownerPersona = personas.get("sky");
    // She greets the owner in her own words. Nothing gives her a line to announce it with.
    for (const locale of ["en", "es-ES"] as const) {
      const greeting = buildOwnerUnlockedHotSwapPrompt({ ownerPersona, locale });
      expect(greeting).not.toContain(OWNER_VERIFICATION_SPOKEN_PHRASES[locale]);
      expect(buildOwnerLockedVerificationPrompt({ locale })).not.toContain(
        OWNER_VERIFICATION_SPOKEN_PHRASES[locale],
      );
    }

    const lockedPromptEn = buildOwnerLockedVerificationPrompt({ locale: "en" });
    const lockedPromptEs = buildOwnerLockedVerificationPrompt({ locale: "es-ES" });
    expect(lockedPromptEn).toContain("NEVER say or hint that a passphrase was right");
    expect(lockedPromptEs).toContain("NUNCA digas ni des a entender que la frase era correcta");

    // She mishears while she is read something. So what is no secret goes in before the line opens,
    // under the rules of the locked line, and is not read to her again when the owner starts to talk.
    for (const [locale, assistant] of [
      ["en", "sky"],
      ["es-ES", "marta"],
      ["it-IT", "renata"],
    ] as const) {
      const locked = buildOwnerLockedVerificationPrompt({ locale });
      const update = buildOwnerUnlockedHotSwapPrompt({
        ownerPersona: personas.get(assistant),
        locale,
        timeZone: "Europe/Madrid",
      });
      const { openAiLiveCallRules, phoneFarewellRule } = personaContracts(locale);
      for (const rules of [openAiLiveCallRules, phoneFarewellRule, liveStandingGuidance]) {
        expect(locked).toContain(rules);
        expect(locked.indexOf(rules)).toBeLessThan(
          locked.indexOf(locale === "it-IT" ? "Finché la linea è bloccata queste regole" : "1. "),
        );
        expect(update).not.toContain(rules);
      }
      expect(locked).not.toMatch(/Bex|Rebecca/u);
      expect(update).toContain("Europe/Madrid (UTC");
    }

    const publicContextEn = buildPhoneCallContextBlock({
      courierCheckAvailable: true,
      callDirection: "inbound",
      locale: "en",
      allowOwnerEscalation: false,
    });
    expect(publicContextEn).toContain("verify_expected_delivery");
    expect(publicContextEn).toContain("NEVER say or hint to a caller that they are verified");

    // Cooldown lockout prompt does not leak cooldown state or timer duration.
    const cooldownLockoutPrompt = buildOwnerLockoutPrompt({ locale: "en", reason: "cooldown" });
    expect(cooldownLockoutPrompt).toContain(
      "reveal ZERO personal data, tools, or lockout/cooldown details",
    );
  });

  test("concurrent separate PhoneTrustGate instances cannot bypass shared cross-call throttle budget (S4)", async () => {
    const releaseFirst = Promise.withResolvers<void>();
    let verifyCount = 0;
    const fmt = makeVerifier({
      onVerify: async () => {
        verifyCount += 1;
        if (verifyCount === 1) await releaseFirst.promise;
      },
    });
    const syntheticOwner = "+34600000111";
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 2,
      cooldownScheduleMs: [5 * 60_000],
      now: () => START_MS,
    });

    const gates = await Promise.all(
      ["conc-1", "conc-2", "conc-3", "conc-4"].map((callId) =>
        createPhoneTrustGate({
          callId,
          callerId: syntheticOwner,
          ownerPhoneNumbers: [syntheticOwner],
          askOwnerPassphrase: true,
          verifier: fmt.verifier,
          throttle,
          now: () => START_MS,
        }),
      ),
    );

    const attempts = gates.map((gate, i) => gate.handleCallerUtterance(`wrong guess ${i}`));
    releaseFirst.resolve();
    const results = await Promise.all(attempts);

    // Only 2 attempts may ever reach verifySpokenUtterance; attempts 3 & 4 fail closed on cooldown!
    expect(fmt.verifiedTexts).toHaveLength(2);
    expect(results[0]?.outcome).toBe("failed");
    expect(results[1]).toMatchObject({ outcome: "locked_out", lockoutReason: "cooldown" });
    expect(results[2]).toMatchObject({ outcome: "locked_out", lockoutReason: "cooldown" });
    expect(results[3]).toMatchObject({ outcome: "locked_out", lockoutReason: "cooldown" });
    expect(throttle.checkStatus(syntheticOwner).inCooldown).toBe(true);
  });

  test("markCallEnded invoked during async scrubPassphrase prevents unlock and preserves throttle state", async () => {
    const scrubPending = Promise.withResolvers<void>();
    const fmt = makeVerifier({
      onScrub: () => scrubPending.promise,
    });
    const syntheticOwner = "+34600000111";
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 5,
      now: () => START_MS,
    });
    throttle.recordFailedAttempt(syntheticOwner, "prior-call");

    const upgrades: PhoneAuthUpgradeEvent[] = [];
    const gate = await createPhoneTrustGate({
      callId: "end-mid-scrub",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgrades.push(event),
    });

    const inFlight = gate.handleCallerUtterance(PASSPHRASE);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // End the call while scrubPassphrase is still awaiting.
    gate.markCallEnded();
    scrubPending.resolve();

    const result = await inFlight;
    expect(result).toMatchObject({
      outcome: "locked_out",
      authState: "owner_locked",
      trustTier: "external_phone",
      lockedOut: true,
      sanitizedText: REDACTED_PASSPHRASE_MARKER,
    });
    expect(gate.authState).toBe("owner_locked");
    expect(gate.trustTier).toBe("external_phone");
    expect(gate.verificationCue).toBeUndefined();
    expect(upgrades).toEqual([]);
    // Prior failed attempt must NOT be wiped by an aborted unlock!
    expect(throttle.checkStatus(syntheticOwner).failedAttemptsInWindow).toBe(1);
  });

  test("late wrong guess after timeout or markCallEnded mid-await still consumes cross-call throttle budget", async () => {
    let now = START_MS;
    const verifyPending = Promise.withResolvers<void>();
    const fmt = makeVerifier({
      onVerify: () => verifyPending.promise,
    });
    const syntheticOwner = "+34600000111";
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 2,
      cooldownScheduleMs: [5 * 60_000],
      now: () => now,
    });
    throttle.recordFailedAttempt(syntheticOwner, "earlier-call");

    const gate = await createPhoneTrustGate({
      callId: "late-wrong-guess",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmt.verifier,
      throttle,
      verificationWindowMs: 60_000,
      now: () => now,
    });

    const inFlight = gate.handleCallerUtterance("definitely wrong");
    await Promise.resolve();
    await Promise.resolve();
    // Both time out AND end the call before verifySpokenUtterance resolves false.
    now += 60_000;
    gate.markCallEnded();
    verifyPending.resolve();

    const result = await inFlight;
    expect(result.outcome).toBe("locked_out");
    expect(gate.authState).toBe("owner_locked");
    // The late wrong guess MUST still be recorded and activate cross-call cooldown (2/2)!
    expect(throttle.checkStatus(syntheticOwner).inCooldown).toBe(true);
    expect(throttle.checkStatus(syntheticOwner).totalLockouts).toBe(1);
  });

  test("sibling call triggering cooldown mid-await blocks both valid unlock and failing call", async () => {
    const syntheticOwner = "+34600000111";

    // Subcase A: valid passphrase paused in scrubPassphrase while sibling call activates cooldown
    const scrubPending = Promise.withResolvers<void>();
    const fmtA = makeVerifier({ onScrub: () => scrubPending.promise });
    const throttleA = new PhoneAuthThrottle({
      maxFailedAttempts: 2,
      cooldownScheduleMs: [5 * 60_000],
      now: () => START_MS,
    });
    const upgradesA: PhoneAuthUpgradeEvent[] = [];
    const gateA = await createPhoneTrustGate({
      callId: "mid-await-unlock",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmtA.verifier,
      throttle: throttleA,
      now: () => START_MS,
      onAuthUpgrade: (event) => upgradesA.push(event),
    });

    const unlockInFlight = gateA.handleCallerUtterance(PASSPHRASE);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    throttleA.recordFailedAttempt(syntheticOwner, "sibling-1");
    throttleA.recordFailedAttempt(syntheticOwner, "sibling-2");
    expect(throttleA.checkStatus(syntheticOwner).inCooldown).toBe(true);
    scrubPending.resolve();

    const resA = await unlockInFlight;
    expect(resA).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "cooldown",
      authState: "owner_locked",
      trustTier: "external_phone",
    });
    expect(gateA.authState).toBe("owner_locked");
    expect(gateA.verificationCue).toBeUndefined();
    expect(upgradesA).toEqual([]);
    expect(throttleA.checkStatus(syntheticOwner).inCooldown).toBe(true);

    // Subcase B: wrong passphrase paused in verifySpokenUtterance while sibling call activates cooldown
    const verifyPending = Promise.withResolvers<void>();
    const fmtB = makeVerifier({ onVerify: () => verifyPending.promise });
    const throttleB = new PhoneAuthThrottle({
      maxFailedAttempts: 2,
      cooldownScheduleMs: [5 * 60_000],
      now: () => START_MS,
    });
    const coordinatorB = new PhoneEnrolledDeviceUnlockCoordinator({ now: () => START_MS });
    const gateB = await createPhoneTrustGate({
      callId: "mid-await-fail",
      callerId: syntheticOwner,
      ownerPhoneNumbers: [syntheticOwner],
      askOwnerPassphrase: true,
      verifier: fmtB.verifier,
      throttle: throttleB,
      enrolledDeviceUnlock: coordinatorB,
      now: () => START_MS,
    });
    const challengeB = gateB.issueEnrolledDeviceUnlockChallenge("mac-owner-1")!;

    const failInFlight = gateB.handleCallerUtterance("wrong attempt");
    await Promise.resolve();
    await Promise.resolve();
    throttleB.recordFailedAttempt(syntheticOwner, "sibling-3");
    throttleB.recordFailedAttempt(syntheticOwner, "sibling-4");
    verifyPending.resolve();

    const resB = await failInFlight;
    expect(resB).toMatchObject({
      outcome: "locked_out",
      lockoutReason: "cooldown",
      authState: "owner_locked",
    });
    expect(gateB.lockedOut).toBe(true);
    // Outstanding enrolled-device challenge must also be revoked by cooldown lockout.
    expect(
      await gateB.unlockViaEnrolledDevice({
        callId: "mid-await-fail",
        enrolledDeviceId: "mac-owner-1",
        oneTimeChallengeNonce: challengeB.oneTimeChallengeNonce,
        deviceAuthenticated: true,
      }),
    ).toMatchObject({ outcome: "locked_out", lockoutReason: "cooldown" });
  });
});
