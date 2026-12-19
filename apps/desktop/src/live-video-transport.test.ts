import { describe, expect, test } from "bun:test";
import {
  canSendVideoOnTransceiver,
  createLiveVideoStatsPublisher,
  createLiveVideoTransport,
  friendlyScreenShareError,
  prepareVideoTransceiver,
  prioritizeH264Codecs,
  readOutboundVideoStats,
  type LiveVideoStatsPayload,
  type LiveVideoViewState,
  type RTCStatsReportLike,
  type VideoCodecCapabilityLike,
  type VideoPeerLike,
  type VideoSenderLike,
  type VideoStreamLike,
  type VideoTrackLike,
  type VideoTransceiverLike,
} from "./live-video-transport.ts";

class FakeVideoTrack implements VideoTrackLike {
  readonly id: string;
  readonly kind = "video";
  readonly label: string;
  readyState: "live" | "ended" = "live";
  stopCalls = 0;
  readonly #listeners = new Set<() => void>();

  constructor(id: string, label = id) {
    this.id = id;
    this.label = label;
  }

  stop() {
    this.stopCalls += 1;
    this.readyState = "ended";
  }

  addEventListener(type: "ended", listener: () => void, options?: { once?: boolean }) {
    if (type !== "ended") return;
    if (options?.once) {
      const wrapped = () => {
        this.#listeners.delete(wrapped);
        listener();
      };
      this.#listeners.add(wrapped);
      return;
    }
    this.#listeners.add(listener);
  }

  removeEventListener(type: "ended", listener: () => void) {
    if (type !== "ended") return;
    this.#listeners.delete(listener);
  }

  /** Simulates the browser/OS "Stop sharing" button or hardware unplug. */
  emitEnded() {
    this.readyState = "ended";
    for (const listener of this.#listeners) listener();
  }
}

class FakeVideoStream implements VideoStreamLike {
  readonly tracks: FakeVideoTrack[];

  constructor(...tracks: FakeVideoTrack[]) {
    this.tracks = tracks;
  }

  getTracks() {
    return this.tracks;
  }

  getVideoTracks() {
    return this.tracks;
  }
}

class FakeVideoSender implements VideoSenderLike {
  track: VideoTrackLike | null = null;
  readonly replaceHistory: Array<VideoTrackLike | null> = [];
  statsReport: RTCStatsReportLike | undefined;

  async replaceTrack(next: VideoTrackLike | null) {
    this.track = next;
    this.replaceHistory.push(next);
  }

  async getStats() {
    if (!this.statsReport) throw new Error("no sender stats");
    return this.statsReport;
  }
}

class FakeVideoTransceiver implements VideoTransceiverLike {
  readonly sender = new FakeVideoSender();
  readonly direction: RTCRtpTransceiverDirection;
  currentDirection: RTCRtpTransceiverDirection | null;
  codecPreferences: VideoCodecCapabilityLike[] | undefined;
  throwOnSetCodecPreferences = false;

  constructor(
    direction: RTCRtpTransceiverDirection = "sendonly",
    currentDirection: RTCRtpTransceiverDirection | null = null,
  ) {
    this.direction = direction;
    this.currentDirection = currentDirection;
  }

  setCodecPreferences(codecs: VideoCodecCapabilityLike[]) {
    if (this.throwOnSetCodecPreferences) throw new Error("setCodecPreferences unsupported");
    this.codecPreferences = [...codecs];
  }
}

class FakeVideoPeer implements VideoPeerLike {
  readonly transceivers: FakeVideoTransceiver[] = [];
  readonly addTransceiverCalls: Array<{ kind: string; init?: RTCRtpTransceiverInit }> = [];
  statsReport: RTCStatsReportLike | undefined;
  throwOnGetStats = false;

  addTransceiver(trackOrKind: string, init?: RTCRtpTransceiverInit): FakeVideoTransceiver {
    this.addTransceiverCalls.push({ kind: trackOrKind, init });
    const transceiver = new FakeVideoTransceiver(init?.direction ?? "sendrecv", null);
    this.transceivers.push(transceiver);
    return transceiver;
  }

  async getStats(): Promise<RTCStatsReportLike> {
    if (this.throwOnGetStats || !this.statsReport) throw new Error("stats unavailable");
    return this.statsReport;
  }
}

function statsReportOf(entries: Record<string, Record<string, unknown>>): RTCStatsReportLike {
  const map = new Map<string, unknown>(Object.entries(entries));
  return {
    forEach(cb) {
      map.forEach((value, key) => cb(value, key));
    },
    get(key) {
      return map.get(key);
    },
  };
}

const SAMPLE_CODECS: VideoCodecCapabilityLike[] = [
  { mimeType: "video/VP8", clockRate: 90000 },
  { mimeType: "video/rtx", clockRate: 90000, sdpFmtpLine: "apt=96" },
  { mimeType: "video/VP9", clockRate: 90000 },
  {
    mimeType: "video/H264",
    clockRate: 90000,
    sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  },
  {
    mimeType: "video/h264",
    clockRate: 90000,
    sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
  },
  { mimeType: "video/AV1", clockRate: 90000 },
];

describe("H.264 codec preference and pre-negotiation", () => {
  test("prioritizeH264Codecs moves video/H264 first, keeps RTX next, and preserves fallbacks", () => {
    const ordered = prioritizeH264Codecs(SAMPLE_CODECS);
    expect(ordered.map((c) => c.mimeType)).toEqual([
      "video/H264",
      "video/h264",
      "video/rtx",
      "video/VP8",
      "video/VP9",
      "video/AV1",
    ]);
    // Relative H.264 profile order is preserved.
    expect(ordered[0]?.sdpFmtpLine).toContain("42e01f");
    expect(ordered[1]?.sdpFmtpLine).toContain("4d001f");
  });

  test("prioritizeH264Codecs returns original order when H.264 is absent", () => {
    const noH264 = [
      { mimeType: "video/VP8", clockRate: 90000 },
      { mimeType: "video/VP9", clockRate: 90000 },
    ];
    expect(prioritizeH264Codecs(noH264)).toEqual(noH264);
  });

  test("prepareVideoTransceiver creates sendonly video transceiver with null track and H.264 first", () => {
    const peer = new FakeVideoPeer();
    const prepared = prepareVideoTransceiver(peer, {
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });

    expect(peer.addTransceiverCalls).toEqual([{ kind: "video", init: { direction: "sendonly" } }]);
    expect(prepared.h264Preferred).toBe(true);
    expect(prepared.transceiver.sender.track).toBeNull();
    expect(
      (prepared.transceiver as FakeVideoTransceiver).codecPreferences?.map((c) => c.mimeType),
    ).toEqual(["video/H264", "video/h264", "video/rtx", "video/VP8", "video/VP9", "video/AV1"]);
  });

  test("prepareVideoTransceiver gracefully no-ops when capabilities or setCodecPreferences are unavailable", () => {
    const peer = new FakeVideoPeer();
    const prepared = prepareVideoTransceiver(peer, { getCapabilities: () => undefined });
    expect(prepared.h264Preferred).toBe(false);
    expect(prepared.transceiver.sender.track).toBeNull();

    const throwingPeer: VideoPeerLike = {
      addTransceiver() {
        const t = new FakeVideoTransceiver("sendonly", null);
        t.throwOnSetCodecPreferences = true;
        return t;
      },
    };
    const fallback = prepareVideoTransceiver(throwingPeer, {
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });
    expect(fallback.h264Preferred).toBe(false);
    expect(fallback.transceiver.sender.track).toBeNull();
  });

  test("canSendVideoOnTransceiver allows only sendonly and sendrecv", () => {
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", "sendonly"))).toBe(true);
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", "sendrecv"))).toBe(true);
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", "inactive"))).toBe(false);
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", "recvonly"))).toBe(false);
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", "stopped"))).toBe(false);
    expect(canSendVideoOnTransceiver(new FakeVideoTransceiver("sendonly", null))).toBe(false);
    expect(canSendVideoOnTransceiver(undefined)).toBe(false);
  });
});

describe("zero-restart camera toggle and screen share switching", () => {
  test("starts idle with null video track, attaches camera without restart, and detaches + stops on off", async () => {
    const peer = new FakeVideoPeer();
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });
    const prepared = transport.preparePeer(peer);
    const transceiver = prepared.transceiver as FakeVideoTransceiver;
    transceiver.currentDirection = "sendonly";

    expect(await transport.bindPeer(peer, prepared)).toBe(true);
    expect(transceiver.sender.track).toBeNull();
    expect(transport.snapshot()).toMatchObject({
      source: "none",
      trackAttached: false,
      canSendVideo: true,
      h264Preferred: true,
      currentDirection: "sendonly",
    });

    const camTrack = new FakeVideoTrack("cam-1");
    expect(await transport.attachCameraTrack(camTrack)).toEqual({ attached: true });
    expect(transceiver.sender.track).toBe(camTrack);
    expect(transport.state().source).toBe("camera");
    expect(transport.state().trackAttached).toBe(true);

    await transport.detachCamera();
    expect(transceiver.sender.track).toBeNull();
    expect(camTrack.stopCalls).toBe(1);
    expect(transport.state().source).toBe("none");
    expect(transport.state().trackAttached).toBe(false);
  });

  test("guards track attachment when remote SDP answer rejects video (inactive/stopped)", async () => {
    const peer = new FakeVideoPeer();
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });
    const prepared = transport.preparePeer(peer);
    const transceiver = prepared.transceiver as FakeVideoTransceiver;
    transceiver.currentDirection = "inactive";

    expect(await transport.bindPeer(peer, prepared)).toBe(false);
    const camTrack = new FakeVideoTrack("cam-rejected");
    const result = await transport.attachCameraTrack(camTrack);
    expect(result).toEqual({ attached: false, reason: "negotiated-direction-disallows-send" });
    expect(transceiver.sender.track).toBeNull();
    expect(transceiver.sender.replaceHistory).toEqual([]);
  });

  test("screen share acquires display media, switches cleanly with camera on one sender, and handles OS Stop sharing", async () => {
    const peer = new FakeVideoPeer();
    const states: LiveVideoViewState[] = [];
    let cameraStoppedCount = 0;
    let displayCalls: DisplayMediaStreamOptions[] = [];
    let nextDisplayStream: FakeVideoStream | undefined;

    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async (constraints) => {
        displayCalls.push(constraints);
        if (!nextDisplayStream) throw new Error("no mock display stream");
        return nextDisplayStream;
      },
      onStopCamera: async () => {
        cameraStoppedCount += 1;
      },
      onStateChange: (state) => states.push(state),
    });

    const prepared = transport.preparePeer(peer);
    const transceiver = prepared.transceiver as FakeVideoTransceiver;
    transceiver.currentDirection = "sendonly";
    await transport.bindPeer(peer, prepared);

    // 1. Start camera first.
    const camTrack1 = new FakeVideoTrack("cam-1");
    await transport.attachCameraTrack(camTrack1);
    expect(transceiver.sender.track).toBe(camTrack1);

    // 2. Switch to live screen share -> stops camera cleanly and replaces on the SAME sender.
    const screenTrack1 = new FakeVideoTrack("screen-1", "Entire Screen");
    nextDisplayStream = new FakeVideoStream(screenTrack1);
    const started = await transport.startScreenShare();
    expect(started).toEqual({ started: true });
    expect(displayCalls).toEqual([{ video: true, audio: false }]);
    expect(cameraStoppedCount).toBe(1);
    expect(camTrack1.stopCalls).toBe(1);
    expect(transceiver.sender.track).toBe(screenTrack1);
    expect(transport.state()).toMatchObject({
      source: "screen",
      screenSharePhase: "on",
      screenShareSourceName: "Entire Screen",
      announcement: "Sharing Entire Screen",
      trackAttached: true,
    });

    // 3. Switch back to camera -> stops screen share track cleanly and replaces on the SAME sender.
    const camTrack2 = new FakeVideoTrack("cam-2");
    await transport.attachCameraTrack(camTrack2);
    expect(screenTrack1.stopCalls).toBe(1);
    expect(transceiver.sender.track).toBe(camTrack2);
    expect(transport.state()).toMatchObject({
      source: "camera",
      screenSharePhase: "off",
      screenShareStream: null,
      screenShareSourceName: null,
      trackAttached: true,
    });

    // 4. Start screen share again and simulate OS/browser "Stop sharing" button (track ended).
    const screenTrack2 = new FakeVideoTrack("screen-2");
    nextDisplayStream = new FakeVideoStream(screenTrack2);
    await transport.startScreenShare();
    expect(transceiver.sender.track).toBe(screenTrack2);

    screenTrack2.emitEnded();
    await Promise.resolve();
    await Promise.resolve();
    expect(transceiver.sender.track).toBeNull();
    expect(transport.state()).toMatchObject({
      source: "none",
      screenSharePhase: "off",
      screenShareStream: null,
      screenShareSourceName: null,
      trackAttached: false,
      notice: "Screen sharing stopped.",
    });
    expect(states.length).toBeGreaterThan(0);
  });

  test("gracefully handles display permission denial and Electron desktopCapturer errors without breaking active camera or call", async () => {
    const peer = new FakeVideoPeer();
    let errorToThrow: Error = Object.assign(new Error("Permission denied"), {
      name: "NotAllowedError",
    });
    let cameraStopped = false;

    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => {
        throw errorToThrow;
      },
      onStopCamera: () => {
        cameraStopped = true;
      },
    });
    const prepared = transport.preparePeer(peer);
    (prepared.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer, prepared);

    const camTrack = new FakeVideoTrack("cam-active");
    await transport.attachCameraTrack(camTrack);

    const denied = await transport.startScreenShare();
    expect(denied.started).toBe(false);
    expect(denied.reason).toContain("denied");
    expect(cameraStopped).toBe(false);
    expect(camTrack.stopCalls).toBe(0);
    expect((prepared.transceiver as FakeVideoTransceiver).sender.track).toBe(camTrack);
    expect(transport.state().source).toBe("camera");
    expect(transport.state().screenSharePhase).toBe("off");

    errorToThrow = Object.assign(new Error("desktopCapturer handler missing"), {
      name: "NotSupportedError",
    });
    const unsupported = await transport.startScreenShare();
    expect(unsupported.started).toBe(false);
    expect(unsupported.reason).toContain("not available");
    expect((prepared.transceiver as FakeVideoTransceiver).sender.track).toBe(camTrack);
    expect(
      friendlyScreenShareError(Object.assign(new Error("cancel"), { name: "AbortError" })),
    ).toBe("Screen sharing was cancelled.");
  });

  test("cancelling or resetting while display picker is open immediately stops the late stream", async () => {
    const peer = new FakeVideoPeer();
    let resolveDisplay!: (stream: VideoStreamLike) => void;
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: () =>
        new Promise<VideoStreamLike>((resolve) => {
          resolveDisplay = resolve;
        }),
    });
    const prepared = transport.preparePeer(peer);
    (prepared.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer, prepared);

    const pending = transport.startScreenShare();
    expect(transport.state().screenSharePhase).toBe("starting");

    await transport.reset();
    const lateTrack = new FakeVideoTrack("late-screen");
    resolveDisplay(new FakeVideoStream(lateTrack));
    const outcome = await pending;

    expect(outcome).toEqual({ started: false, reason: "cancelled" });
    expect(lateTrack.stopCalls).toBe(1);
    expect(transport.state().source).toBe("none");
  });

  test("prefers granted source name over raw track label, switches live sources seamlessly on one sender, and stops cleanly on window-closed", async () => {
    const peer = new FakeVideoPeer();
    let chosenName: string | null = null;
    const screenTrack1 = new FakeVideoTrack("screen-raw-1", "screen:1:0");
    const screenTrack2 = new FakeVideoTrack("screen-raw-2", "window:10:0");
    let nextStream: FakeVideoStream | Error = new FakeVideoStream(screenTrack1);
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      consumeChosenScreenSourceName: () => {
        const current = chosenName;
        chosenName = null;
        return current;
      },
      getDisplayMedia: async () => {
        if (nextStream instanceof Error) throw nextStream;
        return nextStream;
      },
    });
    const prepared = transport.preparePeer(peer);
    const transceiver = prepared.transceiver as FakeVideoTransceiver;
    transceiver.currentDirection = "sendonly";
    await transport.bindPeer(peer, prepared);

    // 1. One-step ambient start with raw track label updated via setScreenShareSourceName.
    expect(await transport.startScreenShare()).toEqual({ started: true });
    transport.setScreenShareSourceName("Built-in Retina Display");
    expect(transceiver.sender.track).toBe(screenTrack1);
    expect(transport.state()).toMatchObject({
      source: "screen",
      screenSharePhase: "on",
      screenShareSourceName: "Built-in Retina Display",
      announcement: "Sharing Built-in Retina Display",
    });

    // 2. Failed switch leaves the active screen share running untouched.
    nextStream = Object.assign(new Error("cancelled"), { name: "AbortError" });
    expect(await transport.switchScreenShare()).toEqual({
      switched: false,
      reason: "Screen sharing was cancelled.",
    });
    expect(transceiver.sender.track).toBe(screenTrack1);
    expect(screenTrack1.stopCalls).toBe(0);
    expect(transport.state().screenSharePhase).toBe("on");
    expect(transport.state().screenShareSourceName).toBe("Built-in Retina Display");

    // 3. Successful switch replaces the track on the same sender and stops the old track cleanly.
    chosenName = "Editor — main.ts";
    nextStream = new FakeVideoStream(screenTrack2);
    expect(await transport.switchScreenShare()).toEqual({ switched: true });
    expect(transceiver.sender.track).toBe(screenTrack2);
    expect(screenTrack1.stopCalls).toBe(1);
    expect(transport.state()).toMatchObject({
      source: "screen",
      screenSharePhase: "on",
      screenShareSourceName: "Editor — main.ts",
      announcement: "Sharing Editor — main.ts",
    });

    // 4. Window close immediately stops the active screen share track.
    await transport.stopScreenShare("window-closed");
    expect(screenTrack2.stopCalls).toBe(1);
    expect(transport.state()).toMatchObject({
      source: "none",
      screenSharePhase: "off",
      screenShareStream: null,
      screenShareSourceName: null,
    });

    // 5. switchScreenShare when already stopped refuses cleanly and NEVER restarts sharing.
    nextStream = new FakeVideoStream(new FakeVideoTrack("screen-should-not-start"));
    expect(await transport.switchScreenShare()).toEqual({
      switched: false,
      reason: "not-sharing",
    });
    expect(transport.state().screenSharePhase).toBe("off");
    expect(transceiver.sender.track).toBeNull();
  });

  test("caches granted source name during starting/onStopCamera and during switchScreenShare without overwriting active badge on failed switch", async () => {
    const peer = new FakeVideoPeer();
    const stopCameraGate = Promise.withResolvers<void>();
    let displayGate: ReturnType<typeof Promise.withResolvers<VideoStreamLike>> | undefined;
    const screenTrack1 = new FakeVideoTrack("screen-1", "screen:1:0");
    const screenTrack2 = new FakeVideoTrack("screen-2", "window:22:0");
    let chosenName: string | null = null;

    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      consumeChosenScreenSourceName: () => {
        const next = chosenName;
        chosenName = null;
        return next;
      },
      onStopCamera: async () => {
        await stopCameraGate.promise;
      },
      getDisplayMedia: () => {
        displayGate = Promise.withResolvers<VideoStreamLike>();
        return displayGate.promise;
      },
    });
    const prep = transport.preparePeer(peer);
    (prep.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);

    // 1. onSourceGranted arrives while onStopCamera() is still awaiting (phase === "starting"):
    //    MUST be cached and applied when startScreenShare() becomes active (never dropped).
    const startPromise = transport.startScreenShare();
    displayGate!.resolve(new FakeVideoStream(screenTrack1));
    await Promise.resolve();
    expect(transport.state().screenSharePhase).toBe("starting");
    transport.setScreenShareSourceName("Built-in Retina Display");
    stopCameraGate.resolve();
    expect(await startPromise).toEqual({ started: true });
    expect(transport.state().screenShareSourceName).toBe("Built-in Retina Display");

    // 2. During switchScreenShare(), onSourceGranted arrives before getDisplayMedia fails:
    //    MUST NOT overwrite active badge while switching or after failure.
    const failedSwitch = transport.switchScreenShare();
    transport.setScreenShareSourceName("Stale Failed Target");
    expect(transport.state().screenShareSourceName).toBe("Built-in Retina Display");
    displayGate!.reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    expect(await failedSwitch).toEqual({
      switched: false,
      reason: "Screen sharing was cancelled.",
    });
    expect(transport.state().screenShareSourceName).toBe("Built-in Retina Display");

    // 3. During a successful switchScreenShare(), cached onSourceGranted applies only on commit.
    const goodSwitch = transport.switchScreenShare();
    transport.setScreenShareSourceName("Editor — main.ts");
    expect(transport.state().screenShareSourceName).toBe("Built-in Retina Display");
    displayGate!.resolve(new FakeVideoStream(screenTrack2));
    expect(await goodSwitch).toEqual({ switched: true });
    expect(transport.state().screenShareSourceName).toBe("Editor — main.ts");
  });

  test("concurrent stop/reset during attachTrackToActiveSender stops tracks cleanly without false error notice", async () => {
    const peer = new FakeVideoPeer();
    const screenTrack1 = new FakeVideoTrack("screen-start-race", "Display 1");
    const screenTrack2 = new FakeVideoTrack("screen-switch-race", "Display 2");
    let nextStream = new FakeVideoStream(screenTrack1);

    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => nextStream,
    });
    const prep = transport.preparePeer(peer);
    const tx = prep.transceiver as FakeVideoTransceiver;
    tx.currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);

    // 1. Stop during startScreenShare()'s replaceTrack -> no false "Live video is not available" notice.
    const replaceGate1 = Promise.withResolvers<void>();
    const origReplace = tx.sender.replaceTrack.bind(tx.sender);
    let intercepted1 = false;
    tx.sender.replaceTrack = async (track) => {
      if (!intercepted1 && track === screenTrack1) {
        intercepted1 = true;
        await replaceGate1.promise;
        return origReplace(track);
      }
      return origReplace(track);
    };

    const startPromise = transport.startScreenShare();
    await Promise.resolve();
    await Promise.resolve();
    const stopPromise = transport.stopScreenShare("user");
    replaceGate1.resolve();
    expect(await startPromise).toEqual({ started: false, reason: "cancelled" });
    await stopPromise;
    expect(screenTrack1.stopCalls).toBeGreaterThanOrEqual(1);
    expect(transport.state().notice).toBeUndefined();
    expect(transport.state().screenSharePhase).toBe("off");

    // 2. Stop during switchScreenShare()'s replaceTrack -> stops both tracks, no false notice.
    const liveTrack = new FakeVideoTrack("screen-live", "Display 1");
    nextStream = new FakeVideoStream(liveTrack);
    expect(await transport.startScreenShare()).toEqual({ started: true });

    const replaceGate2 = Promise.withResolvers<void>();
    let intercepted2 = false;
    tx.sender.replaceTrack = async (track) => {
      if (!intercepted2 && track === screenTrack2) {
        intercepted2 = true;
        await replaceGate2.promise;
        return origReplace(track);
      }
      return origReplace(track);
    };

    nextStream = new FakeVideoStream(screenTrack2);
    const switchPromise = transport.switchScreenShare();
    await Promise.resolve();
    await Promise.resolve();
    const stop2 = transport.stopScreenShare("user");
    replaceGate2.resolve();
    expect(await switchPromise).toEqual({ switched: false, reason: "cancelled" });
    await stop2;
    expect(liveTrack.stopCalls).toBeGreaterThanOrEqual(1);
    expect(screenTrack2.stopCalls).toBeGreaterThanOrEqual(1);
    expect(transport.state().notice).toBeUndefined();
    expect(transport.state().screenSharePhase).toBe("off");

    // 3. Stop + immediate restart while switchScreenShare()'s replaceTrack is still pending:
    //    - concurrent switchScreenShare() is rejected while replaceTrack is in flight
    //    - stale switch attach MUST NOT call replaceTrack(null) over the restarted share's track.
    const baseTrack = new FakeVideoTrack("screen-base", "Display 1");
    const switchTrack = new FakeVideoTrack("screen-switch", "Window B");
    const restartedTrack = new FakeVideoTrack("screen-restarted", "Display 2");
    nextStream = new FakeVideoStream(baseTrack);
    expect(await transport.startScreenShare()).toEqual({ started: true });

    const replaceGate3 = Promise.withResolvers<void>();
    let intercepted3 = false;
    tx.sender.replaceTrack = async (track) => {
      if (!intercepted3 && track === switchTrack) {
        intercepted3 = true;
        await replaceGate3.promise;
        return origReplace(track);
      }
      return origReplace(track);
    };

    nextStream = new FakeVideoStream(switchTrack);
    const pendingSwitch = transport.switchScreenShare();
    await Promise.resolve();
    await Promise.resolve();

    // Still switching while replaceTrack(switchTrack) is pending.
    expect(await transport.switchScreenShare()).toEqual({ switched: false, reason: "switching" });

    // User stops and immediately starts sharing Display 2 while switchTrack's replaceTrack is pending.
    const stop3 = transport.stopScreenShare("user");
    nextStream = new FakeVideoStream(restartedTrack);
    const restart3 = transport.startScreenShare();

    // Unblock the stale switch replaceTrack.
    replaceGate3.resolve();
    expect(await pendingSwitch).toEqual({ switched: false, reason: "cancelled" });
    await stop3;
    expect(await restart3).toEqual({ started: true });
    expect(tx.sender.track).toBe(restartedTrack);
    expect(transport.state().trackAttached).toBe(true);
    expect(transport.state().screenSharePhase).toBe("on");
    expect(transport.state().source).toBe("screen");
    expect(switchTrack.stopCalls).toBeGreaterThanOrEqual(1);
    expect(restartedTrack.stopCalls).toBe(0);
  });

  test("notifies ambient prep, commit, and abort hooks cleanly without leaking stale aborts", async () => {
    const peer = new FakeVideoPeer();
    let prepareAmbientCalls = 0;
    let commitCalls = 0;
    let abortCalls = 0;
    let nextStream: VideoStreamLike = new FakeVideoStream(new FakeVideoTrack("s1", "Display 1"));

    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => nextStream,
      onPrepareAmbientScreenShare: () => {
        prepareAmbientCalls += 1;
      },
      onScreenShareCommitted: () => {
        commitCalls += 1;
      },
      onScreenShareAborted: () => {
        abortCalls += 1;
      },
    });
    const prep = transport.preparePeer(peer);
    (prep.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);

    // Ambient start calls onPrepareAmbientScreenShare and onScreenShareCommitted.
    expect(await transport.startScreenShare()).toEqual({ started: true });
    expect(prepareAmbientCalls).toBe(1);
    expect(commitCalls).toBe(1);
    expect(abortCalls).toBe(0);

    // Failed switch (no live video track) calls onScreenShareAborted, NOT commit or prepareAmbient.
    nextStream = { getTracks: () => [], getVideoTracks: () => [] };
    expect(await transport.switchScreenShare()).toEqual({
      switched: false,
      reason: "no-video-track",
    });
    expect(prepareAmbientCalls).toBe(1);
    expect(commitCalls).toBe(1);
    expect(abortCalls).toBe(1);

    // Explicit selection start skips onPrepareAmbientScreenShare and calls onScreenShareCommitted.
    await transport.stopScreenShare("user");
    nextStream = new FakeVideoStream(new FakeVideoTrack("s2", "Display 2"));
    expect(await transport.startScreenShare({ explicitSelection: true })).toEqual({
      started: true,
    });
    expect(prepareAmbientCalls).toBe(1);
    expect(commitCalls).toBe(2);
    expect(abortCalls).toBe(1);
  });

  test("reportScreenShareBlocked surfaces macOS Screen Recording notice and suppresses ambiguous-choice error regardless of IPC arrival order", async () => {
    const peer = new FakeVideoPeer();
    let rejectDisplay!: (error: Error) => void;
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: () =>
        new Promise<VideoStreamLike>((_resolve, reject) => {
          rejectDisplay = reject;
        }),
    });
    const prep = transport.preparePeer(peer);
    (prep.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);

    const macNotice = "Enable Screen Recording for Overseer in macOS System Settings.";

    // Order 1: permission-denied IPC arrives BEFORE getDisplayMedia rejects.
    const attempt1 = transport.startScreenShare();
    expect(
      transport.reportScreenShareBlocked({ kind: "permission-denied", reason: macNotice }),
    ).toBe(true);
    rejectDisplay(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
    expect(await attempt1).toEqual({ started: false, reason: macNotice });
    expect(transport.state().notice).toBe(macNotice);

    // Order 2: getDisplayMedia rejects BEFORE permission-denied IPC arrives.
    const attempt2 = transport.startScreenShare();
    rejectDisplay(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
    await attempt2;
    expect(
      transport.reportScreenShareBlocked({ kind: "permission-denied", reason: macNotice }),
    ).toBe(true);
    expect(transport.state().notice).toBe(macNotice);

    // Order 3: needs-choice IPC arrives BEFORE getDisplayMedia rejects -> clears error notice.
    const attempt3 = transport.startScreenShare();
    expect(transport.reportScreenShareBlocked({ kind: "needs-choice" })).toBe(true);
    rejectDisplay(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
    expect(await attempt3).toEqual({ started: false, reason: "needs-choice" });
    expect(transport.state().notice).toBeUndefined();

    // Order 4: getDisplayMedia rejects BEFORE needs-choice IPC arrives -> clears generic notice.
    const attempt4 = transport.startScreenShare();
    rejectDisplay(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
    await attempt4;
    expect(transport.state().notice).toContain("denied");
    expect(transport.reportScreenShareBlocked({ kind: "needs-choice" })).toBe(true);
    expect(transport.state().notice).toBeUndefined();
    // Stale duplicate needs-choice does not re-trigger.
    expect(transport.reportScreenShareBlocked({ kind: "needs-choice" })).toBe(false);
  });
});

describe("Analysis Mode hot-swap video continuity", () => {
  test("transfers active camera track continuously across enter and exit swaps without stopping the track", async () => {
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });

    // Initial voice peer
    const peer1 = new FakeVideoPeer();
    const prep1 = transport.preparePeer(peer1);
    const tx1 = prep1.transceiver as FakeVideoTransceiver;
    tx1.currentDirection = "sendonly";
    await transport.bindPeer(peer1, prep1);

    const camTrack = new FakeVideoTrack("live-cam");
    await transport.attachCameraTrack(camTrack);
    expect(tx1.sender.track).toBe(camTrack);

    // Enter Analysis Mode swap
    const enterSwap = await transport.beginSwap();
    expect(tx1.sender.track).toBeNull();
    expect(camTrack.stopCalls).toBe(0);

    const peer2 = new FakeVideoPeer();
    const prep2 = transport.preparePeer(peer2);
    const tx2 = prep2.transceiver as FakeVideoTransceiver;
    expect(tx2.sender.track).toBeNull();
    expect(prep2.h264Preferred).toBe(true);
    tx2.currentDirection = "sendonly";

    expect(await enterSwap.commit(peer2, prep2)).toEqual({ attached: true });
    expect(tx2.sender.track).toBe(camTrack);
    expect(camTrack.stopCalls).toBe(0);
    expect(transport.state().source).toBe("camera");

    // Exit Analysis Mode swap
    const exitSwap = await transport.beginSwap();
    expect(tx2.sender.track).toBeNull();
    expect(camTrack.stopCalls).toBe(0);

    const peer3 = new FakeVideoPeer();
    const prep3 = transport.preparePeer(peer3);
    const tx3 = prep3.transceiver as FakeVideoTransceiver;
    tx3.currentDirection = "sendrecv";

    expect(await exitSwap.commit(peer3, prep3)).toEqual({ attached: true });
    expect(tx3.sender.track).toBe(camTrack);
    expect(camTrack.stopCalls).toBe(0);
    expect(transport.state().trackAttached).toBe(true);
  });

  test("transfers active live screen share across Analysis Mode swaps and restores safely if a swap fails", async () => {
    const screenTrack = new FakeVideoTrack("live-screen");
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => new FakeVideoStream(screenTrack),
    });

    const peer1 = new FakeVideoPeer();
    const prep1 = transport.preparePeer(peer1);
    const tx1 = prep1.transceiver as FakeVideoTransceiver;
    tx1.currentDirection = "sendonly";
    await transport.bindPeer(peer1, prep1);

    await transport.startScreenShare();
    expect(tx1.sender.track).toBe(screenTrack);

    // Swap attempt fails before server commits -> restore() re-attaches on oldPeer.
    const failedSwap = await transport.beginSwap();
    expect(tx1.sender.track).toBeNull();
    expect(screenTrack.stopCalls).toBe(0);
    expect(await failedSwap.restore()).toEqual({ restored: true });
    expect(tx1.sender.track).toBe(screenTrack);
    expect(screenTrack.stopCalls).toBe(0);

    // Superseded swap: swap1 begins, swap2 supersedes it, swap1's stale commit is ignored, swap2 attaches cleanly.
    const swap1 = await transport.beginSwap();
    const swap2 = await transport.beginSwap();
    const stalePeer = new FakeVideoPeer();
    const stalePrep = transport.preparePeer(stalePeer);
    (stalePrep.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    expect(await swap1.commit(stalePeer, stalePrep)).toEqual({ attached: false });
    expect((stalePrep.transceiver as FakeVideoTransceiver).sender.track).toBeNull();

    const finalPeer = new FakeVideoPeer();
    const finalPrep = transport.preparePeer(finalPeer);
    (finalPrep.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    expect(await swap2.commit(finalPeer, finalPrep)).toEqual({ attached: true });
    expect((finalPrep.transceiver as FakeVideoTransceiver).sender.track).toBe(screenTrack);
    expect(screenTrack.stopCalls).toBe(0);
  });
});

describe("outbound-rtp WebRTC video stats", () => {
  test("extracts H.264 codec, bytesSent, framesEncoded, framesSent, fps, and currentDirection", async () => {
    let clock = 10_000;
    const peer = new FakeVideoPeer();
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      now: () => clock,
    });
    const prepared = transport.preparePeer(peer);
    const tx = prepared.transceiver as FakeVideoTransceiver;
    tx.currentDirection = "sendonly";
    await transport.bindPeer(peer, prepared);

    peer.statsReport = statsReportOf({
      "codec-h264": { id: "codec-h264", type: "codec", mimeType: "video/H264" },
      "out-audio": { id: "out-audio", type: "outbound-rtp", kind: "audio", bytesSent: 9999 },
      "out-video": {
        id: "out-video",
        type: "outbound-rtp",
        kind: "video",
        codecId: "codec-h264",
        bytesSent: 184320,
        framesEncoded: 30,
        framesSent: 30,
        framesPerSecond: 15.24,
      },
    });

    const first = await transport.readStats();
    expect(first).toEqual({
      bytesSent: 184320,
      framesEncoded: 30,
      framesSent: 30,
      fps: 15.2,
      codec: "video/H264",
      currentDirection: "sendonly",
      timestampMs: 10_000,
    });

    // When framesPerSecond is omitted on the next sample, delta fps is computed from framesSent.
    clock = 12_000;
    peer.statsReport = statsReportOf({
      "codec-h264": { id: "codec-h264", type: "codec", mimeType: "video/H264" },
      "out-video": {
        id: "out-video",
        type: "outbound-rtp",
        kind: "video",
        codecId: "codec-h264",
        bytesSent: 368640,
        framesEncoded: 60,
        framesSent: 60,
      },
    });
    const second = await transport.readStats();
    expect(second).toMatchObject({
      bytesSent: 368640,
      framesEncoded: 60,
      framesSent: 60,
      fps: 15,
      codec: "video/H264",
      currentDirection: "sendonly",
    });

    // Gracefully returns null when stats are missing or throw.
    peer.throwOnGetStats = true;
    expect(await readOutboundVideoStats(peer, tx)).toBeNull();
  });
});

describe("desktop live video and screen share page wiring", () => {
  test("renderer.html adds a theme-aware view-only Share screen control distinct from Computer Use", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const css = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const app = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();

    const button = html.match(/<button[^>]*id="screen-share-toggle"[^>]*>/s)?.[0] ?? "";
    expect(button).toContain('aria-pressed="false"');
    expect(button).toContain('aria-label="Share screen: Off"');
    expect(button).toMatch(/\bhidden\b/);
    expect(button).toMatch(/\bdisabled\b/);
    expect(html.indexOf('id="screen-share-toggle"')).toBeGreaterThan(
      html.indexOf('id="camera-toggle"'),
    );
    expect(html.indexOf('id="screen-share-toggle"')).toBeLessThan(
      html.indexOf('id="operator-picker-root"'),
    );
    expect(html).toContain('id="screen-share-panel"');
    expect(html).toContain('id="screen-share-stop"');
    expect(css).toContain('.icon-button--screen-share[aria-pressed="true"]::after');
    expect(css).toContain(".camera-panel__video.screen-share-panel__video");
    expect(css.indexOf(".camera-panel__video.screen-share-panel__video")).toBeGreaterThan(
      css.indexOf(".camera-panel__video {"),
    );
    expect(css).toMatch(
      /\.camera-panel__video\.screen-share-panel__video\s*\{[^}]*object-fit:\s*contain;/s,
    );

    // Pre-negotiates video transceiver before createOffer in both startMedia and analysisSwapQueue.
    expect(app).toContain("const preparedVideo = liveVideo.preparePeer(currentPeer);");
    expect(app.indexOf("const preparedVideo = liveVideo.preparePeer(currentPeer);")).toBeLessThan(
      app.indexOf("await currentPeer.setLocalDescription(await currentPeer.createOffer());"),
    );
    expect(app).toContain("const nextVideo = liveVideo.preparePeer(nextPeer);");
    expect(app.indexOf("const nextVideo = liveVideo.preparePeer(nextPeer);")).toBeLessThan(
      app.indexOf("await nextPeer.setLocalDescription(await nextPeer.createOffer());"),
    );
    expect(app).toContain("const videoSwap = await liveVideo.beginSwap();");
    expect(app).toContain("await videoSwap.commit(nextPeer, nextVideo);");
    // A failed enter can be a re-entry from a private readout. Never reconnect
    // its microphone, playback or screen share after the replacement fails.
    const swap = app.slice(
      app.indexOf("const analysisSwapQueue ="),
      app.indexOf("async function startMedia("),
    );
    const close = swap.indexOf("oldPeer?.close()");
    expect(close).toBeGreaterThan(0);
    expect(close).toBeLessThan(swap.indexOf("await window.overseer.createCall("));
    expect(swap).not.toContain("restoreOutgoing");
    expect(swap).not.toContain("videoSwap.restore()");
    expect(swap).not.toContain("oldAudio.muted = false");
    expect(swap).not.toMatch(/replaceTrack\((?!null\))/u);
    expect(swap).toContain("handleDesktopPeerDisconnected()");
    expect(app).toContain("createLiveVideoStatsPublisher");
    expect(app).toContain("liveVideoStats.onStateChange(state)");
    expect(app).toContain("liveVideoStats.stop()");
  });
});

function makeViewState(
  source: "none" | "camera" | "screen",
  trackAttached: boolean,
): LiveVideoViewState {
  return {
    source,
    screenSharePhase: source === "screen" ? "on" : "off",
    screenShareStream: null,
    screenShareSourceName: source === "screen" ? "Display 1" : null,
    canSendVideo: true,
    h264Preferred: true,
    currentDirection: "sendonly",
    trackAttached,
    notice: undefined,
    announcement: "",
  };
}

describe("swap error safety, async transceiver races, and stats publishing", () => {
  test("commit() and restore() catch replaceTrack rejections without throwing and preserve voice call", async () => {
    const peer1 = new FakeVideoPeer();
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });
    const prep1 = transport.preparePeer(peer1);
    const tx1 = prep1.transceiver as FakeVideoTransceiver;
    tx1.currentDirection = "sendonly";
    await transport.bindPeer(peer1, prep1);

    const cameraTrack = new FakeVideoTrack("cam-swap-err");
    expect(await transport.attachCameraTrack(cameraTrack)).toEqual({ attached: true });

    // commit() encounters a replaceTrack rejection on nextPeer: must resolve cleanly (no throw).
    const swap1 = await transport.beginSwap();
    const peer2 = new FakeVideoPeer();
    const prep2 = transport.preparePeer(peer2);
    const tx2 = prep2.transceiver as FakeVideoTransceiver;
    tx2.currentDirection = "sendonly";
    tx2.sender.replaceTrack = async () => {
      throw new Error("track revoked mid-swap");
    };
    await expect(swap1.commit(peer2, prep2)).resolves.toEqual({ attached: false });
    expect(transport.snapshot().trackAttached).toBe(false);

    // restore() encounters a replaceTrack rejection on previousPeer: must also resolve cleanly.
    const swap2 = await transport.beginSwap();
    tx2.sender.replaceTrack = async () => {
      throw new Error("restore failed");
    };
    await expect(swap2.restore()).resolves.toEqual({ restored: false });
    expect(transport.snapshot().trackAttached).toBe(false);
  });

  test("commit() stops active screen share cleanly if nextPeer remote SDP rejects video", async () => {
    const screenTrack = new FakeVideoTrack("screen-rejected");
    const screenStream = new FakeVideoStream(screenTrack);
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => screenStream,
    });

    const peer1 = new FakeVideoPeer();
    const prep1 = transport.preparePeer(peer1);
    (prep1.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer1, prep1);
    expect(await transport.startScreenShare()).toEqual({ started: true });
    expect(transport.state().screenSharePhase).toBe("on");

    const swap = await transport.beginSwap();
    const peer2 = new FakeVideoPeer();
    const prep2 = transport.preparePeer(peer2);
    (prep2.transceiver as FakeVideoTransceiver).currentDirection = "inactive";

    expect(await swap.commit(peer2, prep2)).toEqual({ attached: false });
    expect(transport.state().source).toBe("none");
    expect(transport.state().screenSharePhase).toBe("off");
    expect(transport.state().screenShareStream).toBeNull();
    expect(transport.state().notice).toBe("Live video is not available on this call.");
    expect(screenTrack.stopCalls).toBe(1);
  });

  test("reset() or detachCamera() while replaceTrack is pending does not throw TypeError and detaches cleanly", async () => {
    const peer = new FakeVideoPeer();
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
    });
    const prep = transport.preparePeer(peer);
    const tx = prep.transceiver as FakeVideoTransceiver;
    tx.currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);

    const pendingAttach = Promise.withResolvers<void>();
    const originalReplace = tx.sender.replaceTrack.bind(tx.sender);
    let intercepted = false;
    tx.sender.replaceTrack = async (track) => {
      if (!intercepted && track !== null) {
        intercepted = true;
        await pendingAttach.promise;
        tx.sender.track = track;
        tx.sender.replaceHistory.push(track);
        return;
      }
      return originalReplace(track);
    };

    const camTrack = new FakeVideoTrack("cam-pending-reset");
    const attachPromise = transport.attachCameraTrack(camTrack);

    // Call reset() while replaceTrack(camTrack) is still awaiting.
    const resetPromise = transport.reset();
    pendingAttach.resolve();

    const attachResult = await attachPromise;
    await resetPromise;

    expect(attachResult.attached).toBe(false);
    expect(tx.sender.track).toBeNull();
    expect(transport.snapshot()).toMatchObject({
      source: "none",
      trackAttached: false,
    });
  });

  test("attachCameraTrack aborts without mutating state when detachCamera or reset runs across stopScreenShareInternal", async () => {
    const screenTrack = new FakeVideoTrack("screen-race");
    const screenStream = new FakeVideoStream(screenTrack);
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => screenStream,
    });

    const peer = new FakeVideoPeer();
    const prep = transport.preparePeer(peer);
    const tx = prep.transceiver as FakeVideoTransceiver;
    tx.currentDirection = "sendonly";
    await transport.bindPeer(peer, prep);
    expect(await transport.startScreenShare()).toEqual({ started: true });

    // Hold replaceTrack(null) inside stopScreenShareInternal while attachCameraTrack awaits it.
    const releaseDetach = Promise.withResolvers<void>();
    const originalReplace = tx.sender.replaceTrack.bind(tx.sender);
    let held = false;
    tx.sender.replaceTrack = async (track) => {
      if (!held && track === null) {
        held = true;
        await releaseDetach.promise;
      }
      return originalReplace(track);
    };

    const camTrack = new FakeVideoTrack("cam-aborted");
    const attachPromise = transport.attachCameraTrack(camTrack);

    // detachCamera() arrives while attachCameraTrack is suspended in stopScreenShareInternal.
    await transport.detachCamera();
    releaseDetach.resolve();

    expect(await attachPromise).toEqual({ attached: false, reason: "cancelled" });
    expect(transport.snapshot().source).toBe("none");
    expect(transport.snapshot().trackAttached).toBe(false);
    expect(tx.sender.track).toBeNull();

    // Verify reset() across the same await does not leak activeTrack into the next bindPeer().
    const screenTrack2 = new FakeVideoTrack("screen-race-2");
    const transport2 = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => new FakeVideoStream(screenTrack2),
    });
    const peerA = new FakeVideoPeer();
    const prepA = transport2.preparePeer(peerA);
    const txA = prepA.transceiver as FakeVideoTransceiver;
    txA.currentDirection = "sendonly";
    await transport2.bindPeer(peerA, prepA);
    expect(await transport2.startScreenShare()).toEqual({ started: true });

    const releaseDetach2 = Promise.withResolvers<void>();
    const origA = txA.sender.replaceTrack.bind(txA.sender);
    let held2 = false;
    txA.sender.replaceTrack = async (track) => {
      if (!held2 && track === null) {
        held2 = true;
        await releaseDetach2.promise;
      }
      return origA(track);
    };
    const leakedCam = new FakeVideoTrack("cam-must-not-leak");
    const attach2 = transport2.attachCameraTrack(leakedCam);
    const reset2 = transport2.reset();
    releaseDetach2.resolve();
    expect(await attach2).toEqual({ attached: false, reason: "cancelled" });
    await reset2;

    const peerB = new FakeVideoPeer();
    const prepB = transport2.preparePeer(peerB);
    (prepB.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport2.bindPeer(peerB, prepB);
    expect((prepB.transceiver as FakeVideoTransceiver).sender.track).toBeNull();
    expect(transport2.snapshot().source).toBe("none");
  });

  test("createLiveVideoStatsPublisher publishes on transitions, polls periodically while active, and stops on idle/stop", async () => {
    let currentIdentity: { sessionId: string; connectionEpoch: number } | undefined = {
      sessionId: "sess-stats",
      connectionEpoch: 2,
    };
    let currentSource: "none" | "camera" | "screen" = "none";
    const sent: LiveVideoStatsPayload[] = [];
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let bytes = 1000;

    const publisher = createLiveVideoStatsPublisher({
      getIdentity: () => currentIdentity,
      getSource: () => currentSource,
      readStats: async () => {
        bytes += 500;
        return {
          bytesSent: bytes,
          framesEncoded: 10,
          framesSent: 10,
          fps: 15,
          codec: "video/H264",
          currentDirection: "sendonly",
          timestampMs: 1000,
        };
      },
      send: (payload) => {
        sent.push(payload);
      },
      intervalMs: 2500,
      setIntervalFn: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: (timer) => {
        (timer as unknown as { cleared: boolean }).cleared = true;
      },
    });

    // Transition none -> camera publishes immediately and starts periodic timer.
    currentSource = "camera";
    publisher.onStateChange(makeViewState("camera", true));
    await Bun.sleep(0);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.ms).toBe(2500);
    expect(scheduled[0]?.cleared).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-stats",
      connectionEpoch: 2,
      activeSource: "camera",
      stats: {
        bytesSent: 1500,
        framesEncoded: 10,
        framesSent: 10,
        fps: 15,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });

    // Periodic tick publishes updated stats.
    scheduled[0]!.fn();
    await Bun.sleep(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.stats?.bytesSent).toBe(2000);

    // Transition camera -> screen publishes immediately.
    currentSource = "screen";
    publisher.onStateChange(makeViewState("screen", true));
    await Bun.sleep(0);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.activeSource).toBe("screen");

    // Transition screen -> none stops the timer immediately and publishes activeSource: null.
    currentSource = "none";
    publisher.onStateChange(makeViewState("none", false));
    await Bun.sleep(0);
    expect(scheduled[0]?.cleared).toBe(true);
    expect(sent).toHaveLength(4);
    expect(sent[3]).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-stats",
      connectionEpoch: 2,
      activeSource: null,
      stats: null,
    });

    // Starting again and calling stop() (call end) clears the interval immediately without sending.
    currentSource = "camera";
    publisher.onStateChange(makeViewState("camera", true));
    await Bun.sleep(0);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.cleared).toBe(false);
    const countBeforeStop = sent.length;
    currentIdentity = undefined;
    publisher.stop();
    expect(scheduled[1]?.cleared).toBe(true);
    expect(sent).toHaveLength(countBeforeStop);
  });

  test("drops delayed in-flight readStats after same-epoch Analysis swap or camera <-> screen switch without relabeling", async () => {
    const transport = createLiveVideoTransport();
    const peerA = new FakeVideoPeer();
    const prepA = transport.preparePeer(peerA);
    (prepA.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    expect(transport.getPeerGeneration()).toBe(0);
    await transport.bindPeer(peerA, prepA);
    const afterBindGen = transport.getPeerGeneration();
    expect(afterBindGen).toBe(1);

    const camTrack = new FakeVideoTrack("cam-live", "FaceTime HD");
    await transport.attachCameraTrack(camTrack);

    let swapGeneration = 0;
    const sent: LiveVideoStatsPayload[] = [];
    const deferredReads: Array<{
      resolve: (
        stats: {
          bytesSent: number;
          framesEncoded: number;
          framesSent: number;
          fps: number | null;
          codec: string | null;
          currentDirection: RTCRtpTransceiverDirection | null;
          timestampMs: number;
        } | null,
      ) => void;
    }> = [];

    const publisher = createLiveVideoStatsPublisher({
      getIdentity: () => ({ sessionId: "sess-swap-fence", connectionEpoch: 1 }),
      getSource: () => transport.state().source,
      getPeerGeneration: () => transport.getPeerGeneration(),
      getSwapGeneration: () => swapGeneration,
      readStats: () =>
        new Promise((resolve) => {
          deferredReads.push({ resolve });
        }),
      send: (payload) => {
        sent.push(payload);
      },
      intervalMs: 60_000,
    });

    // 1) Start a stats read while on peerA (camera, swapGeneration 0).
    const staleSwapRead = publisher.publishNow();
    expect(deferredReads).toHaveLength(1);

    // Same-epoch Analysis swap begins and commits onto peerB at swapGeneration 1 BEFORE old getStats resolves.
    const swap = await transport.beginSwap();
    expect(transport.getPeerGeneration()).toBeGreaterThan(afterBindGen);
    const peerB = new FakeVideoPeer();
    const prepB = transport.preparePeer(peerB);
    (prepB.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    swapGeneration = 1;
    await swap.commit(peerB, prepB);
    expect(transport.getPeerGeneration()).toBe(afterBindGen + 2);

    // Old peerA getStats resolves late with high pre-swap counters -> MUST be dropped cleanly.
    deferredReads[0]!.resolve({
      bytesSent: 900_000,
      framesEncoded: 180,
      framesSent: 180,
      fps: 15,
      codec: "video/H264",
      currentDirection: "sendonly",
      timestampMs: 5_000,
    });
    await staleSwapRead;
    expect(sent).toHaveLength(0);

    // Fresh post-swap read on peerB succeeds with swapGeneration: 1 and lower fresh counters.
    const freshSwapRead = publisher.publishNow();
    expect(deferredReads).toHaveLength(2);
    deferredReads[1]!.resolve({
      bytesSent: 42_000,
      framesEncoded: 8,
      framesSent: 8,
      fps: 15,
      codec: "video/H264",
      currentDirection: "sendonly",
      timestampMs: 6_000,
    });
    await freshSwapRead;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      sessionId: "sess-swap-fence",
      connectionEpoch: 1,
      swapGeneration: 1,
      activeSource: "camera",
      stats: { bytesSent: 42_000, framesSent: 8 },
    });

    // 2) Source switch fence: start a read while activeSource is "camera", then switch to "screen"
    //    before readStats() resolves -> old camera counters MUST NOT be relabeled as "screen"!
    let currentSource: "camera" | "screen" | "none" = "camera";
    const switchSent: LiveVideoStatsPayload[] = [];
    const switchReads: Array<{
      resolve: (
        stats: {
          bytesSent: number;
          framesEncoded: number;
          framesSent: number;
          fps: number | null;
          codec: string | null;
          currentDirection: RTCRtpTransceiverDirection | null;
          timestampMs: number;
        } | null,
      ) => void;
    }> = [];
    const switchPublisher = createLiveVideoStatsPublisher({
      getIdentity: () => ({ sessionId: "sess-source-fence", connectionEpoch: 1 }),
      getSource: () => currentSource,
      getPeerGeneration: () => 3,
      getSwapGeneration: () => 1,
      readStats: () =>
        new Promise((resolve) => {
          switchReads.push({ resolve });
        }),
      send: (payload) => {
        switchSent.push(payload);
      },
      intervalMs: 60_000,
    });

    const staleCameraRead = switchPublisher.publishNow();
    expect(switchReads).toHaveLength(1);
    currentSource = "screen";
    switchReads[0]!.resolve({
      bytesSent: 777_000,
      framesEncoded: 99,
      framesSent: 99,
      fps: 15,
      codec: "video/H264",
      currentDirection: "sendonly",
      timestampMs: 7_000,
    });
    await staleCameraRead;
    expect(switchSent).toHaveLength(0);

    // 3) Verify restore() and reset() also advance peerGeneration monotonically, and desktop-app wires both getters.
    const beforeRestoreSwap = transport.getPeerGeneration();
    const restoreSwap = await transport.beginSwap();
    await restoreSwap.restore();
    expect(transport.getPeerGeneration()).toBe(beforeRestoreSwap + 2);
    await transport.reset();
    expect(transport.getPeerGeneration()).toBe(beforeRestoreSwap + 3);

    publisher.stop();
    switchPublisher.stop();

    const app = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    expect(app).toContain("getPeerGeneration: () => liveVideo.getPeerGeneration()");
    expect(app).toContain("getSwapGeneration: () => activeSwapGeneration");
    expect(app).toContain("isSwapping: () => liveVideo.isSwapping()");
    // An exhausted swap retires the old peer instead of claiming it was restored.
    expect(app).not.toContain('type: "client.analysis_swap.cancelled"');
  });

  test("P1 #5 & P2 #7: stats publisher suppresses publishes while swapping and readStats fences sourceEpoch + resets lastStats across switchScreenShare", async () => {
    // 1) Suppress stats publishing during Analysis Mode swaps (both onStateChange and interval ticks),
    //    then resume immediately upon commit() or restore().
    let swapGen = 0;
    let tickFn: (() => void) | undefined;
    const sent: LiveVideoStatsPayload[] = [];
    let readCalls = 0;
    let publisherRef: ReturnType<typeof createLiveVideoStatsPublisher> | undefined;
    const transport = createLiveVideoTransport({
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () => new FakeVideoStream(new FakeVideoTrack("screen-1")),
      onStateChange: (state) => publisherRef?.onStateChange(state),
    });
    const publisher = createLiveVideoStatsPublisher({
      getIdentity: () => ({ sessionId: "sess-suppress", connectionEpoch: 1 }),
      getSource: () => transport.state().source,
      getPeerGeneration: () => transport.getPeerGeneration(),
      getSwapGeneration: () => swapGen,
      isSwapping: () => transport.isSwapping(),
      readStats: async () => {
        readCalls += 1;
        return {
          bytesSent: readCalls * 10_000,
          framesEncoded: readCalls * 5,
          framesSent: readCalls * 5,
          fps: 10,
          codec: "video/H264",
          currentDirection: "sendonly",
          timestampMs: readCalls * 1_000,
        };
      },
      send: (payload) => {
        sent.push(payload);
      },
      setIntervalFn: (fn) => {
        tickFn = fn;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        tickFn = undefined;
      },
    });
    publisherRef = publisher;
    const peer1 = new FakeVideoPeer();
    const prep1 = transport.preparePeer(peer1);
    (prep1.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    await transport.bindPeer(peer1, prep1);
    expect(await transport.startScreenShare()).toEqual({ started: true });
    await Bun.sleep(10);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.swapGeneration).toBe(0);
    expect(transport.isSwapping()).toBe(false);

    // Begin swap -> isSwapping() is true, timer stops, and neither onStateChange nor publishNow sends anything!
    const swap = await transport.beginSwap();
    expect(transport.isSwapping()).toBe(true);
    expect(tickFn).toBeUndefined();
    await publisher.publishNow();
    await Bun.sleep(10);
    expect(sent).toHaveLength(1);

    // Restore outgoing peer -> isSwapping() returns false and stats publishing resumes at swapGen 0!
    await swap.restore();
    await Bun.sleep(10);
    expect(transport.isSwapping()).toBe(false);
    expect(tickFn).toBeDefined();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.swapGeneration).toBe(0);
    expect(sent[1]?.stats?.bytesSent).toBeGreaterThan(0);

    // Begin swap again and commit to nextPeer at swapGen 1 -> no mid-swap send, fresh publish at swapGen 1!
    const swap2 = await transport.beginSwap();
    expect(transport.isSwapping()).toBe(true);
    await publisher.publishNow();
    await Bun.sleep(10);
    expect(sent).toHaveLength(2);

    const peer2 = new FakeVideoPeer();
    const prep2 = transport.preparePeer(peer2);
    (prep2.transceiver as FakeVideoTransceiver).currentDirection = "sendonly";
    swapGen = 1;
    await swap2.commit(peer2, prep2);
    await Bun.sleep(10);
    expect(transport.isSwapping()).toBe(false);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.swapGeneration).toBe(1);

    publisher.stop();

    // 2) P2 #7: readStats() fences sourceEpoch across switchScreenShare() and resets lastStats so
    //    no cross-track fps delta is ever computed on window-to-window screen switches.
    let nowMs = 1_000;
    let screenSeq = 0;
    const switchTransport = createLiveVideoTransport({
      now: () => nowMs,
      getCapabilities: () => ({ codecs: SAMPLE_CODECS }),
      getDisplayMedia: async () =>
        new FakeVideoStream(new FakeVideoTrack(`screen-win-${++screenSeq}`)),
    });
    const statsPeer = new FakeVideoPeer();
    const statsPrep = switchTransport.preparePeer(statsPeer);
    const statsTx = statsPrep.transceiver as FakeVideoTransceiver;
    statsTx.currentDirection = "sendonly";
    await switchTransport.bindPeer(statsPeer, statsPrep);
    expect(await switchTransport.startScreenShare()).toEqual({ started: true });

    let statsCall = 0;
    const holdRead = Promise.withResolvers<void>();
    statsPeer.getStats = async () => {
      statsCall += 1;
      if (statsCall === 1) {
        return new Map([
          [
            "out-1",
            {
              type: "outbound-rtp",
              kind: "video",
              bytesSent: 50_000,
              framesEncoded: 100,
              framesSent: 100,
              codecId: "codec-1",
            },
          ],
          ["codec-1", { type: "codec", mimeType: "video/H264" }],
        ]);
      }
      if (statsCall === 2) {
        await holdRead.promise;
        return new Map([
          [
            "out-1",
            {
              type: "outbound-rtp",
              kind: "video",
              bytesSent: 90_000,
              framesEncoded: 130,
              framesSent: 130,
              codecId: "codec-1",
            },
          ],
          ["codec-1", { type: "codec", mimeType: "video/H264" }],
        ]);
      }
      // After switchScreenShare(), fresh stats without framesPerSecond must NOT compute a delta
      // against pre-switch framesEncoded=100!
      return new Map([
        [
          "out-2",
          {
            type: "outbound-rtp",
            kind: "video",
            bytesSent: 55_000,
            framesEncoded: 160,
            framesSent: 160,
            codecId: "codec-1",
          },
        ],
        ["codec-1", { type: "codec", mimeType: "video/H264" }],
      ]);
    };

    const first = await switchTransport.readStats();
    expect(first?.framesEncoded).toBe(100);

    // Start in-flight readStats(), switch screen window before it resolves -> MUST drop stale read!
    nowMs = 2_000;
    const staleReadPromise = switchTransport.readStats();
    expect(await switchTransport.switchScreenShare()).toEqual({ switched: true });
    holdRead.resolve();
    expect(await staleReadPromise).toBeNull();

    // Next readStats() after switchScreenShare() MUST have fps === null (no cross-track delta against 100)!
    nowMs = 3_000;
    const afterSwitch = await switchTransport.readStats();
    expect(afterSwitch).not.toBeNull();
    expect(afterSwitch?.framesEncoded).toBe(160);
    expect(afterSwitch?.fps).toBeNull();

    await switchTransport.reset();
    await transport.reset();
  });
});
