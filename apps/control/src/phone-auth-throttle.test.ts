import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_AUTH_COOLDOWN_SCHEDULE_MS,
  DEFAULT_AUTH_THROTTLE_MAX_FAILED_ATTEMPTS,
  DEFAULT_AUTH_THROTTLE_WINDOW_MS,
  GLOBAL_OWNER_AUTH_SCOPE,
  InMemoryPhoneAuthThrottleStore,
  PhoneAuthThrottle,
  PhoneEnrolledDeviceUnlockCoordinator,
  SqlitePhoneAuthThrottleStore,
  maskCallerIdForAlert,
  ownerPhoneThrottleScope,
  type PhoneAuthSecurityAlert,
} from "./phone-auth-throttle.ts";

const OWNER_A = "+34600000111";
const OWNER_A_FORMATTED = "+34 600 000 111";
const OWNER_B = "+34600000222";
const BASE_MS = Date.parse("2026-12-19T10:00:00.000Z");

describe("PhoneAuthThrottle", () => {
  test("normalizes scope keys and masks caller IDs for discreet alerts", () => {
    expect(ownerPhoneThrottleScope(OWNER_A_FORMATTED)).toBe(`owner_phone:${OWNER_A}`);
    expect(ownerPhoneThrottleScope("not-e164")).toBeUndefined();
    expect(maskCallerIdForAlert(OWNER_A_FORMATTED)).toBe("***0111");
    expect(maskCallerIdForAlert(null)).toBeUndefined();
  });

  test("missing and failed alert sinks never acknowledge delivery or weaken lockout", () => {
    for (const onSecurityAlert of [
      undefined,
      () => false,
      () => {
        throw new Error("inbox unavailable");
      },
    ]) {
      const store = new InMemoryPhoneAuthThrottleStore();
      const config = { store, now: () => BASE_MS, maxFailedAttempts: 1, alertThresholdAttempts: 1 };
      const failed = new PhoneAuthThrottle({ ...config, onSecurityAlert });
      const result = failed.recordFailedAttempt(OWNER_A, "failed");
      expect(result.inCooldown).toBe(true);
      expect(result.alertEmitted).toBe(false);
      const alerts: PhoneAuthSecurityAlert[] = [];
      const recovered = new PhoneAuthThrottle({
        ...config,
        onSecurityAlert: (alert) => {
          alerts.push(alert);
          return true;
        },
      });
      for (const callId of ["next", "duplicate"]) {
        expect(recovered.checkStatus(OWNER_A, { callId, emitAlert: true }).inCooldown).toBe(true);
      }
      expect(alerts).toHaveLength(1);
    }
  });

  test("tracks rolling cross-call failed attempts, activates escalating cooldowns, and expires cleanly", () => {
    let now = BASE_MS;
    const alerts: PhoneAuthSecurityAlert[] = [];
    const throttle = new PhoneAuthThrottle({
      rollingWindowMs: DEFAULT_AUTH_THROTTLE_WINDOW_MS,
      maxFailedAttempts: DEFAULT_AUTH_THROTTLE_MAX_FAILED_ATTEMPTS,
      cooldownScheduleMs: DEFAULT_AUTH_COOLDOWN_SCHEDULE_MS,
      alertThresholdAttempts: 3,
      alertCooldownMs: 5 * 60_000,
      now: () => now,
      onSecurityAlert: (alert) => {
        alerts.push(alert);
        return true;
      },
    });

    // Call 1: 3 failed attempts -> warning alert fires once at attempt 3, not in cooldown yet.
    expect(throttle.recordFailedAttempt(OWNER_A, "call-1").inCooldown).toBe(false);
    expect(throttle.recordFailedAttempt(OWNER_A, "call-1").inCooldown).toBe(false);
    const third = throttle.recordFailedAttempt(OWNER_A_FORMATTED, "call-1");
    expect(third.inCooldown).toBe(false);
    expect(third.failedAttemptsInWindow).toBe(3);
    expect(third.remainingBudget).toBe(2);
    expect(third.alertEmitted).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("repeated_failed_attempts");
    expect(alerts[0]?.maskedCallerId).toBe("***0111");

    // Call 2 (5 min later, still inside 15m rolling window): 2 more failures hit 5 -> 5m cooldown!
    now += 5 * 60_000;
    const fourth = throttle.recordFailedAttempt(OWNER_A, "call-2");
    expect(fourth.inCooldown).toBe(false);
    expect(fourth.remainingBudget).toBe(1);
    // Alert cooldown elapsed (5m), so warning alert fires on attempt 4.
    expect(fourth.alertEmitted).toBe(true);
    expect(alerts).toHaveLength(2);

    now += 1_000;
    const fifth = throttle.recordFailedAttempt(OWNER_A, "call-2");
    expect(fifth.cooldownTriggered).toBe(true);
    expect(fifth.inCooldown).toBe(true);
    expect(fifth.remainingCooldownMs).toBe(5 * 60_000);
    expect(fifth.totalLockouts).toBe(1);
    // Rate-limited because an alert fired 1s earlier for the same scope.
    expect(fifth.alertEmitted).toBe(false);

    // Status during cooldown fails closed with remaining duration.
    now += 2 * 60_000;
    const midCooldown = throttle.checkStatus(OWNER_A, { callId: "call-3", emitAlert: true });
    expect(midCooldown.inCooldown).toBe(true);
    expect(midCooldown.remainingCooldownMs).toBe(3 * 60_000);

    // After 5 min cooldown expires, caller is no longer in cooldown.
    now += 3 * 60_000 + 1;
    const afterFirst = throttle.checkStatus(OWNER_A);
    expect(afterFirst.inCooldown).toBe(false);
    expect(afterFirst.totalLockouts).toBe(1);

    // Escalation tier 2: 5 more failures -> 30 min cooldown.
    let secondCooldownDecision;
    for (let i = 0; i < 5; i += 1) {
      now += 1_000;
      secondCooldownDecision = throttle.recordFailedAttempt(OWNER_A, `call-tier2-${i}`);
    }
    expect(secondCooldownDecision?.cooldownTriggered).toBe(true);
    expect(secondCooldownDecision?.remainingCooldownMs).toBe(30 * 60_000);
    expect(secondCooldownDecision?.totalLockouts).toBe(2);

    // Wait out 30 min cooldown, then trigger tier 3 -> 2 hour cooldown.
    now += 30 * 60_000 + 1;
    let thirdCooldownDecision;
    for (let i = 0; i < 5; i += 1) {
      now += 1_000;
      thirdCooldownDecision = throttle.recordFailedAttempt(OWNER_A, `call-tier3-${i}`);
    }
    expect(thirdCooldownDecision?.cooldownTriggered).toBe(true);
    expect(thirdCooldownDecision?.remainingCooldownMs).toBe(2 * 60 * 60_000);
    expect(thirdCooldownDecision?.totalLockouts).toBe(3);

    // Wait out 2h cooldown and record successful owner unlock -> resets escalation.
    now += 2 * 60 * 60_000 + 1;
    throttle.recordUnlockSuccess(OWNER_A);
    const afterReset = throttle.checkStatus(OWNER_A);
    expect(afterReset.inCooldown).toBe(false);
    expect(afterReset.totalLockouts).toBe(0);
    expect(afterReset.failedAttemptsInWindow).toBe(0);
  });

  test("rolling window ages out old failures so sporadic old typos do not accumulate forever", () => {
    let now = BASE_MS;
    const throttle = new PhoneAuthThrottle({
      rollingWindowMs: 15 * 60_000,
      maxFailedAttempts: 5,
      now: () => now,
    });

    for (let i = 0; i < 3; i += 1) {
      throttle.recordFailedAttempt(OWNER_A, "old-call");
    }
    expect(throttle.checkStatus(OWNER_A).failedAttemptsInWindow).toBe(3);

    // Advance past 15-minute rolling window.
    now += 15 * 60_000 + 1;
    expect(throttle.checkStatus(OWNER_A).failedAttemptsInWindow).toBe(0);
    expect(throttle.checkStatus(OWNER_A).remainingBudget).toBe(5);

    for (let i = 0; i < 2; i += 1) {
      const dec = throttle.recordFailedAttempt(OWNER_A, "new-call");
      expect(dec.inCooldown).toBe(false);
    }
    expect(throttle.checkStatus(OWNER_A).failedAttemptsInWindow).toBe(2);
  });

  test("global owner-auth budget stops alternating spoofed owner numbers", () => {
    let now = BASE_MS;
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 5,
      globalMaxFailedAttempts: 5,
      cooldownScheduleMs: [5 * 60_000],
      now: () => now,
    });

    // 3 failures spoofing OWNER_A + 2 failures spoofing OWNER_B -> global budget hits 5!
    throttle.recordFailedAttempt(OWNER_A, "call-a1");
    throttle.recordFailedAttempt(OWNER_A, "call-a2");
    throttle.recordFailedAttempt(OWNER_A, "call-a3");
    throttle.recordFailedAttempt(OWNER_B, "call-b1");
    const fifth = throttle.recordFailedAttempt(OWNER_B, "call-b2");

    expect(fifth.cooldownTriggered).toBe(true);
    expect(fifth.inCooldown).toBe(true);
    expect(throttle.checkStatus(OWNER_A).inCooldown).toBe(true);
    expect(throttle.checkStatus(OWNER_B).inCooldown).toBe(true);
    expect(throttle.checkStatus(OWNER_A).activeScopeKey).toBe(GLOBAL_OWNER_AUTH_SCOPE);
  });

  test("discreet security alerts are rate-limited and never expose full caller numbers or secrets", () => {
    let now = BASE_MS;
    const alerts: PhoneAuthSecurityAlert[] = [];
    const throttle = new PhoneAuthThrottle({
      maxFailedAttempts: 3,
      alertThresholdAttempts: 2,
      alertCooldownMs: 10 * 60_000,
      cooldownScheduleMs: [5 * 60_000],
      now: () => now,
      onSecurityAlert: (alert) => {
        alerts.push(alert);
        return true;
      },
    });

    throttle.recordFailedAttempt(OWNER_A, "call-1");
    throttle.recordFailedAttempt(OWNER_A, "call-1"); // triggers repeated_failed_attempts alert
    throttle.recordFailedAttempt(OWNER_A, "call-1"); // triggers cooldown (rate-limited)
    throttle.checkStatus(OWNER_A, { callId: "call-2", emitAlert: true }); // rate-limited

    expect(alerts).toHaveLength(1);
    const serialized = JSON.stringify(alerts);
    expect(serialized).not.toContain(OWNER_A);
    expect(alerts[0]?.maskedCallerId).toBe("***0111");

    // After alertCooldownMs passes, a new cooldown alert can fire again.
    now += 10 * 60_000;
    throttle.recordFailedAttempt(OWNER_A, "call-3");
    throttle.recordFailedAttempt(OWNER_A, "call-3");
    expect(alerts).toHaveLength(2);
  });

  test("SqlitePhoneAuthThrottleStore persists rolling attempts and cooldowns across restarts", () => {
    let now = BASE_MS;
    const db = new Database(":memory:");
    try {
      const store1 = new SqlitePhoneAuthThrottleStore(db);
      const throttle1 = new PhoneAuthThrottle({
        store: store1,
        maxFailedAttempts: 4,
        cooldownScheduleMs: [10 * 60_000, 30 * 60_000],
        now: () => now,
      });

      throttle1.recordFailedAttempt(OWNER_A, "before-restart-1");
      throttle1.recordFailedAttempt(OWNER_A, "before-restart-2");
      throttle1.recordFailedAttempt(OWNER_A, "before-restart-3");

      // Simulate daemon restart with a brand new store + throttle instance on the same SQLite DB.
      const store2 = new SqlitePhoneAuthThrottleStore(db);
      const throttle2 = new PhoneAuthThrottle({
        store: store2,
        maxFailedAttempts: 4,
        cooldownScheduleMs: [10 * 60_000, 30 * 60_000],
        now: () => now,
      });

      expect(store2.listScopes()).toEqual([`owner_phone:${OWNER_A}`, GLOBAL_OWNER_AUTH_SCOPE]);
      expect(throttle2.checkStatus(OWNER_A).failedAttemptsInWindow).toBe(3);

      const fourth = throttle2.recordFailedAttempt(OWNER_A, "after-restart-4");
      expect(fourth.cooldownTriggered).toBe(true);
      expect(fourth.inCooldown).toBe(true);
      expect(fourth.remainingCooldownMs).toBe(10 * 60_000);

      // Simulate another restart during cooldown.
      const throttle3 = new PhoneAuthThrottle({
        store: new SqlitePhoneAuthThrottleStore(db, { ensureSchema: false }),
        maxFailedAttempts: 4,
        cooldownScheduleMs: [10 * 60_000, 30 * 60_000],
        now: () => now,
      });
      expect(throttle3.checkStatus(OWNER_A).inCooldown).toBe(true);
      expect(throttle3.checkStatus(OWNER_A).totalLockouts).toBe(1);

      throttle3.resetScope(`owner_phone:${OWNER_A}`);
      expect(store2.get(`owner_phone:${OWNER_A}`)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("InMemoryPhoneAuthThrottleStore returns defensive copies", () => {
    const store = new InMemoryPhoneAuthThrottleStore();
    store.upsert({
      scopeKey: "owner_phone:+34600000111",
      windowStartedAt: BASE_MS,
      failedAttempts: [BASE_MS],
      cooldownUntil: null,
      totalLockouts: 0,
      lastAlertAt: null,
      updatedAt: BASE_MS,
    });
    const copy = store.get("owner_phone:+34600000111");
    expect(copy?.failedAttempts).toEqual([BASE_MS]);
    if (!copy) throw new Error("Expected stored record");
    (copy.failedAttempts as number[]).push(BASE_MS + 1);
    expect(store.get("owner_phone:+34600000111")?.failedAttempts).toEqual([BASE_MS]);
  });
});

describe("PhoneEnrolledDeviceUnlockCoordinator", () => {
  test("issues single-use call-bound challenge and verifies in constant time", () => {
    let now = BASE_MS;
    const coordinator = new PhoneEnrolledDeviceUnlockCoordinator({
      challengeTtlMs: 30_000,
      isEnrolledDevice: (id) => id === "mac-enrolled-1" || id === "android-enrolled-2",
      requireLocalUserPresence: true,
      now: () => now,
    });

    const challenge = coordinator.issueChallenge({
      callId: "call-100",
      enrolledDeviceId: "mac-enrolled-1",
    });
    expect(challenge.callId).toBe("call-100");
    expect(challenge.enrolledDeviceId).toBe("mac-enrolled-1");
    expect(challenge.oneTimeChallengeNonce).toMatch(/^[0-9a-f]{64}$/u);
    expect(challenge.expiresAtMs).toBe(BASE_MS + 30_000);

    // Reject unauthenticated device
    expect(
      coordinator.verifyAndConsume({
        callId: "call-100",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
        deviceAuthenticated: false,
        localUserPresenceVerified: true,
      }),
    ).toEqual({ ok: false, reason: "device_not_authenticated" });

    // Reject missing local user presence when required
    expect(
      coordinator.verifyAndConsume({
        callId: "call-100",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
        deviceAuthenticated: true,
        localUserPresenceVerified: false,
      }),
    ).toEqual({ ok: false, reason: "local_presence_required" });

    // Reject wrong callId
    expect(
      coordinator.verifyAndConsume({
        callId: "call-OTHER",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
        deviceAuthenticated: true,
        localUserPresenceVerified: true,
      }),
    ).toEqual({ ok: false, reason: "call_id_mismatch" });

    // Reject wrong enrolledDeviceId
    expect(
      coordinator.verifyAndConsume({
        callId: "call-100",
        enrolledDeviceId: "android-enrolled-2",
        oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
        deviceAuthenticated: true,
        localUserPresenceVerified: true,
      }),
    ).toEqual({ ok: false, reason: "device_id_mismatch" });

    // Reject wrong nonce
    expect(
      coordinator.verifyAndConsume({
        callId: "call-100",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: "0".repeat(64),
        deviceAuthenticated: true,
        localUserPresenceVerified: true,
      }),
    ).toEqual({ ok: false, reason: "challenge_nonce_mismatch" });

    // Valid approval succeeds once
    const ok = coordinator.verifyAndConsume({
      callId: "call-100",
      enrolledDeviceId: "mac-enrolled-1",
      oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
      deviceAuthenticated: true,
      localUserPresenceVerified: true,
    });
    expect(ok).toEqual({ ok: true, challenge });

    // Replay is rejected as reused
    expect(
      coordinator.verifyAndConsume({
        callId: "call-100",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: challenge.oneTimeChallengeNonce,
        deviceAuthenticated: true,
        localUserPresenceVerified: true,
      }),
    ).toEqual({ ok: false, reason: "challenge_reused" });
  });

  test("rejects expired challenges, unenrolled devices, and revoked/ended calls", () => {
    let now = BASE_MS;
    const coordinator = new PhoneEnrolledDeviceUnlockCoordinator({
      challengeTtlMs: 20_000,
      isEnrolledDevice: (id) => id === "mac-enrolled-1",
      now: () => now,
    });

    expect(() =>
      coordinator.issueChallenge({ callId: "call-1", enrolledDeviceId: "rogue-device" }),
    ).toThrow("Device is not an enrolled owner device");

    const c1 = coordinator.issueChallenge({
      callId: "call-exp",
      enrolledDeviceId: "mac-enrolled-1",
    });
    now += 20_000;
    expect(
      coordinator.verifyAndConsume({
        callId: "call-exp",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: c1.oneTimeChallengeNonce,
        deviceAuthenticated: true,
      }),
    ).toEqual({ ok: false, reason: "challenge_expired" });

    const c2 = coordinator.issueChallenge({
      callId: "call-ended",
      enrolledDeviceId: "mac-enrolled-1",
    });
    coordinator.revokeCall("call-ended");
    expect(
      coordinator.verifyAndConsume({
        callId: "call-ended",
        enrolledDeviceId: "mac-enrolled-1",
        oneTimeChallengeNonce: c2.oneTimeChallengeNonce,
        deviceAuthenticated: true,
      }),
    ).toEqual({ ok: false, reason: "call_ended" });
    expect(() =>
      coordinator.issueChallenge({ callId: "call-ended", enrolledDeviceId: "mac-enrolled-1" }),
    ).toThrow("ended call");
  });
});
