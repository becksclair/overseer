import { expect, mock, test } from "bun:test";
import { AndroidOpenAiMedia, type NativeOpenAiBridge } from "./native-openai-media.ts";

function harness(dcid?: 4, serviceId?: string) {
  let state!: (event: { id: string; state: "open" | "closed" | "failed" }) => void;
  let event!: (value: { id: string; message: string }) => void;
  const removed = mock(async () => {});
  const native = {
    addListener: async (kind: "event" | "state", callback: typeof event | typeof state) => {
      if (kind === "event") event = callback as typeof event;
      else state = callback as typeof state;
      return { remove: removed };
    },
    offer: mock(async () => ({ sdp: "offer" })),
    answer: mock(async () => {}),
    send: mock(async () => {}),
    close: mock(async () => {}),
    setAudio: mock(async () => {}),
    stats: mock(async () => {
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
  return { media, native, hooks, removed, event, state, control, session };
}

test("a replacement peer starts muted under the original service and closes only its own peer", async () => {
  const { media, native, state, hooks } = harness(4, "ongoing-service");
  await media.connect(false, false);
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
    const { media, native, hooks } = harness(dcid);
    const expected = dcid === undefined ? {} : { dcid };
    await media.connect(false);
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
  const { media, native, hooks, event, state, removed } = harness(4);
  await media.connect(true);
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

test("resuming control during provider POST keeps the latest teardown epoch and rejects the stale answer", async () => {
  const { media, native, hooks, control, session } = harness(4);
  const answer = Promise.withResolvers<{ answerSdp: string }>();
  const posted = Promise.withResolvers<void>();
  hooks.signal.mockImplementation(() => {
    posted.resolve();
    return answer.promise;
  });
  const connecting = media.connect(false);
  await posted.promise;
  control.session = { ...session, connectionEpoch: 8 };
  media.resumeControl(control.session);
  answer.resolve({ answerSdp: "stale" });
  await expect(connecting).rejects.toThrow("cancelled");
  expect(native.answer).not.toHaveBeenCalled();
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
  const { media, native, hooks, state, removed } = harness(4);
  await media.connect(false);
  state({ id: "call", state: "open" });
  const pending = media.send({ type: "queued" });
  state({ id: "call", state: "failed" });
  expect(await pending).toBe(false);
  expect(hooks.disconnected).toHaveBeenCalledTimes(1);
  expect(native.send).not.toHaveBeenCalled();
  native.close.mockRejectedValue(new Error("native release failed"));
  await expect(media.close()).rejects.toThrow("native release failed");
  expect(removed).toHaveBeenCalledTimes(2);
});

test("established media carries events and interrupts through control loss and follows the resumed hangup epoch", async () => {
  const { media, native, hooks, event, control, session } = harness(4);
  await media.connect(false);
  event({ id: "call", message: '{"type":"session.started"}' });
  control.session = undefined;
  expect(media.survivesControlDisconnect).toBe(true);
  expect(media.sessionStarted).toBe(true);
  event({ id: "call", message: '{"type":"session.output_transcript.delta"}' });
  expect(hooks.event).toHaveBeenCalledWith({ type: "session.output_transcript.delta" });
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
