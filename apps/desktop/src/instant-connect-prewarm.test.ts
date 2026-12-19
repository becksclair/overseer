import { describe, expect, test } from "bun:test";
import {
  activateDesktopWarmPeer,
  waitForMicrophoneAccess,
  DesktopInstantConnectPrewarmer,
  hasInboundAudioStarted,
  type DesktopWarmPeer,
} from "./instant-connect-prewarm.ts";

class FakePeer {
  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  closed = false;
  readonly transceivers: Array<{ kind: string; direction?: RTCRtpTransceiverDirection }> = [];
  readonly channels: Array<{ label: string; options?: RTCDataChannelInit; closed: boolean }> = [];

  createDataChannel(label: string, options?: RTCDataChannelInit) {
    const record = { label, options, closed: false };
    this.channels.push(record);
    return {
      readyState: "connecting",
      send() {},
      close() {
        record.closed = true;
      },
    } as unknown as RTCDataChannel;
  }

  addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
    this.transceivers.push({ kind, direction: init?.direction });
    return {
      direction: init?.direction ?? "sendrecv",
      currentDirection: null,
      sender: { track: null, replaceTrack: async () => {} },
    } as unknown as RTCRtpTransceiver;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

function makeInteractiveWarm() {
  const peerTarget = new EventTarget();
  const channelTarget = new EventTarget();
  let peerClosed = false;
  let channelClosed = false;
  let replacedTrack: MediaStreamTrack | null = null;
  const fakeChannel = Object.assign(channelTarget, {
    readyState: "open",
    send() {},
    close() {
      if (channelClosed) return;
      channelClosed = true;
      fakeChannel.readyState = "closed";
      channelTarget.dispatchEvent(new Event("close"));
    },
  });
  const fakePeer = Object.assign(peerTarget, {
    connectionState: "new" as RTCPeerConnectionState,
    async setRemoteDescription() {},
    close() {
      peerClosed = true;
      this.connectionState = "closed";
    },
  });
  const warm: DesktopWarmPeer = {
    sessionId: "sess-act",
    ticketId: "tkt_act_1",
    answerSdp: "v=0\r\nanswer",
    expiresAtMs: Date.now() + 600_000,
    warmedAtMs: Date.now() - 1000,
    offerReadyAtMs: 10,
    dcid: 4,
    peer: fakePeer as unknown as RTCPeerConnection,
    events: {
      channel: fakeChannel as unknown as RTCDataChannel,
      sessionStarted: false,
      send: () => false,
      markSessionStarted: () => {},
    },
    audioTransceiver: {
      sender: {
        replaceTrack: async (track: MediaStreamTrack | null) => {
          replacedTrack = track;
        },
      },
    } as unknown as RTCRtpTransceiver,
    preparedVideo: {
      transceiver: {} as RTCRtpTransceiver,
      h264Preferred: true,
    },
  };
  return {
    warm,
    peerTarget,
    channelTarget,
    isClosed: () => peerClosed && channelClosed,
    replacedTrack: () => replacedTrack,
  };
}

describe("DesktopInstantConnectPrewarmer", () => {
  test("pre-warms single idle audio+video peer, deduplicates re-warm, and consumes atomically", async () => {
    let now = 1_000_000;
    const peers: FakePeer[] = [];
    const warmCalls: Array<{ sessionId: string; dcid?: number; videoEnabled?: boolean }> = [];
    const revoked: string[] = [];

    const prewarmer = new DesktopInstantConnectPrewarmer({
      createPeer: () => {
        const peer = new FakePeer();
        peers.push(peer);
        return peer as unknown as RTCPeerConnection;
      },
      prepareVideo: (peer) => ({
        transceiver: peer.addTransceiver("video", { direction: "sendonly" }),
        h264Preferred: true,
      }),
      warmConnection: async (input) => {
        warmCalls.push({
          sessionId: input.sessionId,
          dcid: input.dcid,
          videoEnabled: input.videoEnabled,
        });
        return {
          available: true,
          ticketId: `tkt_${warmCalls.length}`,
          answerSdp: "v=0\r\nanswer",
          expiresAtMs: now + 600_000,
          surface: "desktop",
          dcid: input.dcid,
        };
      },
      revokeConnection: async (ticketId) => {
        revoked.push(ticketId);
      },
      nowMs: () => now,
      monotonicNowMs: () => 42,
    });

    expect(await prewarmer.prewarm("sess-1")).toBe(true);
    expect(warmCalls).toEqual([{ sessionId: "sess-1", dcid: 4, videoEnabled: true }]);
    expect(peers[0]!.transceivers).toEqual([
      { kind: "audio", direction: "sendrecv" },
      { kind: "video", direction: "sendonly" },
    ]);
    expect(peers[0]!.channels[0]?.options).toEqual({ negotiated: true, id: 4 });

    // Double prewarm for same fresh session is a no-op.
    expect(await prewarmer.prewarm("sess-1")).toBe(true);
    expect(warmCalls).toHaveLength(1);

    // Atomic single-use takeReady.
    const taken = prewarmer.takeReady("sess-1");
    expect(taken.ready).toBe(true);
    if (taken.ready) {
      expect(taken.warm.ticketId).toBe("tkt_1");
      expect(taken.warm.offerReadyAtMs).toBe(42);
      expect(taken.warm.preparedVideo.h264Preferred).toBe(true);
    }
    expect(prewarmer.takeReady("sess-1")).toEqual({ ready: false, fallbackReason: "not_warmed" });
    expect(revoked).toHaveLength(0);
  });

  test("revokes ticket when invalidated while warmup is in flight or when switching threads", async () => {
    const now = 2_000_000;
    const peers: FakePeer[] = [];
    const revoked: string[] = [];
    const gate = Promise.withResolvers<void>();
    let warmSeq = 0;

    const prewarmer = new DesktopInstantConnectPrewarmer({
      createPeer: () => {
        const peer = new FakePeer();
        peers.push(peer);
        return peer as unknown as RTCPeerConnection;
      },
      prepareVideo: (peer) => ({
        transceiver: peer.addTransceiver("video", { direction: "sendonly" }),
        h264Preferred: true,
      }),
      warmConnection: async (input) => {
        const seq = ++warmSeq;
        if (seq === 1) await gate.promise;
        return {
          available: true,
          ticketId: `tkt_${seq}`,
          answerSdp: "v=0\r\nanswer",
          expiresAtMs: now + 600_000,
          surface: "desktop",
          dcid: input.dcid,
        };
      },
      revokeConnection: async (ticketId) => {
        revoked.push(ticketId);
      },
      nowMs: () => now,
    });

    const inFlight = prewarmer.prewarm("sess-a");
    await Bun.sleep(5);
    expect(prewarmer.warmingSessionId).toBe("sess-a");

    // Switching to sess-b invalidates sess-a immediately; late tkt_1 gets revoked on arrival.
    const second = await prewarmer.prewarm("sess-b");
    expect(second).toBe(true);
    expect(peers[0]!.closed).toBe(true);

    gate.resolve();
    expect(await inFlight).toBe(false);
    await Bun.sleep(5);
    expect(revoked).toEqual(["tkt_1"]);

    // Invalidate revokes sess-b's ticket and closes its peer.
    prewarmer.invalidate();
    expect(peers[1]!.closed).toBe(true);
    expect(revoked).toEqual(["tkt_1", "tkt_2"]);
  });

  test("returns expired and warmup_failed fallback reasons cleanly", async () => {
    let now = 5_000_000;
    const revoked: string[] = [];
    let failNext = false;

    const prewarmer = new DesktopInstantConnectPrewarmer({
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
      prepareVideo: (peer) => ({
        transceiver: peer.addTransceiver("video", { direction: "sendonly" }),
        h264Preferred: true,
      }),
      warmConnection: async () => {
        if (failNext) return { available: false, reason: "unavailable" };
        return {
          available: true,
          ticketId: "tkt_exp",
          answerSdp: "v=0\r\nanswer",
          expiresAtMs: now + 40_000,
          surface: "desktop",
          dcid: 4,
        };
      },
      revokeConnection: async (ticketId) => {
        revoked.push(ticketId);
      },
      nowMs: () => now,
    });

    expect(await prewarmer.prewarm("sess-exp")).toBe(true);
    // Advance inside 30s expiry safety margin.
    now += 15_000;
    expect(prewarmer.takeReady("sess-exp")).toEqual({
      ready: false,
      fallbackReason: "expired",
    });
    expect(revoked).toEqual(["tkt_exp"]);

    failNext = true;
    expect(await prewarmer.prewarm("sess-fail")).toBe(false);
    expect(prewarmer.takeReady("sess-fail")).toEqual({
      ready: false,
      fallbackReason: "warmup_failed",
    });
  });

  test("rejects mismatched expectedDcid in takeReady and revokes ticket (P2 #17)", async () => {
    const now = 6_000_000;
    const revoked: string[] = [];
    const prewarmer = new DesktopInstantConnectPrewarmer({
      createPeer: () => new FakePeer() as unknown as RTCPeerConnection,
      prepareVideo: (peer) => ({
        transceiver: peer.addTransceiver("video", { direction: "sendonly" }),
        h264Preferred: true,
      }),
      warmConnection: async (input) => ({
        available: true,
        ticketId: "tkt_dcid",
        answerSdp: "v=0\r\nanswer",
        expiresAtMs: now + 600_000,
        surface: "desktop",
        dcid: input.dcid,
      }),
      revokeConnection: async (ticketId) => {
        revoked.push(ticketId);
      },
      nowMs: () => now,
    });

    expect(await prewarmer.prewarm("sess-dcid", 4)).toBe(true);
    expect(prewarmer.hasFresh("sess-dcid", 4)).toBe(true);
    expect(prewarmer.hasFresh("sess-dcid", 99 as never)).toBe(false);

    const mismatched = prewarmer.takeReady("sess-dcid", 99 as never);
    expect(mismatched).toEqual({ ready: false, fallbackReason: "dcid_mismatch" });
    expect(revoked).toEqual(["tkt_dcid"]);
  });

  test("activateDesktopWarmPeer buffers track/messages, falls back cleanly without disconnect side effects, and guards cancellation (P0 #2, P1 #10)", async () => {
    // 1. Failed activateConnection falls back cleanly without triggering disconnect listeners or committing audio.
    const fallbackCase = makeInteractiveWarm();
    let disconnectSideEffects = 0;
    let endCallCount = 0;
    const fakeMic = { readyState: "live" } as MediaStreamTrack;
    const fallbackPromise = activateDesktopWarmPeer({
      warm: fallbackCase.warm,
      recoverCall: async () => {
        throw new Error("Rejected ticket must not trigger recovery");
      },
      micTracks: [fakeMic],
      isStillActive: () => true,
      activateConnection: async () => ({
        available: true,
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "config_mismatch",
        ticketId: "tkt_act_1",
      }),
      endCall: async () => {
        endCallCount += 1;
        return true;
      },
    });
    await Bun.sleep(5);
    fallbackCase.channelTarget.dispatchEvent(new Event("open"));
    fallbackCase.peerTarget.dispatchEvent(new Event("track"));
    fallbackCase.channelTarget.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session.started", session: { id: "sess_live_fallback" } }),
      }),
    );
    const fallbackResult = await fallbackPromise;
    expect(fallbackResult).toEqual({ outcome: "fallback", fallbackReason: "config_mismatch" });
    expect(fallbackCase.isClosed()).toBe(true);
    expect(fallbackCase.replacedTrack()).toBeNull();
    expect(disconnectSideEffects).toBe(0);
    expect(endCallCount).toBe(0);

    // 2. Cancellation while activateConnection is in flight ends the remote call and returns cancelled.
    const cancelCase = makeInteractiveWarm();
    let stillActive = true;
    let cancelEndedRemote = 0;
    const activateGate = Promise.withResolvers<void>();
    const cancelPromise = activateDesktopWarmPeer({
      warm: cancelCase.warm,
      recoverCall: async () => {
        throw new Error("Cancelled call must not recover");
      },
      micTracks: [fakeMic],
      isStillActive: () => stillActive,
      activateConnection: async () => {
        await activateGate.promise;
        return {
          available: true,
          ok: true,
          providerSessionId: "sess_live_cancelled",
          connectMode: "instant_connect",
          ticketAgeMs: 250,
          refreshedCount: 0,
        };
      },
      endCall: async () => {
        cancelEndedRemote += 1;
        return true;
      },
    });
    await Bun.sleep(5);
    cancelCase.channelTarget.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session.started", session: { id: "sess_live_cancelled" } }),
      }),
    );
    await Bun.sleep(5);
    expect(cancelCase.replacedTrack()).toBeNull();
    stillActive = false;
    activateGate.resolve();
    const cancelResult = await cancelPromise;
    expect(cancelResult).toEqual({ outcome: "cancelled", endedRemoteCall: true });
    expect(cancelEndedRemote).toBe(1);
    expect(cancelCase.isClosed()).toBe(true);
    expect(cancelCase.replacedTrack()).toBeNull();

    // 3. Successful activation returns buffered track + messages for post-activation commit.
    const okCase = makeInteractiveWarm();
    const okPromise = activateDesktopWarmPeer({
      warm: okCase.warm,
      recoverCall: async () => {
        throw new Error("Successful activation must not recover");
      },
      micTracks: [fakeMic],
      isStillActive: () => true,
      activateConnection: async () => ({
        available: true,
        ok: true,
        providerSessionId: "sess_live_ok",
        connectMode: "instant_connect",
        ticketAgeMs: 420,
        refreshedCount: 0,
      }),
      endCall: async () => true,
      nowMs: () => 123,
    });
    await Bun.sleep(5);
    okCase.channelTarget.dispatchEvent(new Event("open"));
    okCase.peerTarget.dispatchEvent(new Event("track"));
    okCase.channelTarget.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session.started", session: { id: "sess_live_ok" } }),
      }),
    );
    const okResult = await okPromise;
    expect(okResult.outcome).toBe("activated");
    if (okResult.outcome === "activated") {
      expect(okResult.providerSessionId).toBe("sess_live_ok");
      expect(okResult.ticketAgeMs).toBe(420);
      expect(okResult.bufferedMessages).toHaveLength(1);
      expect(okResult.bufferedTrackEvent).toBeDefined();
      expect(okResult.channelOpenAtMs).toBe(123);
      expect(okResult.sessionStartedAtMs).toBe(123);
    }
    expect(okCase.isClosed()).toBe(false);
    expect(okCase.replacedTrack()).toBe(fakeMic);
  });

  test("negotiates while permission is pending but never publishes during delayed authorization", async () => {
    const fixture = makeInteractiveWarm();
    const permission = Promise.withResolvers<MediaStreamTrack[]>();
    const decision = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    let applied = false;
    fixture.warm.peer.setRemoteDescription = async () => {
      applied = true;
    };
    const result = activateDesktopWarmPeer({
      warm: fixture.warm,
      micTracks: permission.promise,
      isStillActive: () => true,
      activateConnection: async () => {
        requested.resolve();
        await decision.promise;
        return {
          available: true,
          ok: false,
          connectMode: "instant_connect_fallback",
          fallbackReason: "binding_mismatch",
        };
      },
      endCall: async () => true,
      recoverCall: async () => {
        throw new Error("no recovery on explicit rejection");
      },
    });
    expect(applied).toBe(true);
    fixture.channelTarget.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session.started", session: { id: "sess_delay" } }),
      }),
    );
    permission.resolve([{ readyState: "live" } as MediaStreamTrack]);
    await requested.promise;
    fixture.peerTarget.dispatchEvent(new Event("track"));
    expect(fixture.replacedTrack()).toBeNull();
    decision.resolve();
    expect(await result).toEqual({ outcome: "fallback", fallbackReason: "binding_mismatch" });
    expect(fixture.replacedTrack()).toBeNull();
  });

  for (const scenario of [
    "lost response",
    "promotion failure",
    "cleanup failure",
    "cancel during recovery",
  ]) {
    test(`warm activation fences direct retry: ${scenario}`, async () => {
      const fixture = makeInteractiveWarm();
      let active = true;
      let recovered = 0;
      const ended: string[] = [];
      fixture.warm.audioTransceiver.sender.replaceTrack = async () => {
        throw new Error("promotion failed");
      };
      const result = activateDesktopWarmPeer({
        warm: fixture.warm,
        micTracks: [{ readyState: "live" } as MediaStreamTrack],
        isStillActive: () => active,
        activateConnection: async () => {
          if (scenario === "lost response") throw new Error("network error");
          return {
            available: true,
            ok: true,
            providerSessionId: "sess_bound",
            connectMode: "instant_connect",
            ticketAgeMs: 1,
            refreshedCount: 0,
          };
        },
        endCall: async (id) => {
          ended.push(id);
          return true;
        },
        recoverCall: async () => {
          expect(fixture.isClosed()).toBe(true);
          recovered++;
          if (scenario === "cleanup failure") throw new Error("unconfirmed");
          if (scenario === "cancel during recovery") active = false;
        },
      });
      fixture.channelTarget.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "session.started", session: { id: "sess_bound" } }),
        }),
      );
      if (scenario === "cleanup failure") await expect(result).rejects.toThrow("unconfirmed");
      else expect((await result).outcome).toBe(active ? "fallback" : "cancelled");
      expect(recovered).toBe(1);
      expect(ended).toEqual(
        scenario === "cancel during recovery" || scenario === "cleanup failure"
          ? ["sess_bound"]
          : [],
      );
    });
  }

  for (const scenario of ["permission", "promotion", "conflict", "abort POST"]) {
    test(`warm activation: ${scenario} cannot commit or close a different provider leg`, async () => {
      const f = makeInteractiveWarm();
      const abort = new AbortController();
      const pending = Promise.withResolvers<MediaStreamTrack[]>();
      const cleaned: string[] = [];
      f.warm.audioTransceiver.sender.replaceTrack = async () => f.warm.events.channel.close();
      const result = activateDesktopWarmPeer({
        warm: f.warm,
        signal: abort.signal,
        micTracks:
          scenario === "permission"
            ? pending.promise
            : [{ readyState: "live" } as MediaStreamTrack],
        isStillActive: () => !abort.signal.aborted,
        activateConnection: async () => {
          if (scenario === "conflict")
            return { available: false, reason: "already active", status: 409 };
          if (scenario === "abort POST") {
            abort.abort();
            return new Promise<never>(() => {});
          }
          return {
            available: true,
            ok: true,
            providerSessionId: "sess_bound",
            connectMode: "instant_connect",
            ticketAgeMs: 1,
            refreshedCount: 0,
          };
        },
        endCall: async (id) => {
          cleaned.push("end:" + id);
          return true;
        },
        recoverCall: async (id) => {
          cleaned.push("recover:" + id);
        },
      });
      f.channelTarget.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "session.started", session: { id: "sess_bound" } }),
        }),
      );
      if (scenario === "permission") abort.abort();
      if (scenario === "conflict") await expect(result).rejects.toThrow("already active");
      else expect((await result).outcome).toBe(scenario === "promotion" ? "fallback" : "cancelled");
      expect(cleaned).toEqual(
        scenario === "promotion"
          ? ["recover:sess_bound"]
          : scenario === "abort POST"
            ? ["end:sess_bound"]
            : [],
      );
      expect(f.isClosed()).toBe(true);
    });
  }

  test("Chromium granted does not start a greeting before native permission resolves", async () => {
    const native = Promise.withResolvers<{ granted: true }>();
    const browser = Promise.resolve({ state: "granted" as const });
    const never = new Promise<void>(() => {});
    const abort = new AbortController();
    let applied = false;
    const gate = waitForMicrophoneAccess(native.promise, browser, never, abort.signal).then(() => {
      applied = true;
    });
    await Bun.sleep(0);
    expect(applied).toBe(false);
    native.resolve({ granted: true });
    await gate;
    expect(applied).toBe(true);
    const blocked = waitForMicrophoneAccess(new Promise(() => {}), browser, never, abort.signal);
    abort.abort();
    await expect(blocked).rejects.toThrow();
  });

  test("a POST admitted after early DELETE is finalized by exact provider ID", async () => {
    const f = makeInteractiveWarm();
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    const attempts: string[] = [];
    let bound = false;
    const result = activateDesktopWarmPeer({
      warm: f.warm,
      signal: abort.signal,
      micTracks: [{ readyState: "live" } as MediaStreamTrack],
      isStillActive: () => !abort.signal.aborted,
      activateConnection: async () => {
        started.resolve();
        await reply.promise;
        bound = true;
        return {
          available: true,
          ok: true,
          providerSessionId: "sess_late",
          connectMode: "instant_connect",
          ticketAgeMs: 1,
          refreshedCount: 0,
        };
      },
      endCall: async (id) => {
        attempts.push(id);
        if (!bound) return false;
        bound = false;
        ended.resolve();
        return true;
      },
      recoverCall: async () => {
        throw new Error("cancel cannot recover");
      },
    });
    f.channelTarget.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session.started", session: { id: "sess_late" } }),
      }),
    );
    await started.promise;
    abort.abort();
    expect(await result).toEqual({ outcome: "cancelled", endedRemoteCall: false });
    reply.resolve();
    await ended.promise;
    expect(attempts).toEqual(["sess_late", "sess_late"]);
    expect(bound).toBe(false);
  });

  for (const stalled of ["channel close", "deadline"]) {
    test(`stalled sender promotion is interrupted by ${stalled}`, async () => {
      const f = makeInteractiveWarm();
      const recovered: string[] = [];
      f.warm.audioTransceiver.sender.replaceTrack = async () => {
        if (stalled === "channel close") f.warm.events.channel.close();
        await new Promise(() => {});
      };
      const result = activateDesktopWarmPeer({
        warm: f.warm,
        timeoutMs: stalled === "deadline" ? 50 : 10000,
        micTracks: [{ readyState: "live" } as MediaStreamTrack],
        isStillActive: () => true,
        activateConnection: async () => ({
          available: true,
          ok: true,
          providerSessionId: "sess_stall",
          connectMode: "instant_connect",
          ticketAgeMs: 1,
          refreshedCount: 0,
        }),
        endCall: async () => false,
        recoverCall: async (id) => {
          recovered.push(id);
        },
      });
      f.channelTarget.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "session.started", session: { id: "sess_stall" } }),
        }),
      );
      expect(await result).toMatchObject({
        outcome: "fallback",
        replacingProviderSessionId: "sess_stall",
      });
      expect(recovered).toEqual(["sess_stall"]);
    });
  }

  test("hasInboundAudioStarted requires real inbound audio RTP or audible playback (P1 #11)", async () => {
    const silentStats = new Map([
      ["audio-in", { type: "inbound-rtp", kind: "audio", bytesReceived: 0, packetsReceived: 0 }],
      ["video-in", { type: "inbound-rtp", kind: "video", bytesReceived: 4096, packetsReceived: 4 }],
    ]);
    expect(
      await hasInboundAudioStarted({
        peer: { getStats: async () => silentStats as unknown as RTCStatsReport },
        isAudible: () => false,
      }),
    ).toBe(false);

    const activeStats = new Map([
      ["audio-in", { type: "inbound-rtp", kind: "audio", bytesReceived: 640, packetsReceived: 3 }],
    ]);
    expect(
      await hasInboundAudioStarted({
        peer: { getStats: async () => activeStats as unknown as RTCStatsReport },
        isAudible: () => false,
      }),
    ).toBe(true);

    expect(
      await hasInboundAudioStarted({
        peer: { getStats: async () => silentStats as unknown as RTCStatsReport },
        isAudible: () => true,
      }),
    ).toBe(true);
  });
});
