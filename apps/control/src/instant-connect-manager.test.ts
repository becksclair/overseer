import { describe, expect, test } from "bun:test";
import {
  CallConnectLatencyStore,
  InstantConnectManager,
  type InstantConnectClientLike,
  type InstantConnectTimerHandle,
  type ManagedInstantConnectRefreshResult,
  type ManagedInstantConnectTicket,
} from "./instant-connect-manager.ts";

const OFFER_SDP =
  "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111";
const ANSWER_SDP =
  "v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111";
const TTL_MS = 18_000 * 1_000;

interface ScheduledTimer extends InstantConnectTimerHandle {
  id: number;
  runAtMs: number;
  delayMs: number;
  callback: () => void;
  cleared: boolean;
  unrefCalled: boolean;
}

function createFakeClock(startMs = 1_797_687_583_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  return {
    now: () => nowMs,
    activeTimers: () => Array.from(timers.values()).filter((t) => !t.cleared),
    setTimer(callback: () => void, delayMs: number): InstantConnectTimerHandle {
      const id = nextId++;
      const handle: ScheduledTimer = {
        id,
        runAtMs: nowMs + delayMs,
        delayMs,
        callback,
        cleared: false,
        unrefCalled: false,
        unref() {
          handle.unrefCalled = true;
        },
      };
      timers.set(id, handle);
      return handle;
    },
    clearTimer(handle: InstantConnectTimerHandle): void {
      const scheduled = handle as ScheduledTimer;
      scheduled.cleared = true;
      timers.delete(scheduled.id);
    },
    async advanceBy(deltaMs: number): Promise<void> {
      const targetMs = nowMs + deltaMs;
      while (true) {
        const ready = Array.from(timers.values())
          .filter((t) => !t.cleared && t.runAtMs <= targetMs)
          .toSorted((a, b) => a.runAtMs - b.runAtMs);
        if (ready.length === 0) break;
        const next = ready[0]!;
        nowMs = next.runAtMs;
        timers.delete(next.id);
        next.callback();
        await Promise.resolve();
        await Promise.resolve();
      }
      nowMs = targetMs;
    },
  };
}

function createMockClient(
  clock: ReturnType<typeof createFakeClock>,
  overrides: Partial<InstantConnectClientLike> = {},
) {
  let seq = 1;
  const created: string[] = [];
  const refreshed: string[] = [];
  const revoked: string[] = [];

  const client: InstantConnectClientLike = {
    createTicket:
      overrides.createTicket ??
      (async (input) => {
        const id = `ticket_${seq++}`;
        created.push(id);
        const now = clock.now();
        return {
          id,
          expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
          expiresAtMs: now + TTL_MS,
          createdAtMs: now,
          refreshedAtMs: now,
          answerSdp: ANSWER_SDP,
          transportType: "webrtc",
          ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
          startupMode: input.session ? "auto" : "server",
        };
      }),
    refreshTicket:
      overrides.refreshTicket ??
      (async (input): Promise<ManagedInstantConnectRefreshResult> => {
        refreshed.push(input.ticketId);
        const now = clock.now();
        const ticket: ManagedInstantConnectTicket = {
          id: input.ticketId,
          expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
          expiresAtMs: now + TTL_MS,
          createdAtMs: input.existingTicket?.createdAtMs ?? now,
          refreshedAtMs: now,
          answerSdp: input.existingTicket?.answerSdp ?? ANSWER_SDP,
          transportType: "webrtc",
          ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
          startupMode: input.session ? "auto" : "server",
        };
        return { outcome: "extended", status: 200, ticket };
      }),
    revokeTicket:
      overrides.revokeTicket ??
      (async (ticketId) => {
        revoked.push(ticketId);
        return { ticketId, revoked: true, alreadyGone: false, status: 204 };
      }),
  };

  return { client, created, refreshed, revoked };
}

describe("InstantConnectManager", () => {
  test("proactively refreshes at 80% TTL with unref'd timers and handles 201 ticket replacement", async () => {
    const clock = createFakeClock();
    const replacedEvents: Array<{ previousTicketId: string; nextId: string }> = [];
    let refreshCall = 0;

    const { client, refreshed } = createMockClient(clock, {
      refreshTicket: async (input) => {
        refreshCall += 1;
        refreshed.push(input.ticketId);
        const now = clock.now();
        if (refreshCall === 1) {
          return {
            outcome: "extended",
            status: 200,
            ticket: {
              id: input.ticketId,
              expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
              expiresAtMs: now + TTL_MS,
              createdAtMs: input.existingTicket?.createdAtMs ?? now,
              refreshedAtMs: now,
              answerSdp: ANSWER_SDP,
              transportType: "webrtc",
              dcid: input.dcid,
              startupMode: "auto",
            },
          };
        }
        return {
          outcome: "replaced",
          status: 201,
          previousTicketId: input.ticketId,
          ticket: {
            id: "ticket_replaced_201",
            expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
            expiresAtMs: now + TTL_MS,
            createdAtMs: now,
            refreshedAtMs: now,
            answerSdp: `${ANSWER_SDP}\r\na=sendrecv`,
            transportType: "webrtc",
            dcid: input.dcid,
            startupMode: "auto",
          },
        };
      },
    });

    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTicketReplaced: (event) =>
        replacedEvents.push({
          previousTicketId: event.previousTicketId,
          nextId: event.ticket.id,
        }),
    });

    const warmed = await manager.warmSession({
      sessionId: "sess-1",
      surface: "desktop",
      sdp: OFFER_SDP,
      dcid: 4,
      session: { model: "gpt-live-1.2" },
      configFingerprint: "fp-v1",
      warmedBriefing: "Initial briefing",
    });

    expect(warmed.id).toBe("ticket_1");
    expect(clock.activeTimers()).toHaveLength(1);
    // 80% of 5 hours = 4 hours (14,400,000 ms), timer must be unref'd.
    expect(clock.activeTimers()[0]!.delayMs).toBe(14_400_000);
    expect(clock.activeTimers()[0]!.unrefCalled).toBe(true);

    // Advance 4 hours -> 200 OK extend.
    await clock.advanceBy(14_400_000);
    expect(refreshed).toEqual(["ticket_1"]);
    expect(manager.peek("sess-1")?.ticketId).toBe("ticket_1");
    expect(manager.peek("sess-1")?.refreshedCount).toBe(1);

    // Advance another 4 hours -> 201 Created replace.
    await clock.advanceBy(14_400_000);
    expect(refreshed).toEqual(["ticket_1", "ticket_1"]);
    expect(replacedEvents).toEqual([
      { previousTicketId: "ticket_1", nextId: "ticket_replaced_201" },
    ]);
    expect(manager.peek("sess-1")?.ticketId).toBe("ticket_replaced_201");
    expect(manager.peek("sess-1")?.refreshedCount).toBe(2);

    await manager.dispose();
  });

  test("applies exponential backoff on transient refresh errors and evicts after fatal/exhausted errors", async () => {
    const clock = createFakeClock();
    const errors: Array<{ attempt: number; retryable: boolean }> = [];
    const invalidated: string[] = [];
    let attempts = 0;

    const { client, revoked } = createMockClient(clock, {
      refreshTicket: async (input) => {
        attempts += 1;
        if (attempts <= 2) {
          const err = Object.assign(new Error("503 upstream overloaded"), { retryable: true });
          throw err;
        }
        const now = clock.now();
        return {
          outcome: "extended",
          status: 200,
          ticket: {
            id: input.ticketId,
            expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
            expiresAtMs: now + TTL_MS,
            createdAtMs: input.existingTicket?.createdAtMs ?? now,
            refreshedAtMs: now,
            answerSdp: ANSWER_SDP,
            transportType: "webrtc",
            startupMode: "auto",
          },
        };
      },
    });

    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      baseBackoffMs: 5_000,
      maxRefreshRetries: 3,
      onBackgroundError: (ev) => errors.push({ attempt: ev.attempt, retryable: ev.retryable }),
      onTicketInvalidated: (ev) => invalidated.push(ev.reason),
    });

    await manager.warmSession({
      sessionId: "sess-retry",
      surface: "android",
      sdp: OFFER_SDP,
      session: { model: "gpt-live-1.2" },
    });

    // Trigger initial proactive refresh at 4h -> attempt 1 fails -> 5s backoff.
    await clock.advanceBy(14_400_000);
    expect(attempts).toBe(1);
    expect(clock.activeTimers()[0]!.delayMs).toBe(5_000);

    // Advance 5s -> attempt 2 fails -> 10s backoff (exponential!).
    await clock.advanceBy(5_000);
    expect(attempts).toBe(2);
    expect(clock.activeTimers()[0]!.delayMs).toBe(10_000);

    // Advance 10s -> attempt 3 succeeds -> failure counter resets and next proactive timer armed.
    await clock.advanceBy(10_000);
    expect(attempts).toBe(3);
    expect(manager.peek("sess-retry")?.consecutiveRefreshFailures).toBe(0);
    expect(manager.peek("sess-retry")?.refreshedCount).toBe(1);
    expect(errors).toEqual([
      { attempt: 1, retryable: true },
      { attempt: 2, retryable: true },
    ]);

    // Non-retryable error evicts immediately.
    const fatalClock = createFakeClock();
    const fatalClient = createMockClient(fatalClock, {
      refreshTicket: async () => {
        throw Object.assign(new Error("401 unauthorized"), { retryable: false });
      },
    });
    const fatalManager = new InstantConnectManager({
      client: fatalClient.client,
      now: fatalClock.now,
      setTimer: fatalClock.setTimer,
      clearTimer: fatalClock.clearTimer,
      onTicketInvalidated: (ev) => invalidated.push(ev.reason),
    });
    await fatalManager.warmSession({
      sessionId: "sess-fatal",
      surface: "ios",
      sdp: OFFER_SDP,
    });
    await fatalClock.advanceBy(14_400_000);
    expect(fatalManager.peek("sess-fatal")).toBeNull();
    expect(fatalClient.revoked).toEqual(["ticket_1"]);
    expect(fatalManager.consumeTicket("sess-fatal")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "refresh_failed",
    });

    expect(revoked).toEqual([]);
    await manager.dispose();
    await fatalManager.dispose();
  });

  test("enforces single-use consumption, bounded 1-per-session cache, and invalidation hooks", async () => {
    const clock = createFakeClock();
    const { client, revoked } = createMockClient(clock);
    const manager = new InstantConnectManager({
      client,
      maxCachedSessions: 2,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Warming the same session twice revokes the previous ticket (max 1 active per session).
    await manager.warmSession({
      sessionId: "s1",
      surface: "desktop",
      sdp: OFFER_SDP,
      configFingerprint: "fp-1",
    });
    await manager.warmSession({
      sessionId: "s1",
      surface: "desktop",
      sdp: OFFER_SDP,
      configFingerprint: "fp-2",
      warmedBriefing: "Cached summary",
    });
    expect(manager.activeTicketCount).toBe(1);
    expect(revoked).toEqual(["ticket_1"]);

    // Consume succeeds once, then second consume returns already_consumed fallback.
    await clock.advanceBy(12_000);
    const first = manager.consumeTicket("s1", {
      expectedSurface: "desktop",
      expectedConfigFingerprint: "fp-2",
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.connectMode).toBe("instant_connect");
      expect(first.ticket.id).toBe("ticket_2");
      expect(first.ticketAgeMs).toBe(12_000);
      expect(first.warmedBriefing).toBe("Cached summary");
    }
    expect(manager.consumeTicket("s1")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "already_consumed",
    });

    // Invalidation hooks: persona, reset, settings, phone auth.
    await manager.warmSession({ sessionId: "s2", surface: "watch", sdp: OFFER_SDP });
    await manager.warmSession({ sessionId: "s3", surface: "android", sdp: OFFER_SDP });
    expect(manager.activeTicketCount).toBe(2);

    // Global LRU cap of 2 evicts s2 when s4 is warmed.
    await manager.warmSession({ sessionId: "s4", surface: "ios", sdp: OFFER_SDP });
    expect(manager.activeTicketCount).toBe(2);
    expect(manager.peek("s2")).toBeNull();
    expect(manager.consumeTicket("s2").ok).toBe(false);

    await manager.onPersonaChanged("s3");
    expect(manager.consumeTicket("s3")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "persona_changed",
    });

    await manager.onPhoneAuthChanged();
    expect(manager.activeTicketCount).toBe(0);
    expect(manager.consumeTicket("s4")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "phone_auth_changed",
    });

    // Config mismatch invalidates and returns clean fallback metadata.
    await manager.warmSession({
      sessionId: "s5",
      surface: "desktop",
      sdp: OFFER_SDP,
      dcid: 4,
      configFingerprint: "fp-old",
    });
    expect(manager.consumeTicket("s5", { expectedConfigFingerprint: "fp-new" })).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "config_mismatch",
      ticketId: "ticket_6",
    });

    // Settings change and session reset invalidations.
    await manager.warmSession({ sessionId: "s6", surface: "desktop", sdp: OFFER_SDP });
    await manager.onSessionReset("s6");
    expect(manager.consumeTicket("s6")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "session_reset",
    });

    await manager.warmSession({ sessionId: "s7", surface: "desktop", sdp: OFFER_SDP });
    await manager.onSettingsChanged();
    expect(manager.consumeTicket("s7")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "settings_changed",
    });

    await manager.dispose();
  });

  test("returns expired fallback when consuming a ticket within the expiry safety margin", async () => {
    const clock = createFakeClock();
    const { client, revoked } = createMockClient(clock);
    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      // Disable background refresh firing before expiry by advancing directly via a custom short-TTL ticket.
      expirySafetyMarginMs: 30_000,
    });

    await manager.warmSession({
      sessionId: "s-exp",
      surface: "watch",
      sdp: OFFER_SDP,
    });
    // Cancel pending refresh timer to simulate a missed wakeup before expiry.
    for (const timer of clock.activeTimers()) {
      clock.clearTimer(timer);
    }
    await clock.advanceBy(TTL_MS - 10_000);

    expect(manager.consumeTicket("s-exp")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "expired",
      ticketId: "ticket_1",
    });
    expect(revoked).toEqual(["ticket_1"]);
    await manager.dispose();
  });
});

describe("CallConnectLatencyStore", () => {
  test("maintains bounded per-surface ring buffers and computes before/after comparisons", () => {
    const store = new CallConnectLatencyStore(3);

    for (let i = 0; i < 5; i += 1) {
      store.record({
        surface: "desktop",
        connectMode: "direct",
        recordedAt: `2026-12-19T15:00:0${i}.000Z`,
        tapToSessionStartedMs: 1_500 + i * 100,
        tapToFirstAudioMs: 1_800 + i * 100,
      });
    }
    // Capacity is 3 -> keeps last 3 values: 1700, 1800, 1900.
    expect(store.size("desktop")).toBe(3);
    expect(store.summarize({ surface: "desktop" }).tapToSessionStartedMs).toEqual({
      count: 3,
      minMs: 1700,
      p50Ms: 1800,
      p95Ms: 1890,
      maxMs: 1900,
    });

    store.record({
      surface: "watch",
      connectMode: "direct",
      recordedAt: "2026-12-19T15:01:00.000Z",
      tapToOfferReadyMs: 180,
      offerToAnswerAppliedMs: 820,
      tapToSessionStartedMs: 1_900,
    });
    store.record({
      surface: "watch",
      connectMode: "instant_connect",
      recordedAt: "2026-12-19T15:02:00.000Z",
      tapToOfferReadyMs: 0,
      offerToAnswerAppliedMs: 15,
      tapToSessionStartedMs: 680,
    });
    store.record({
      surface: "watch",
      connectMode: "instant_connect_fallback",
      fallbackReason: "expired",
      recordedAt: "2026-12-19T15:03:00.000Z",
      tapToSessionStartedMs: 1_850,
    });

    const report = store.compareBeforeAfter("watch");
    expect(report.direct.sampleCount).toBe(1);
    expect(report.instantConnect.sampleCount).toBe(1);
    expect(report.fallbackCount).toBe(1);
    expect(report.instantAttemptCount).toBe(2);
    expect(report.fallbackRatePct).toBe(50);
    expect(report.comparison.deltas.tapToSessionStartedMs.p50DeltaMs).toBe(-1220);
    expect(report.comparison.deltas.tapToSessionStartedMs.p50ReductionPct).toBe(64.21);
  });
});
