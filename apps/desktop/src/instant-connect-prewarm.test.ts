import { describe, expect, test } from "bun:test";
import { DesktopInstantConnectPrewarmer } from "./instant-connect-prewarm.ts";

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
});
