import { expect, jest, mock, spyOn, test } from "bun:test";
import { createMobilePrewarmController, finalMobileHangup } from "./instant-connect-lifecycle.ts";
import {
  AndroidOpenAiMedia,
  createSafeNativeInstantConnectHooks,
  isCapacitorUnimplementedError,
  type NativeMediaStats,
  type NativeOpenAiBridge,
} from "./native-openai-media.ts";

function harness(dcid?: 4, serviceId?: string) {
  let state!: (event: { id: string; state: "open" | "closed" | "failed" }) => void;
  let event!: (value: { id: string; message: string }) => void;
  const removed = mock(async () => {});
  const answered = Promise.withResolvers<void>();
  const native = {
    addListener: async (kind: "event" | "state", callback: typeof event | typeof state) => {
      if (kind === "event") event = callback as typeof event;
      else state = callback as typeof state;
      return { remove: removed };
    },
    offer: mock(async () => ({ sdp: "offer" })),
    answer: mock(async () => answered.resolve()),
    send: mock(async () => {}),
    close: mock(async () => {}),
    setAudio: mock(async () => {}),
    setVideoEnabled: mock(async () => {}),
    stats: mock(async (): Promise<NativeMediaStats> => {
      throw new Error("Unrequested stats");
    }),
  } satisfies NativeOpenAiBridge;
  const session = {
    sessionId: "thread",
    connectionEpoch: 7,
    openaiDataChannelId: dcid,
    provider: "openai" as const,
  };
  const control: { session: typeof session | undefined } = { session };
  const hooks = {
    event: mock(() => {}),
    signal: mock(async () => ({ answerSdp: "answer" })),
    disconnected: mock(() => {}),
    current: mock(() => true),
    controlSession: () => control.session,
  };
  const media = new AndroidOpenAiMedia("call", session, hooks, native, serviceId);
  async function connectReady(sendOnly: boolean, inputEnabled = true) {
    const connecting = media.connect(sendOnly, inputEnabled);
    await answered.promise;
    event({ id: "call", message: '{"type":"session.started"}' });
    await connecting;
  }
  return { media, native, hooks, removed, event, state, control, session, answered, connectReady };
}

test("a replacement peer starts muted under the original service and closes only its own peer", async () => {
  const { media, native, state, hooks, connectReady } = harness(4, "ongoing-service");
  await connectReady(false, false);
  expect(native.offer).toHaveBeenCalledWith({
    id: "call",
    callId: "ongoing-service",
    dcid: 4,
    sendOnly: false,
    inputEnabled: false,
  });
  state({ id: "previous-peer", state: "failed" });
  expect(hooks.disconnected).not.toHaveBeenCalled();
  expect(media.negotiated).toBeTrue();
  await media.close();
  expect(native.close).toHaveBeenCalledWith({ id: "call", callId: "ongoing-service" });
});

for (const dcid of [undefined, 4] as const) {
  test(`native peer and signaling share the session's ${dcid ?? "legacy"} channel`, async () => {
    const { media, native, hooks, connectReady } = harness(dcid);
    const expected = dcid === undefined ? {} : { dcid };
    await connectReady(false);
    expect(native.offer).toHaveBeenCalledWith({ id: "call", sendOnly: false, ...expected });
    expect(hooks.signal).toHaveBeenCalledWith({
      sessionId: "thread",
      connectionEpoch: 7,
      sdp: "offer",
      ...expected,
    });
    expect(native.answer).toHaveBeenCalledWith({ id: "call", sdp: "answer" });
    await media.setInputEnabled(false);
    expect(native.setAudio).toHaveBeenCalledWith({
      id: "call",
      inputEnabled: false,
      outputEnabled: true,
    });
    expect(native.stats).not.toHaveBeenCalled();
    await media.close();
  });
}

test("session.started releases pending sends and callbacks from another call have no effect", async () => {
  const { media, native, hooks, event, state, removed, answered } = harness(4);
  const connecting = media.connect(true);
  await answered.promise;
  expect(native.offer).toHaveBeenCalledWith({ id: "call", sendOnly: true, dcid: 4 });
  expect(await media.send({ type: "first" })).toBe(false);
  state({ id: "call", state: "open" });
  const sent = media.send({ type: "second" });
  event({ id: "old", message: '{"type":"session.started"}' });
  state({ id: "old", state: "closed" });
  await Promise.resolve();
  expect(media.sessionStarted).toBe(false);
  expect(native.send).not.toHaveBeenCalled();
  expect(hooks.disconnected).not.toHaveBeenCalled();
  event({ id: "call", message: '{"type":"session.started"}' });
  expect(media.sessionStarted).toBe(true);
  expect(await sent).toBe(true);
  await connecting;
  expect(native.send).toHaveBeenCalledWith({ id: "call", message: '{"type":"second"}' });
  const closing = media.close();
  await Promise.all([closing, media.close()]);
  event({ id: "call", message: '{"type":"session.started"}' });
  expect(hooks.event).toHaveBeenCalledTimes(1);
  expect(removed).toHaveBeenCalledTimes(2);
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledWith({ id: "call" });
  expect(await media.send({ type: "third" })).toBe(false);
});

test("a late signaling answer cannot attach to a closed peer", async () => {
  const { media, native, hooks } = harness(4);
  const answer = Promise.withResolvers<{ answerSdp: string }>();
  const signaling = Promise.withResolvers<void>();
  hooks.signal.mockImplementation(async () => {
    signaling.resolve();
    return answer.promise;
  });
  const connecting = media.connect(false);
  await signaling.promise;
  await media.close();
  answer.resolve({ answerSdp: "late" });
  await expect(connecting).rejects.toThrow("cancelled");
  expect(native.answer).not.toHaveBeenCalled();
});

test("a provider answer accepted during a same-session control resume survives at the latest teardown epoch", async () => {
  const { media, native, hooks, control, session, event, answered } = harness(4);
  const answer = Promise.withResolvers<{ answerSdp: string }>();
  const posted = Promise.withResolvers<void>();
  hooks.signal.mockImplementation(() => {
    posted.resolve();
    return answer.promise;
  });
  const connecting = media.connect(false);
  await posted.promise;
  control.session = undefined;
  expect(media.survivesControlDisconnect).toBeTrue();
  control.session = { ...session, connectionEpoch: 8 };
  media.resumeControl(control.session);
  answer.resolve({ answerSdp: "accepted" });
  await answered.promise;
  event({ id: "call", message: '{"type":"session.started"}' });
  await connecting;
  expect(native.answer).toHaveBeenCalledWith({ id: "call", sdp: "accepted" });
  expect(media.signalingIdentity.connectionEpoch).toBe(8);
  await media.close();
});

test("a replaced control epoch invalidates pending native operations and callbacks", async () => {
  const { media, native, hooks, state, event, control, session } = harness(4);
  const offer = Promise.withResolvers<{ sdp: string }>();
  const offering = Promise.withResolvers<void>();
  native.offer.mockImplementation(async () => {
    offering.resolve();
    return offer.promise;
  });
  const connecting = media.connect(false);
  await offering.promise;
  control.session = { ...session, connectionEpoch: 8 };
  media.resumeControl(control.session);
  expect(media.survivesControlDisconnect).toBe(false);
  expect(media.signalingIdentity.connectionEpoch).toBe(7);
  state({ id: "call", state: "failed" });
  event({ id: "call", message: '{"type":"session.started"}' });
  offer.resolve({ sdp: "late" });
  await expect(connecting).rejects.toThrow("cancelled");
  expect(hooks.signal).not.toHaveBeenCalled();
  expect(hooks.event).not.toHaveBeenCalled();
  expect(hooks.disconnected).not.toHaveBeenCalled();
  await media.close();
});

test("terminal native state cancels queued messages and native release failures propagate", async () => {
  const { media, native, hooks, state, removed, answered } = harness(4);
  const connecting = media.connect(false);
  await answered.promise;
  state({ id: "call", state: "open" });
  const pending = media.send({ type: "queued" });
  state({ id: "call", state: "failed" });
  expect(await pending).toBe(false);
  await expect(connecting).rejects.toThrow("cancelled");
  expect(hooks.disconnected).toHaveBeenCalledTimes(1);
  expect(native.send).not.toHaveBeenCalled();
  native.close.mockRejectedValue(new Error("native release failed"));
  await expect(media.close()).rejects.toThrow("native release failed");
  expect(removed).toHaveBeenCalledTimes(2);
});

test("recent audible inbound audio holds playback active through short gaps but silence expires", async () => {
  const { media, native, connectReady } = harness();
  await connectReady(false);
  const clock = spyOn(performance, "now").mockReturnValue(1000);
  try {
    const output = (level: number) =>
      native.stats.mockResolvedValue({ outputLevel: level } as NativeMediaStats);
    output(0.001);
    await media.stats();
    expect(media.playbackActive).toBeFalse();
    output(0.1);
    await media.stats();
    expect(media.playbackActive).toBeTrue();
    output(0);
    await media.stats();
    clock.mockReturnValue(1300);
    expect(media.playbackActive).toBeTrue();
    clock.mockReturnValue(1800);
    await media.stats();
    expect(media.playbackActive).toBeFalse();
  } finally {
    clock.mockRestore();
    await media.close();
  }
});

test("unknown playout holds a farewell until the meter observes silence again", async () => {
  const { media, native, connectReady } = harness();
  await connectReady(false);
  const clock = spyOn(performance, "now").mockReturnValue(1000);
  try {
    expect(media.playbackActive).toBeTrue();
    native.stats.mockResolvedValue({ outputLevel: 0 } as NativeMediaStats);
    await media.stats();
    expect(media.playbackActive).toBeFalse();
    native.stats.mockRejectedValueOnce(new Error("sample unavailable"));
    await expect(media.stats()).rejects.toThrow("sample unavailable");
    expect(media.playbackActive).toBeTrue();
    await media.stats();
    expect(media.playbackActive).toBeFalse();
    clock.mockReturnValue(1900);
    expect(media.playbackActive).toBeTrue();
  } finally {
    clock.mockRestore();
    await media.close();
  }
});

test("established media carries events and interrupts through control loss and follows the resumed hangup epoch", async () => {
  const { media, native, hooks, event, control, session, connectReady } = harness(4);
  await connectReady(false);
  control.session = undefined;
  expect(media.survivesControlDisconnect).toBe(true);
  expect(media.sessionStarted).toBe(true);
  for (const type of ["session.input_transcript.delta", "session.output_transcript.delta"]) {
    event({ id: "call", message: JSON.stringify({ type, delta: "Bye!" }) });
    expect(hooks.event).toHaveBeenCalledWith({ type, delta: "Bye!" });
  }
  expect(await media.send({ type: "session.instructions.append" })).toBe(true);
  expect(native.send).toHaveBeenCalledTimes(1);
  expect(media.signalingIdentity).toEqual({ sessionId: "thread", connectionEpoch: 7 });

  media.resumeControl({ ...session, sessionId: "other", connectionEpoch: 10 });
  media.resumeControl({ ...session, provider: "gemini", connectionEpoch: 12 });
  expect(media.signalingIdentity.connectionEpoch).toBe(7);
  control.session = { ...session, connectionEpoch: 9 };
  media.resumeControl(control.session);
  media.resumeControl(session);
  control.session = undefined;
  expect(media.signalingIdentity).toEqual({ sessionId: "thread", connectionEpoch: 9 });
  expect(native.offer).toHaveBeenCalledTimes(1);
  hooks.current.mockReturnValue(false);
  expect(await media.send({ type: "stale" })).toBe(false);
  event({ id: "call", message: '{"type":"stale"}' });
  expect(hooks.event).not.toHaveBeenCalledWith({ type: "stale" });
  await media.close();
});

test("transport negotiation without session.started times out and releases a queued send", async () => {
  jest.useFakeTimers();
  const { media, state, answered, native } = harness(4);
  try {
    const connecting = media.connect(false);
    await answered.promise;
    await Promise.resolve();
    state({ id: "call", state: "open" });
    const sending = media.send({ type: "queued" });
    jest.advanceTimersByTime(20_000);
    await expect(connecting).rejects.toThrow("session start timed out");
    expect(await sending).toBe(false);
    expect(native.send).not.toHaveBeenCalled();
  } finally {
    await media.close();
    jest.useRealTimers();
  }
});

test("connect forwards non-unity outputGain to native offer", async () => {
  const { media, native, answered, event } = harness(4, "gain-service");
  const connecting = media.connect(false, true, false, 1.88);
  await answered.promise;
  event({ id: "call", message: '{"type":"session.started"}' });
  await connecting;
  expect(native.offer).toHaveBeenCalledWith({
    id: "call",
    callId: "gain-service",
    dcid: 4,
    sendOnly: false,
    outputGain: 1.88,
  });
  await media.close();
});

test("setInputEnabled and setOutputEnabled preserve each other's audio state without clobbering", async () => {
  const { media, native, answered, event } = harness(4);
  const connecting = media.connect(false, false);
  await answered.promise;
  event({ id: "call", message: '{"type":"session.started"}' });
  await connecting;

  await media.setOutputEnabled(false);
  expect(native.setAudio).toHaveBeenLastCalledWith({
    id: "call",
    inputEnabled: false,
    outputEnabled: false,
  });

  await media.setInputEnabled(true);
  expect(native.setAudio).toHaveBeenLastCalledWith({
    id: "call",
    inputEnabled: true,
    outputEnabled: false,
  });

  await media.setOutputEnabled(true);
  expect(native.setAudio).toHaveBeenLastCalledWith({
    id: "call",
    inputEnabled: true,
    outputEnabled: true,
  });

  await media.close();
});

test("connect forwards opt-in videoEnabled, toggles native video, and exposes video stats", async () => {
  const { media, native, answered, event } = harness(4, "video-service");
  const connecting = media.connect(false, true, false, undefined, true);
  await answered.promise;
  event({ id: "call", message: '{"type":"session.started"}' });
  await connecting;
  expect(native.offer).toHaveBeenCalledWith({
    id: "call",
    callId: "video-service",
    dcid: 4,
    sendOnly: false,
    videoEnabled: true,
  });

  await media.setVideoEnabled(true);
  await media.setVideoEnabled(false);
  expect(native.setVideoEnabled).toHaveBeenNthCalledWith(1, { id: "call", enabled: true });
  expect(native.setVideoEnabled).toHaveBeenNthCalledWith(2, { id: "call", enabled: false });

  native.stats.mockResolvedValue({
    outputLevel: 0,
    video: {
      enabled: true,
      sending: true,
      bytesSent: 4096,
      framesEncoded: 24,
      framesSent: 23,
      packetsSent: 30,
      direction: "sendonly",
      currentDirection: "sendonly",
    },
  } as NativeMediaStats);
  const stats = await media.stats();
  expect(stats.video).toEqual({
    enabled: true,
    sending: true,
    bytesSent: 4096,
    framesEncoded: 24,
    framesSent: 23,
    packetsSent: 30,
    direction: "sendonly",
    currentDirection: "sendonly",
  });
  await media.close();
});

test("setVideoEnabled is a safe no-op when native bridge omits it", async () => {
  const { native, hooks, session } = harness(4);
  const { setVideoEnabled: _omitted, ...legacyNative } = native;
  const media = new AndroidOpenAiMedia("call", session, hooks, legacyNative);
  await expect(media.setVideoEnabled(true)).resolves.toBeUndefined();
  await media.close();
});

test("prewarm + activate runs Instant Connect flow, unmutes audio, and reports latency telemetry", async () => {
  let state!: (event: { id: string; state: "open" | "closed" | "failed" }) => void;
  let event!: (value: { id: string; message: string }) => void;
  const answered = Promise.withResolvers<void>();
  const native: NativeOpenAiBridge = {
    addListener: async (kind: "event" | "state", callback: typeof event | typeof state) => {
      if (kind === "event") event = callback as typeof event;
      else state = callback as typeof state;
      return { remove: async () => {} };
    },
    offer: mock(async () => ({ sdp: "offer" })),
    answer: mock(async () => answered.resolve()),
    send: mock(async () => {}),
    close: mock(async () => {}),
    setAudio: mock(async () => {}),
    setVideoEnabled: mock(async () => {}),
    stats: mock(async (): Promise<NativeMediaStats> => ({ outputLevel: 0.08 }) as NativeMediaStats),
  };
  const session = {
    sessionId: "thread",
    connectionEpoch: 7,
    openaiDataChannelId: 4 as const,
    provider: "openai" as const,
  };
  const warmConnection = mock(async () => ({
    ticketId: "tkt_android_1",
    answerSdp: "v=0\r\nwarm-answer",
    expiresAtMs: Date.now() + 600_000,
    surface: "android" as const,
    dcid: 4,
  }));
  const activateConnection = mock(async () => ({
    ok: true as const,
    providerSessionId: "sess_android_live_1",
    connectMode: "instant_connect" as const,
    ticketAgeMs: 1200,
    refreshedCount: 0,
  }));
  const revokeConnection = mock(async () => {});
  const reportedLatency: unknown[] = [];

  const media = new AndroidOpenAiMedia(
    "call",
    session,
    {
      event: mock(() => {}),
      signal: mock(async () => ({ answerSdp: "answer" })),
      disconnected: mock(() => {}),
      current: mock(() => true),
      controlSession: () => session,
      surface: "android",
      warmConnection,
      activateConnection,
      revokeConnection,
      reportLatency: (sample) => {
        reportedLatency.push(sample);
      },
    },
    native,
    "ic-service-1",
  );

  const warmed = await media.prewarm({ sendOnly: true });
  expect(warmed.ticketId).toBe("tkt_android_1");
  expect(media.warmed).toBe(true);
  expect(native.offer).toHaveBeenCalledWith({
    id: "call",
    callId: "ic-service-1",
    dcid: 4,
    sendOnly: true,
    prewarm: true,
    startMuted: true,
    inputEnabled: false,
    outputEnabled: false,
  });
  expect(warmConnection).toHaveBeenCalledWith({
    sessionId: "thread",
    sdp: "offer",
    dcid: 4,
    surface: "android",
    voiceCallId: "ic-service-1",
    audioOnly: true,
  });
  expect(native.answer).not.toHaveBeenCalled();

  const activating = media.activate({ inputEnabled: true, supportsAnalysisSwap: true });
  await answered.promise;
  state({ id: "call", state: "open" });
  event({
    id: "call",
    message: JSON.stringify({
      type: "session.started",
      session: { id: "sess_android_live_1" },
    }),
  });
  const result = await activating;

  expect(result.ok).toBe(true);
  expect(native.answer).toHaveBeenCalledWith({ id: "call", sdp: "v=0\r\nwarm-answer" });
  expect(native.setAudio).toHaveBeenCalledWith({
    id: "call",
    callId: "ic-service-1",
    inputEnabled: true,
    outputEnabled: true,
  });
  expect(activateConnection).toHaveBeenCalledWith({
    sessionId: "thread",
    connectionEpoch: 7,
    ticketId: "tkt_android_1",
    providerSessionId: "sess_android_live_1",
    surface: "android",
    voiceCallId: "ic-service-1",
    supportsAnalysisSwap: true,
  });
  // Latency telemetry waits for first audible stats() sample so firstAudioAtMs is populated.
  expect(reportedLatency).toHaveLength(0);
  await media.stats();
  expect(reportedLatency).toHaveLength(1);
  const sample = reportedLatency[0] as {
    connectMode: string;
    surface: string;
    tapToFirstAudioMs?: number;
    stageTimestampsMs?: { firstAudioAtMs?: number };
  };
  expect(sample.connectMode).toBe("instant_connect");
  expect(sample.surface).toBe("android");
  expect(sample.stageTimestampsMs?.firstAudioAtMs).toBeNumber();
  expect(sample.tapToFirstAudioMs).toBeNumber();
  expect(revokeConnection).not.toHaveBeenCalled();
  await media.close();
});

test("prewarm revokes unconsumed ticket on close and falls back cleanly on expired ticket", async () => {
  const { native, hooks, session } = harness(4);
  const revokeConnection = mock(async () => {});
  const media = new AndroidOpenAiMedia(
    "call",
    session,
    {
      ...hooks,
      surface: "ios",
      warmConnection: async () => ({
        ticketId: "tkt_ios_unconsumed",
        answerSdp: "v=0\r\nwarm-answer",
        expiresAtMs: Date.now() + 600_000,
      }),
      activateConnection: async () => ({
        ok: false as const,
        connectMode: "instant_connect_fallback" as const,
        fallbackReason: "expired",
      }),
      revokeConnection,
    },
    native,
  );
  await media.prewarm();
  await media.close();
  expect(revokeConnection).toHaveBeenCalledWith("tkt_ios_unconsumed");

  // Expired ticket check on activate.
  const revokeExpired = mock(async () => {});
  const expiring = new AndroidOpenAiMedia(
    "call",
    session,
    {
      ...hooks,
      surface: "android",
      warmConnection: async () => ({
        ticketId: "tkt_expired",
        answerSdp: "v=0\r\nwarm-answer",
        expiresAtMs: Date.now() + 5_000, // inside 30s safety margin
      }),
      activateConnection: async () => ({
        ok: true as const,
        providerSessionId: "unused",
        connectMode: "instant_connect" as const,
        ticketAgeMs: 0,
        refreshedCount: 0,
      }),
      revokeConnection: revokeExpired,
    },
    native,
  );
  await expiring.prewarm();
  const fallback = await expiring.activate();
  expect(fallback).toEqual({
    ok: false,
    connectMode: "instant_connect_fallback",
    fallbackReason: "expired",
    ticketId: "tkt_expired",
  });
  expect(revokeExpired).toHaveBeenCalledWith("tkt_expired");
  await expiring.close();
});

function makeStandaloneBridge() {
  let state!: (event: { id: string; state: "open" | "closed" | "failed" }) => void;
  let event!: (value: { id: string; message: string }) => void;
  const answered = Promise.withResolvers<void>();
  const native: NativeOpenAiBridge = {
    addListener: async (kind: "event" | "state", callback: typeof event | typeof state) => {
      if (kind === "event") event = callback as typeof event;
      else state = callback as typeof state;
      return { remove: async () => {} };
    },
    offer: mock(async () => ({ sdp: "offer" })),
    answer: mock(async () => answered.resolve()),
    send: mock(async () => {}),
    close: mock(async () => {}),
    setAudio: mock(async () => {}),
    setVideoEnabled: mock(async () => {}),
    stats: mock(async (): Promise<NativeMediaStats> => ({ outputLevel: 0 }) as NativeMediaStats),
  };
  return {
    native,
    answered,
    emitState: (payload: { id: string; state: "open" | "closed" | "failed" }) => state(payload),
    emitEvent: (payload: { id: string; message: string }) => event(payload),
  };
}

for (const outcome of [
  "success",
  "rejected",
  "cancelled",
  "exception",
  "empty",
  "string-ok",
  "missing-provider",
  "wrong-provider",
  "promotion",
  "cleanup-failed",
  "hangup-during-cleanup",
] as const) {
  test("warm activation keeps audio and pending speech gated: " + outcome, async () => {
    const { native, answered, emitEvent } = makeStandaloneBridge();
    const session = { sessionId: "thread", provider: "openai" as const, connectionEpoch: 5 };
    const posted = Promise.withResolvers<void>();
    const authorized = Promise.withResolvers<void>();
    let current = true;
    let eligible = false;
    const retained = mock((_identity: { sessionId: string; connectionEpoch: number }) => {});
    let bound: AndroidOpenAiMedia | undefined;
    let pending = true;
    let cleanup: (() => Promise<void>) | undefined;
    const endRemoteCall = mock(
      async (request: {
        reason?: "media-recovery";
        voiceCallId: string;
        sessionId: string;
        connectionEpoch: number;
      }) => {
        if (request.reason && outcome === "cleanup-failed") throw new Error("unconfirmed DELETE");
        if (request.reason && outcome === "hangup-during-cleanup") current = false;
        return { closed: true };
      },
    );
    const promote = mock(async () => {
      expect(bound?.sessionStarted).toBeTrue();
      if (outcome === "promotion") throw new Error("audio unavailable");
    });
    const controller = createMobilePrewarmController({
      nativeBridge: { ...native, activatePrewarmed: promote },
      surface: "ios",
      createPeerId: () => "peer",
      controlSession: () => session,
      isEligible: () => eligible,
      isInstantConnectUnsupported: () => false,
      isLatencyTelemetryUnsupported: () => true,
      warmConnection: async () => ({
        ticketId: "ticket",
        answerSdp: "answer",
        expiresAtMs: Date.now() + 60000,
        surface: "ios",
        dcid: 4,
      }),
      activateConnection: async () => {
        posted.resolve();
        await authorized.promise;
        if (["exception", "cleanup-failed", "hangup-during-cleanup"].includes(outcome))
          throw new Error("x".repeat(500));
        // Simulate untyped bridge JSON, not the declared result union.
        if (outcome === "empty") return {} as never;
        if (outcome === "string-ok") return { ok: "true", providerSessionId: "live" } as never;
        if (outcome === "missing-provider") return { ok: true } as never;
        if (outcome === "rejected")
          return { ok: false, connectMode: "instant_connect_fallback", fallbackReason: "" };
        return {
          ok: true,
          connectMode: "instant_connect",
          providerSessionId: outcome === "wrong-provider" ? "other" : "live",
          ticketAgeMs: 100,
          refreshedCount: 0,
        };
      },
      revokeConnection: async () => {},
      reportLatency: () => {},
      prewarmOptions: () => ({ videoEnabled: true }),
    });
    controller.schedule(session);
    expect(native.offer).not.toHaveBeenCalled();
    for (let i = 0; i < (outcome === "success" ? 2 : 1); i++) {
      eligible = true;
      controller.schedule(session);
      await Bun.sleep(0);
      expect(controller.hasWarmedPeer()).toBeTrue();
      eligible = false;
      pending = true;
      const activation = controller.tryActivateWarmed({
        session,
        callId: "voice" + i,
        tapAtMs: performance.now(),
        supportsAnalysisSwap: true,
        isCurrent: () => current,
        assertCurrent: () => {
          if (!current) throw new Error("cancelled");
        },
        getInputEnabled: () => true,
        getOutputEnabled: () => true,
        installPendingCleanup: (fn) => {
          cleanup = fn;
        },
        clearPendingCleanup: () => {
          cleanup = undefined;
        },
        onBeforeCommit: (media) => {
          bound = media;
          media.rebindActiveHooks({
            current: () => current,
            disconnected: () => {},
            event: (e) => {
              if (e.type === "session.started" && bound?.sessionStarted) pending = false;
            },
          });
        },
        onRecoveryClaim: retained,
        onRollbackCommitFailure: () => {
          bound = undefined;
        },
        endRemoteCall,
      });
      await answered.promise;
      emitEvent({
        id: "peer",
        message: JSON.stringify({ type: "session.started", session: { id: "live" } }),
      });
      await posted.promise;
      expect(promote).toHaveBeenCalledTimes(i);
      expect(bound).toBeUndefined();
      expect(pending).toBeTrue();
      if (outcome === "cancelled") {
        current = false;
        await cleanup?.();
      }
      authorized.resolve();
      if (outcome === "cleanup-failed" || outcome === "hangup-during-cleanup") {
        await expect(activation).rejects.toThrow(
          outcome === "cleanup-failed" ? "unconfirmed DELETE" : "cancelled",
        );
        expect(endRemoteCall.mock.calls.map(([request]) => request.reason)).toEqual([
          "media-recovery",
          undefined,
        ]);
      } else if (outcome === "cancelled") {
        await expect(activation).rejects.toThrow("cancelled");
        expect(endRemoteCall).toHaveBeenCalledWith({
          sessionId: "thread",
          connectionEpoch: 5,
          voiceCallId: "voice0",
        });
      } else {
        const result = await activation;
        if (outcome === "success") {
          expect(result.status).toBe("activated");
          expect(pending).toBeFalse();
          expect(promote).toHaveBeenCalledTimes(i + 1);
          if (result.status === "activated") await result.media.close();
          bound = undefined;
          continue;
        }
        expect(result.status).toBe("fallback");
        if (result.status === "fallback") expect(result.fallbackReason).toMatch(/^.{1,128}$/);
      }
      if (
        [
          "promotion",
          "exception",
          "empty",
          "string-ok",
          "missing-provider",
          "wrong-provider",
        ].includes(outcome)
      ) {
        // No direct signal yet: cancellation or a failed offer must still have a hangup fence.
        const claim = retained.mock.calls[0]?.[0];
        const failedOffer = {
          signalingStarted: false,
          signalingIdentity: session,
          callId: "voice0",
        };
        for (const media of [undefined, failedOffer]) {
          expect(finalMobileHangup(media, claim, "voice0", undefined, session)).toEqual({
            sessionId: "thread",
            connectionEpoch: 5,
            voiceCallId: "voice0",
          });
          expect(finalMobileHangup(media, undefined, "voice0", undefined, session)).toBeUndefined();
        }
        expect(endRemoteCall.mock.calls).toEqual([
          [
            {
              sessionId: "thread",
              connectionEpoch: 5,
              voiceCallId: "voice0",
              reason: "media-recovery",
            },
          ],
        ]);
        expect(bound).toBeUndefined();
      } else expect(retained).not.toHaveBeenCalled();
      if (outcome === "rejected") expect(endRemoteCall).not.toHaveBeenCalled();
      expect(promote).toHaveBeenCalledTimes(outcome === "promotion" ? 1 : 0);
      expect(native.setAudio).not.toHaveBeenCalled();
      expect(native.close).toHaveBeenCalled();
      expect(pending).toBeTrue();
    }
  });
}
test("resumeControl updates warmed session epoch before signalingStarted and suppresses disconnect until activated (P1 #12)", async () => {
  const { native, answered, emitState, emitEvent } = makeStandaloneBridge();
  const session = {
    sessionId: "thread",
    connectionEpoch: 7,
    openaiDataChannelId: 4 as const,
    provider: "openai" as const,
  };
  const control: { session: typeof session | undefined } = { session };
  const disconnected = mock(() => {});
  const activateConnection = mock(async () => ({
    ok: true as const,
    providerSessionId: "sess_resumed_1",
    connectMode: "instant_connect" as const,
    ticketAgeMs: 500,
    refreshedCount: 0,
  }));
  const media = new AndroidOpenAiMedia(
    "call",
    session,
    {
      event: mock(() => {}),
      signal: mock(async () => ({ answerSdp: "answer" })),
      disconnected,
      current: () => true,
      controlSession: () => control.session,
      surface: "android",
      warmConnection: async () => ({
        ticketId: "tkt_resume_1",
        answerSdp: "v=0\r\nwarm-answer",
        expiresAtMs: Date.now() + 600_000,
      }),
      activateConnection,
    },
    native,
  );

  await media.prewarm();
  expect(media.warmed).toBe(true);
  // Control WS reconnects with a newer epoch while prewarmed.
  const resumedSession = { ...session, connectionEpoch: 9 };
  control.session = resumedSession;
  media.resumeControl(resumedSession);
  expect(media.signalingIdentity.connectionEpoch).toBe(9);

  const activating = media.activate({ inputEnabled: true });
  await answered.promise;
  emitEvent({
    id: "call",
    message: JSON.stringify({ type: "session.started", session: { id: "sess_resumed_1" } }),
  });
  const result = await activating;
  expect(result.ok).toBe(true);
  expect(activateConnection).toHaveBeenCalledWith(
    expect.objectContaining({ connectionEpoch: 9, ticketId: "tkt_resume_1" }),
  );

  // Now that activation succeeded, a subsequent transport failure DOES trigger hooks.disconnected().
  emitState({ id: "call", state: "failed" });
  expect(disconnected).toHaveBeenCalledTimes(1);
  await media.close();
});

test("suppresses hooks.disconnected() when a prewarmed peer closes before activation succeeds (P1 #12)", async () => {
  const { native, emitState } = makeStandaloneBridge();
  const session = {
    sessionId: "thread",
    connectionEpoch: 7,
    openaiDataChannelId: 4 as const,
    provider: "openai" as const,
  };
  const disconnected = mock(() => {});
  const media = new AndroidOpenAiMedia(
    "call",
    session,
    {
      event: mock(() => {}),
      signal: mock(async () => ({ answerSdp: "answer" })),
      disconnected,
      current: () => true,
      controlSession: () => session,
      surface: "android",
      warmConnection: async () => ({
        ticketId: "tkt_disc_1",
        answerSdp: "v=0\r\nwarm-answer",
        expiresAtMs: Date.now() + 600_000,
      }),
      activateConnection: async () => ({
        ok: false as const,
        connectMode: "instant_connect_fallback" as const,
        fallbackReason: "expired",
      }),
    },
    native,
  );

  await media.prewarm();
  emitState({ id: "call", state: "closed" });
  expect(disconnected).not.toHaveBeenCalled();
  await media.close();
});

test("deferred latency telemetry flushes via bounded timeout when no audible stats arrive (P1 #12)", async () => {
  jest.useFakeTimers();
  const { native, answered, emitEvent } = makeStandaloneBridge();
  const session = {
    sessionId: "thread",
    connectionEpoch: 7,
    openaiDataChannelId: 4 as const,
    provider: "openai" as const,
  };
  const reported: unknown[] = [];
  const media = new AndroidOpenAiMedia(
    "call",
    session,
    {
      event: mock(() => {}),
      signal: mock(async () => ({ answerSdp: "answer" })),
      disconnected: mock(() => {}),
      current: () => true,
      controlSession: () => session,
      surface: "android",
      reportLatency: (sample) => {
        reported.push(sample);
      },
    },
    native,
  );
  try {
    const connecting = media.connect(false);
    await answered.promise;
    emitEvent({ id: "call", message: '{"type":"session.started"}' });
    await connecting;
    expect(reported).toHaveLength(0);
    jest.advanceTimersByTime(5_100);
    expect(reported).toHaveLength(1);
  } finally {
    await media.close();
    jest.useRealTimers();
  }
});

test("createSafeNativeInstantConnectHooks caches Capacitor Proxy UNIMPLEMENTED rejections cleanly (P0 #3)", async () => {
  let warmCalls = 0;
  let telemetryCalls = 0;
  // Simulate Capacitor registerPlugin Proxy where every method exists as a function and rejects UNIMPLEMENTED.
  const capacitorProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        return async () => {
          if (prop === "warmOpenAiConnection") warmCalls += 1;
          if (prop === "reportCallLatency") telemetryCalls += 1;
          throw Object.assign(new Error(`"${String(prop)}" is not implemented on android`), {
            code: "UNIMPLEMENTED",
          });
        };
      },
    },
  ) as Parameters<typeof createSafeNativeInstantConnectHooks>[0];

  expect(isCapacitorUnimplementedError({ code: "UNIMPLEMENTED" })).toBe(true);
  expect(isCapacitorUnimplementedError(new Error("method is not implemented"))).toBe(true);
  expect(isCapacitorUnimplementedError(new Error("network timeout"))).toBe(false);

  const safe = createSafeNativeInstantConnectHooks(capacitorProxy);
  expect(safe.instantConnectUnsupported).toBe(false);
  expect(safe.latencyTelemetryUnsupported).toBe(false);

  await expect(
    safe.warmConnection({ sessionId: "s1", sdp: "v=0\r\n", surface: "android" }),
  ).rejects.toThrow();
  expect(safe.instantConnectUnsupported).toBe(true);
  expect(warmCalls).toBe(1);

  // Subsequent calls short-circuit without hitting the native proxy again.
  await expect(
    safe.warmConnection({ sessionId: "s1", sdp: "v=0\r\n", surface: "android" }),
  ).rejects.toThrow("not supported");
  expect(warmCalls).toBe(1);

  const fallbackActivate = await safe.activateConnection({
    sessionId: "s1",
    connectionEpoch: 1,
    ticketId: "t1",
    providerSessionId: "p1",
    surface: "android",
  });
  expect(fallbackActivate).toEqual({
    ok: false,
    connectMode: "instant_connect_fallback",
    fallbackReason: "native_unimplemented",
    ticketId: "t1",
  });

  // reportLatency catches UNIMPLEMENTED silently and caches unsupported.
  await safe.reportLatency({
    sampleId: "smp-1",
    surface: "android",
    connectMode: "direct",
    recordedAt: new Date().toISOString(),
  });
  expect(safe.latencyTelemetryUnsupported).toBe(true);
  expect(telemetryCalls).toBe(1);
  await safe.reportLatency({
    sampleId: "smp-2",
    surface: "android",
    connectMode: "direct",
    recordedAt: new Date().toISOString(),
  });
  expect(telemetryCalls).toBe(1);
});

test("idle prewarm with videoEnabled binds callId via activatePrewarmed and rebinds live hooks cleanly", async () => {
  const { native, answered, emitEvent, emitState } = makeStandaloneBridge();
  const activatePrewarmed = mock(async () => {});
  const bridgeWithActivate: NativeOpenAiBridge = {
    ...native,
    activatePrewarmed,
  };
  const session = {
    sessionId: "thread-video",
    connectionEpoch: 11,
    openaiDataChannelId: 4 as const,
    provider: "openai" as const,
  };
  const warmConnection = mock(async () => ({
    ticketId: "tkt_video_1",
    answerSdp: "v=0\r\nwarm-video-answer",
    expiresAtMs: Date.now() + 600_000,
    surface: "android" as const,
    dcid: 4,
  }));
  const activateConnection = mock(async () => ({
    ok: true as const,
    providerSessionId: "sess_video_live_1",
    connectMode: "instant_connect" as const,
    ticketAgeMs: 900,
    refreshedCount: 0,
  }));
  const idleEvent = mock(() => {});
  const idleDisconnected = mock(() => {});
  const liveEvent = mock(() => {});
  const liveDisconnected = mock(() => {});

  const media = new AndroidOpenAiMedia(
    "peer-prewarm-1",
    session,
    {
      current: () => true,
      controlSession: () => session,
      surface: "android",
      event: idleEvent,
      disconnected: idleDisconnected,
      signal: mock(async () => ({ answerSdp: "unused" })),
      warmConnection,
      activateConnection,
    },
    bridgeWithActivate,
  );

  await media.prewarm({ sendOnly: false, videoEnabled: true });
  expect(bridgeWithActivate.offer).toHaveBeenCalledWith({
    id: "peer-prewarm-1",
    dcid: 4,
    sendOnly: false,
    prewarm: true,
    startMuted: true,
    inputEnabled: false,
    outputEnabled: false,
    videoEnabled: true,
  });
  expect(warmConnection).toHaveBeenCalledWith({
    sessionId: "thread-video",
    sdp: "offer",
    dcid: 4,
    surface: "android",
    audioOnly: false,
    videoEnabled: true,
  });
  expect(media.callId).toBeUndefined();

  // Adopt into a live voice call with a newly allocated callId and live hooks.
  media.rebindActiveHooks({
    current: () => true,
    event: liveEvent,
    disconnected: liveDisconnected,
  });
  const activating = media.activate({
    callId: "call-live-99",
    inputEnabled: true,
    supportsAnalysisSwap: true,
  });
  await answered.promise;
  emitEvent({
    id: "peer-prewarm-1",
    message: JSON.stringify({ type: "session.started", session: { id: "sess_video_live_1" } }),
  });
  const result = await activating;
  expect(result.ok).toBe(true);
  expect(media.callId).toBe("call-live-99");
  expect(activatePrewarmed).toHaveBeenCalledWith({
    id: "peer-prewarm-1",
    callId: "call-live-99",
    inputEnabled: true,
    outputEnabled: true,
  });
  expect(bridgeWithActivate.setAudio).not.toHaveBeenCalled();
  expect(activateConnection).toHaveBeenCalledWith({
    sessionId: "thread-video",
    connectionEpoch: 11,
    ticketId: "tkt_video_1",
    providerSessionId: "sess_video_live_1",
    surface: "android",
    voiceCallId: "call-live-99",
    audioOnly: false,
    videoEnabled: true,
    supportsAnalysisSwap: true,
  });
  expect(idleEvent).not.toHaveBeenCalled();
  expect(liveEvent).toHaveBeenCalledTimes(1);

  emitState({ id: "peer-prewarm-1", state: "failed" });
  expect(idleDisconnected).not.toHaveBeenCalled();
  expect(liveDisconnected).toHaveBeenCalledTimes(1);

  await media.close();
  expect(bridgeWithActivate.close).toHaveBeenCalledWith({
    id: "peer-prewarm-1",
    callId: "call-live-99",
  });
});
