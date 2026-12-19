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

  test("validates numeric constructor options against NaN/Infinity/negative values", () => {
    const clock = createFakeClock();
    const { client } = createMockClient(clock);

    const badConfigs = [
      { expirySafetyMarginMs: Number.NaN },
      { expirySafetyMarginMs: -1 },
      { minRefreshDelayMs: Number.NaN },
      { minRefreshDelayMs: 0 },
      { baseBackoffMs: Number.POSITIVE_INFINITY },
      { baseBackoffMs: 0 },
      { maxBackoffMs: Number.NaN },
      { maxBackoffMs: -5 },
      { maxRefreshRetries: Number.NaN },
      { maxRefreshRetries: -1 },
      { maxCachedSessions: Number.NaN },
      { maxCachedSessions: 0 },
    ];
    for (const bad of badConfigs) {
      expect(() => new InstantConnectManager({ client, ...bad })).toThrow(RangeError);
    }
  });

  test("clamps proactive refresh delay inside expiry safety margin and 32-bit timer max", async () => {
    const clock = createFakeClock();
    let customTtlMs = 30_500;
    const { client } = createMockClient(clock, {
      createTicket: async () => {
        const now = clock.now();
        return {
          id: `ticket_${customTtlMs}`,
          expiresAtSeconds: Math.floor((now + customTtlMs) / 1000),
          expiresAtMs: now + customTtlMs,
          createdAtMs: now,
          refreshedAtMs: now,
          answerSdp: ANSWER_SDP,
          transportType: "webrtc",
          startupMode: "auto",
        };
      },
    });

    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      expirySafetyMarginMs: 30_000,
      minRefreshDelayMs: 5_000,
    });

    // latestSafeDelayMs = 500 < minRefreshDelayMs (5_000): must schedule at 500ms, never past safety margin.
    await manager.warmSession({ sessionId: "short", surface: "desktop", sdp: OFFER_SDP });
    expect(clock.activeTimers()).toHaveLength(1);
    expect(clock.activeTimers()[0]!.delayMs).toBe(500);

    // Huge TTL > 24.8 days: must clamp to 2_147_483_647 to avoid setTimeout 32-bit overflow.
    customTtlMs = 5_000_000_000;
    await manager.warmSession({ sessionId: "huge", surface: "desktop", sdp: OFFER_SDP });
    const hugeTimer = clock.activeTimers().find((t) => t.delayMs > 500);
    expect(hugeTimer?.delayMs).toBe(2_147_483_647);

    await manager.dispose();
  });

  test("bounds fallback-reason LRU, prunes inactive generations, and trims sessionId consistently", async () => {
    const clock = createFakeClock();
    let resolveInFlight!: (ticket: ManagedInstantConnectTicket) => void;
    let interceptInFlight = false;
    const { client, revoked } = createMockClient(clock, {
      createTicket: async (input) => {
        if (interceptInFlight) {
          interceptInFlight = false;
          return await new Promise<ManagedInstantConnectTicket>((resolve) => {
            resolveInFlight = resolve;
          });
        }
        const now = clock.now();
        return {
          id: `ticket_${input.sdp.length}_${Math.random().toString(36).slice(2, 8)}`,
          expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
          expiresAtMs: now + TTL_MS,
          createdAtMs: now,
          refreshedAtMs: now,
          answerSdp: ANSWER_SDP,
          transportType: "webrtc",
          startupMode: "auto",
        };
      },
    });

    const manager = new InstantConnectManager({
      client,
      maxCachedSessions: 2, // fallback reason cap = 2 * 4 = 8
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Trimming across warmSession, peek, consumeTicket, and invalidateSession.
    await manager.warmSession({ sessionId: "  sess-trim  ", surface: "desktop", sdp: OFFER_SDP });
    expect(manager.peek("sess-trim")?.sessionId).toBe("sess-trim");
    expect(manager.peek("  sess-trim  ")?.sessionId).toBe("sess-trim");
    expect(manager.consumeTicket("  sess-trim  ").ok).toBe(true);

    await manager.warmSession({ sessionId: "sess-inv", surface: "desktop", sdp: OFFER_SDP });
    expect(await manager.invalidateSession("  sess-inv  ", "manual")).toBe(true);
    expect(manager.consumeTicket("sess-inv")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "manual",
    });

    // Exceed fallback-reason LRU cap (8): oldest fallback reason gets evicted back to "not_warmed".
    for (let i = 0; i < 10; i += 1) {
      await manager.invalidateSession(`hist-${i}`, "manual");
    }
    expect(manager.consumeTicket("hist-0").ok).toBe(false);
    expect((manager.consumeTicket("hist-0") as { fallbackReason: string }).fallbackReason).toBe(
      "not_warmed",
    );
    expect((manager.consumeTicket("hist-9") as { fallbackReason: string }).fallbackReason).toBe(
      "manual",
    );

    // Pruned generations: invalidateAll does NOT overwrite already-consumed session fallback reason,
    // while still superseding an in-flight warmSession.
    await manager.warmSession({ sessionId: "done-sess", surface: "desktop", sdp: OFFER_SDP });
    expect(manager.consumeTicket("done-sess").ok).toBe(true);

    interceptInFlight = true;
    const inFlightPromise = manager.warmSession({
      sessionId: "inflight-sess",
      surface: "desktop",
      sdp: OFFER_SDP,
    });
    await manager.invalidateAll("settings_changed");

    // done-sess was pruned on consume -> keeps "already_consumed", not clobbered by "settings_changed".
    expect(manager.consumeTicket("done-sess")).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "already_consumed",
    });

    const now = clock.now();
    resolveInFlight({
      id: "ticket_late_superseded",
      expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
      expiresAtMs: now + TTL_MS,
      createdAtMs: now,
      refreshedAtMs: now,
      answerSdp: ANSWER_SDP,
      transportType: "webrtc",
      startupMode: "auto",
    });
    await expect(inFlightPromise).rejects.toThrow("superseded");
    await Promise.resolve();
    expect(revoked).toContain("ticket_late_superseded");

    await manager.dispose();
  });

  test("preserves offerSdp on 200 extend, isolates throwing callbacks, and uses true LRU on peek/refresh", async () => {
    const clock = createFakeClock();
    const refreshOffers: string[] = [];
    let refreshStep = 0;
    const updatedOfferSdp = `${OFFER_SDP}\r\na=mid:updated`;

    const { client, revoked } = createMockClient(clock, {
      refreshTicket: async (input) => {
        refreshOffers.push(input.sdp);
        refreshStep += 1;
        const now = clock.now();
        if (refreshStep === 1) {
          // 200 OK extend ignores overrides.sdp on wire; entry must keep original offerSdp.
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
        }
        if (refreshStep === 2) {
          // 201 replaced adopts the new offerSdp and triggers throwing onTicketReplaced.
          return {
            outcome: "replaced",
            status: 201,
            previousTicketId: input.ticketId,
            ticket: {
              id: "ticket_201_kept",
              expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
              expiresAtMs: now + TTL_MS,
              createdAtMs: now,
              refreshedAtMs: now,
              answerSdp: ANSWER_SDP,
              transportType: "webrtc",
              startupMode: "auto",
            },
          };
        }
        throw Object.assign(new Error("transient 503"), { retryable: true });
      },
    });

    const manager = new InstantConnectManager({
      client,
      maxCachedSessions: 2,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      resolveRefreshInput: () => {
        if (refreshStep === 0) return { sdp: updatedOfferSdp };
        if (refreshStep === 1) return null; // verifies entry.offerSdp was NOT overwritten on 200 OK
        return null;
      },
      onTicketReplaced: () => {
        throw new Error("listener boom on replace");
      },
      onBackgroundError: () => {
        throw new Error("listener boom on error");
      },
      onTicketInvalidated: () => {
        throw new Error("listener boom on invalidate");
      },
    });

    await manager.warmSession({ sessionId: "lru-a", surface: "desktop", sdp: OFFER_SDP });
    await manager.warmSession({ sessionId: "lru-b", surface: "desktop", sdp: OFFER_SDP });
    // Peek lru-a -> promotes lru-a to MRU, so inserting lru-c must evict lru-b (not lru-a)!
    expect(manager.peek("lru-a")?.sessionId).toBe("lru-a");
    await manager.warmSession({ sessionId: "lru-c", surface: "desktop", sdp: OFFER_SDP });
    expect(manager.peek("lru-a")).not.toBeNull();
    expect(manager.peek("lru-b")).toBeNull();
    expect(manager.peek("lru-c")).not.toBeNull();

    // Remove lru-c so only lru-a fires timers cleanly.
    await manager.invalidateSession("lru-c", "manual");

    // Step 1: 200 OK extend with override SDP -> offerSdp stays OFFER_SDP.
    await clock.advanceBy(14_400_000);
    // Step 2: 201 replaced with null override -> sends original OFFER_SDP (proving 200 OK didn't overwrite it),
    // and throwing onTicketReplaced does NOT revoke ticket_201_kept!
    await clock.advanceBy(14_400_000);
    expect(refreshOffers).toEqual([updatedOfferSdp, OFFER_SDP]);
    expect(manager.peek("lru-a")?.ticketId).toBe("ticket_201_kept");
    expect(revoked).not.toContain("ticket_201_kept");

    // Step 3: refresh fails with retryable error & throwing onBackgroundError -> retry timer still scheduled!
    await clock.advanceBy(14_400_000);
    expect(clock.activeTimers()).toHaveLength(1);
    expect(clock.activeTimers()[0]!.delayMs).toBe(5_000);

    await manager.dispose();
  });

  test("falls back on consume during in-flight refresh and preserves existing ticket if rewarm fails", async () => {
    const clock = createFakeClock();
    let createCalls = 0;
    let resolveRefresh!: (value: {
      outcome: "replaced";
      status: 201;
      previousTicketId: string;
      ticket: ManagedInstantConnectTicket;
    }) => void;

    const { client, revoked } = createMockClient(clock, {
      createTicket: async () => {
        createCalls += 1;
        if (createCalls === 2) {
          throw new Error("503 temporary create failure");
        }
        const now = clock.now();
        return {
          id: `ticket_rewarm_${createCalls}`,
          expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
          expiresAtMs: now + TTL_MS,
          createdAtMs: now,
          refreshedAtMs: now,
          answerSdp: ANSWER_SDP,
          transportType: "webrtc",
          startupMode: "auto",
        };
      },
      refreshTicket: async () =>
        await new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    });

    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 1. Rewarm fails -> previous valid ticket is NOT revoked and stays consumable!
    await manager.warmSession({ sessionId: "sess-keep", surface: "desktop", sdp: OFFER_SDP });
    await expect(
      manager.warmSession({ sessionId: "sess-keep", surface: "desktop", sdp: OFFER_SDP }),
    ).rejects.toThrow("503 temporary create failure");
    expect(revoked).toEqual([]);
    expect(manager.peek("sess-keep")?.ticketId).toBe("ticket_rewarm_1");
    const keptConsume = manager.consumeTicket("sess-keep");
    expect(keptConsume.ok).toBe(true);
    if (keptConsume.ok) {
      expect(keptConsume.ticket.id).toBe("ticket_rewarm_1");
    }

    // 2. Consume while proactive refresh is in flight -> falls back with "refresh_in_flight",
    // revokes old ticket AND revokes late 201 replacement without handing out a superseded ticket.
    await manager.warmSession({ sessionId: "sess-race", surface: "desktop", sdp: OFFER_SDP });
    // Advance to trigger #runRefresh (which blocks on resolveRefresh).
    await clock.advanceBy(14_400_000);
    const raceConsume = manager.consumeTicket("sess-race");
    expect(raceConsume).toEqual({
      ok: false,
      connectMode: "instant_connect_fallback",
      fallbackReason: "refresh_in_flight",
      ticketId: "ticket_rewarm_3",
    });

    const now = clock.now();
    resolveRefresh({
      outcome: "replaced",
      status: 201,
      previousTicketId: "ticket_rewarm_3",
      ticket: {
        id: "ticket_replaced_late",
        expiresAtSeconds: Math.floor((now + TTL_MS) / 1000),
        expiresAtMs: now + TTL_MS,
        createdAtMs: now,
        refreshedAtMs: now,
        answerSdp: ANSWER_SDP,
        transportType: "webrtc",
        startupMode: "auto",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(revoked).toContain("ticket_rewarm_3");
    expect(revoked).toContain("ticket_replaced_late");

    await manager.dispose();
  });

  test("distinguishes local invalidation from provider revocation, tracks unconfirmed 404/405/501 without spinning, and retries transient failures (Item #2)", async () => {
    const clock = createFakeClock();
    const revokeAttempts = new Map<string, number>();
    const modeByTicket = new Map<string, "404" | "503-then-204" | "503-always">();

    const { client } = createMockClient(clock, {
      revokeTicket: async (ticketId) => {
        const count = (revokeAttempts.get(ticketId) ?? 0) + 1;
        revokeAttempts.set(ticketId, count);
        const mode = modeByTicket.get(ticketId) ?? "404";
        if (mode === "404") {
          return {
            ticketId,
            revoked: false,
            confirmedAtProvider: false,
            unsupportedByProvider: true,
            alreadyGone: false,
            status: 404,
          };
        }
        if (mode === "503-then-204") {
          if (count <= 2) {
            throw Object.assign(new Error("503 upstream busy"), { status: 503, retryable: true });
          }
          return {
            ticketId,
            revoked: true,
            confirmedAtProvider: true,
            unsupportedByProvider: false,
            alreadyGone: false,
            status: 204,
          };
        }
        throw Object.assign(new Error("503 still down"), { status: 503, retryable: true });
      },
    });

    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      baseBackoffMs: 5_000,
      maxRevokeRetries: 2,
    });

    // 1. Live OpenAI 404 -> invalidatedLocally=true, revokedAtProvider=false, unsupportedByProvider=true, NO retry spin!
    const t404 = await manager.warmSession({
      sessionId: "sess-404",
      principalKey: "device:phone-1",
      surface: "android",
      mediaProfile: "audio",
      sdp: OFFER_SDP,
    });
    modeByTicket.set(t404.id, "404");
    const outcome404 = await manager.invalidateTicket(t404.id, "phone_auth_changed");
    expect(outcome404).toEqual({
      ticketId: t404.id,
      sessionId: "sess-404",
      principalKey: "device:phone-1",
      surface: "android",
      mediaProfile: "audio",
      invalidatedLocally: true,
      revokedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 404,
    });
    expect(manager.peek("sess-404")).toBeNull();
    expect(clock.activeTimers()).toHaveLength(0);
    expect(manager.listUnconfirmedRevocations()).toEqual([
      {
        ticketId: t404.id,
        sessionId: "sess-404",
        principalKey: "device:phone-1",
        surface: "android",
        reason: "phone_auth_changed",
        status: 404,
        unsupportedByProvider: true,
        retryable: false,
        attempts: 1,
        expiresAtMs: t404.expiresAtMs,
        lastAttemptAtMs: clock.now(),
      },
    ]);
    // Advancing 1 hour must NOT retry an unsupported 404!
    await clock.advanceBy(3_600_000);
    expect(revokeAttempts.get(t404.id)).toBe(1);
    expect(manager.diagnostics().unconfirmedRevocationCount).toBe(1);

    // 2. Retryable 503 -> bounded exponential backoff retries until 204 confirms & clears diagnostics!
    const tRecover = await manager.warmSession({
      sessionId: "sess-recover",
      principalKey: "admin",
      surface: "desktop",
      mediaProfile: "video",
      sdp: OFFER_SDP,
    });
    modeByTicket.set(tRecover.id, "503-then-204");
    const outcomeRecover = await manager.invalidateTicket(tRecover.id, "manual");
    expect(outcomeRecover?.invalidatedLocally).toBe(true);
    expect(outcomeRecover?.revokedAtProvider).toBe(false);
    expect(outcomeRecover?.unsupportedByProvider).toBe(false);
    expect(outcomeRecover?.retryable).toBe(true);
    expect(revokeAttempts.get(tRecover.id)).toBe(1);
    expect(manager.listUnconfirmedRevocations().some((r) => r.ticketId === tRecover.id)).toBe(true);

    // Retry 1 at +5s (still 503) -> schedules retry 2 at +10s -> succeeds with 204 and clears record.
    await clock.advanceBy(5_000);
    expect(revokeAttempts.get(tRecover.id)).toBe(2);
    await clock.advanceBy(10_000);
    expect(revokeAttempts.get(tRecover.id)).toBe(3);
    expect(manager.listUnconfirmedRevocations().some((r) => r.ticketId === tRecover.id)).toBe(
      false,
    );

    // 3. Exhausted retries stay in diagnostics with retryable=false until expiresAtMs passes.
    const tExhaust = await manager.warmSession({
      sessionId: "sess-exhaust",
      principalKey: "admin",
      surface: "desktop",
      mediaProfile: "video",
      sdp: OFFER_SDP,
    });
    modeByTicket.set(tExhaust.id, "503-always");
    await manager.invalidateTicket(tExhaust.id, "settings_changed");
    await clock.advanceBy(60_000);
    // Initial attempt (1) + maxRevokeRetries (2) = 3 total attempts, then stops.
    expect(revokeAttempts.get(tExhaust.id)).toBe(3);
    const exhaustedRecord = manager
      .listUnconfirmedRevocations()
      .find((r) => r.ticketId === tExhaust.id);
    expect(exhaustedRecord).toMatchObject({
      ticketId: tExhaust.id,
      unsupportedByProvider: false,
      retryable: false,
      attempts: 3,
      status: 503,
    });

    // Advance past expiresAtMs -> both t404 and tExhaust are pruned cleanly from diagnostics!
    await clock.advanceBy(TTL_MS);
    expect(manager.listUnconfirmedRevocations()).toEqual([]);
    expect(manager.diagnostics().unconfirmedRevocationCount).toBe(0);

    await manager.dispose();
  });

  test("supports simultaneous multi-device composite slots on one session without cross-eviction (Item #8)", async () => {
    const clock = createFakeClock();
    const { client, revoked } = createMockClient(clock);
    const manager = new InstantConnectManager({
      client,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 1. Desktop + Android + iPad + Watch ALL warm simultaneously on the SAME sessionId!
    const desktop = await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "admin",
      surface: "desktop",
      mediaProfile: "video",
      sdp: OFFER_SDP,
      configFingerprint: "fp-desktop",
    });
    const android = await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:phone-1",
      surface: "android",
      mediaProfile: "video",
      sdp: OFFER_SDP,
      configFingerprint: "fp-android",
    });
    const ipad = await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:ipad-1",
      surface: "ios",
      mediaProfile: "video",
      sdp: OFFER_SDP,
      configFingerprint: "fp-ipad",
    });
    const watch = await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:phone-1",
      surface: "watch",
      mediaProfile: "audio",
      sdp: OFFER_SDP,
      configFingerprint: "fp-watch",
    });

    expect(manager.activeTicketCount).toBe(4);
    expect(revoked).toEqual([]);
    expect(manager.listSessionTickets("sess-parent").map((t) => t.ticketId)).toEqual([
      desktop.id,
      android.id,
      ipad.id,
      watch.id,
    ]);

    // 2. Re-warming Watch replaces ONLY Watch without evicting Desktop, Android, or iPad!
    const watch2 = await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:phone-1",
      surface: "watch",
      mediaProfile: "audio",
      sdp: OFFER_SDP,
      configFingerprint: "fp-watch-2",
    });
    expect(manager.activeTicketCount).toBe(4);
    expect(revoked).toEqual([watch.id]);
    expect(manager.peekTicket(desktop.id)?.ticketId).toBe(desktop.id);
    expect(manager.peekTicket(android.id)?.ticketId).toBe(android.id);
    expect(manager.peekTicket(ipad.id)?.ticketId).toBe(ipad.id);
    expect(manager.peekTicket(watch2.id)?.ticketId).toBe(watch2.id);

    // 3. Revoking device:phone-1 invalidates ONLY Android & Watch; Desktop and iPad stay warm & consumable!
    const phoneOutcomes = await manager.invalidatePrincipal("device:phone-1", "phone_auth_changed");
    expect(phoneOutcomes.map((o) => o.ticketId).toSorted()).toEqual(
      [android.id, watch2.id].toSorted(),
    );
    expect(manager.activeTicketCount).toBe(2);
    expect(manager.peekTicket(android.id)).toBeNull();
    expect(manager.peekTicket(watch2.id)).toBeNull();
    expect(manager.peekTicket(desktop.id)?.ticketId).toBe(desktop.id);
    expect(manager.peekTicket(ipad.id)?.ticketId).toBe(ipad.id);

    // Consuming iPad atomically succeeds once and does NOT disturb Desktop!
    const ipadConsume = manager.consumeTicket("sess-parent", {
      ticketId: ipad.id,
      principalKey: "device:ipad-1",
      expectedSurface: "ios",
      mediaProfile: "video",
      expectedConfigFingerprint: "fp-ipad",
    });
    expect(ipadConsume.ok).toBe(true);
    if (ipadConsume.ok) {
      expect(ipadConsume.ticket.id).toBe(ipad.id);
    }
    expect(manager.peekTicket(desktop.id)?.ticketId).toBe(desktop.id);

    // Re-warm phone + watch + ipad so all 4 are warm, then invalidateSession clears ALL 4!
    await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:phone-1",
      surface: "android",
      mediaProfile: "video",
      sdp: OFFER_SDP,
    });
    await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:ipad-1",
      surface: "ios",
      mediaProfile: "video",
      sdp: OFFER_SDP,
    });
    await manager.warmSession({
      sessionId: "sess-parent",
      principalKey: "device:phone-1",
      surface: "watch",
      mediaProfile: "audio",
      sdp: OFFER_SDP,
    });
    expect(manager.activeTicketCount).toBe(4);
    expect(await manager.onSessionReset("sess-parent")).toBe(true);
    expect(manager.activeTicketCount).toBe(0);
    expect(manager.listSessionTickets("sess-parent")).toEqual([]);

    // Per-session slot cap (maxSlotsPerSession: 8) evicts only the oldest slot when exceeded.
    for (let i = 0; i < 9; i += 1) {
      await manager.warmSession({
        sessionId: "sess-cap",
        principalKey: `device:dev-${i}`,
        surface: "android",
        mediaProfile: "audio",
        sdp: OFFER_SDP,
      });
    }
    expect(manager.listSessionTickets("sess-cap")).toHaveLength(8);
    expect(
      manager.peek("sess-cap", {
        principalKey: "device:dev-0",
        surface: "android",
        mediaProfile: "audio",
      }),
    ).toBeNull();
    expect(
      manager.peek("sess-cap", {
        principalKey: "device:dev-8",
        surface: "android",
        mediaProfile: "audio",
      }),
    ).not.toBeNull();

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
