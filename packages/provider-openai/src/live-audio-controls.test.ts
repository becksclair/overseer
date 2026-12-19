import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REFLECTED_AUDIO_WINDOW_MS,
  LiveServerMuteController,
  REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL,
  ReflectedAudioTap,
  resolveLiveAudioControlFlags,
} from "./live-audio-controls.ts";

function encodePcm(bytes: Uint8Array | number[]): string {
  return Buffer.from(bytes).toString("base64");
}

function makeChunk(byteLength: number, fillByte: number): { bytes: Uint8Array; base64: string } {
  const bytes = new Uint8Array(byteLength);
  bytes.fill(fillByte);
  return { bytes, base64: encodePcm(bytes) };
}

function lastEventId(event: Record<string, unknown>): string {
  expect(typeof event.event_id).toBe("string");
  return event.event_id as string;
}

describe("resolveLiveAudioControlFlags", () => {
  test("defaults both features off and enables only on exact '1'", () => {
    expect(resolveLiveAudioControlFlags({})).toEqual({
      serverMuteEnabled: false,
      reflectedAudioEnabled: false,
    });
    expect(resolveLiveAudioControlFlags({ OVERSEER_LIVE_SERVER_MUTE: "0" })).toEqual({
      serverMuteEnabled: false,
      reflectedAudioEnabled: false,
    });
    expect(resolveLiveAudioControlFlags({ OVERSEER_LIVE_REFLECTED_AUDIO: "true" })).toEqual({
      serverMuteEnabled: false,
      reflectedAudioEnabled: false,
    });
    expect(
      resolveLiveAudioControlFlags({
        OVERSEER_LIVE_SERVER_MUTE: "1",
        OVERSEER_LIVE_REFLECTED_AUDIO: "1",
      }),
    ).toEqual({ serverMuteEnabled: true, reflectedAudioEnabled: true });
    expect(
      resolveLiveAudioControlFlags({
        OVERSEER_LIVE_SERVER_MUTE: "yes",
        OVERSEER_LIVE_REFLECTED_AUDIO: "1 ",
      }),
    ).toEqual({ serverMuteEnabled: false, reflectedAudioEnabled: false });
  });
});

describe("LiveServerMuteController", () => {
  test("disabled controller is a no-op", () => {
    const controller = new LiveServerMuteController({ enabled: false });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };
    expect(controller.requestMute(true, send)).toBe(false);
    expect(controller.onSidebandReconnected(send)).toBe(false);
    expect(sent).toHaveLength(0);
    expect(
      controller.handleServerEvent({ type: "session.input_audio.muted", event_id: "x" }),
    ).toEqual({
      handled: false,
      rejected: false,
      needsResync: false,
      snapshot: { enabled: false, desiredMuted: false, confirmedMuted: false, pending: false },
    });
    expect(controller.snapshot()).toEqual({
      enabled: false,
      desiredMuted: false,
      confirmedMuted: false,
      pending: false,
    });
  });

  test("mute/unmute round-trip with unique event ids and reconciliation", () => {
    let now = 1000;
    const controller = new LiveServerMuteController({ enabled: true, now: () => now });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    const mutePending = controller.requestMute(true, send);
    expect(mutePending).not.toBe(false);
    if (mutePending === false) throw new Error("expected pending handle");
    const muteEventId = lastEventId(sent[0]!);
    expect(sent[0]).toEqual({ type: "session.input_audio.mute", event_id: muteEventId });
    expect(mutePending).toEqual({ eventId: muteEventId, targetMuted: true, sentAt: 1000 });
    expect(controller.snapshot()).toEqual({
      enabled: true,
      desiredMuted: true,
      confirmedMuted: false,
      pending: true,
    });

    const muteAck = controller.handleServerEvent({
      type: "session.input_audio.muted",
      event_id: "server-mute-1",
      client_event_id: muteEventId,
    });
    expect(muteAck).toEqual({
      handled: true,
      rejected: false,
      needsResync: false,
      snapshot: { enabled: true, desiredMuted: true, confirmedMuted: true, pending: false },
    });
    expect(controller.pending).toBeUndefined();
    expect(controller.confirmedMuted).toBe(true);

    now = 2000;
    const unmutePending = controller.requestMute(false, send);
    expect(unmutePending).not.toBe(false);
    const unmuteEventId = lastEventId(sent[1]!);
    expect(unmuteEventId).not.toBe(muteEventId);
    expect(sent[1]).toEqual({ type: "session.input_audio.unmute", event_id: unmuteEventId });
    expect(unmutePending).toEqual({ eventId: unmuteEventId, targetMuted: false, sentAt: 2000 });

    const unmuteAck = controller.handleServerEvent({
      type: "session.input_audio.unmuted",
      event_id: "server-mute-2",
      client_event_id: unmuteEventId,
    });
    expect(unmuteAck.handled).toBe(true);
    expect(unmuteAck.needsResync).toBe(false);
    expect(unmuteAck.snapshot).toEqual({
      enabled: true,
      desiredMuted: false,
      confirmedMuted: false,
      pending: false,
    });
  });

  test("deduplicates redundant desired state unless forced", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    expect(controller.requestMute(false, send)).toBe(false);
    expect(sent).toHaveLength(0);

    const first = controller.requestMute(true, send);
    expect(first).not.toBe(false);
    const firstId = controller.pending!.eventId;
    expect(controller.requestMute(true, send)).toBe(false);
    expect(sent).toHaveLength(1);
    controller.handleServerEvent({ type: "session.input_audio.muted", client_event_id: firstId });
    expect(controller.requestMute(true, send)).toBe(false);
    expect(sent).toHaveLength(1);

    const forced = controller.requestMute(true, send, { force: true });
    expect(forced).not.toBe(false);
    expect(sent).toHaveLength(2);
    expect(controller.pending!.eventId).not.toBe(firstId);
  });

  test("mid-flight toggle updates desired state and reports needsResync after ack", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    expect(controller.requestMute(true, send)).not.toBe(false);
    const muteId = controller.pending!.eventId;
    // User toggles back to unmuted while the mute command is in flight.
    expect(controller.requestMute(false, send)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(controller.snapshot()).toEqual({
      enabled: true,
      desiredMuted: false,
      confirmedMuted: false,
      pending: true,
    });

    const ack = controller.handleServerEvent({
      type: "session.input_audio.muted",
      client_event_id: muteId,
    });
    expect(ack).toEqual({
      handled: true,
      rejected: false,
      needsResync: true,
      snapshot: { enabled: true, desiredMuted: false, confirmedMuted: true, pending: false },
    });

    // Caller re-issues the latest desired state cleanly.
    expect(controller.requestMute(false, send)).not.toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.type).toBe("session.input_audio.unmute");
    const unmuteAck = controller.handleServerEvent({
      type: "session.input_audio.unmuted",
      client_event_id: controller.pending!.eventId,
    });
    expect(unmuteAck.needsResync).toBe(false);
    expect(unmuteAck.snapshot.confirmedMuted).toBe(false);
    expect(unmuteAck.snapshot.desiredMuted).toBe(false);
  });

  test("force while pending replaces the tracked event and ignores stale acks", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    controller.requestMute(true, send);
    const firstId = controller.pending!.eventId;
    controller.requestMute(true, send, { force: true });
    const secondId = controller.pending!.eventId;
    expect(secondId).not.toBe(firstId);

    const stale = controller.handleServerEvent({
      type: "session.input_audio.muted",
      client_event_id: firstId,
    });
    expect(stale.handled).toBe(false);
    expect(controller.pending!.eventId).toBe(secondId);

    const fresh = controller.handleServerEvent({
      type: "session.input_audio.muted",
      client_event_id: secondId,
    });
    expect(fresh.handled).toBe(true);
  });

  test("reconciles ack fallback event_id and ignores unrelated events", () => {
    const controller = new LiveServerMuteController({ enabled: true });

    expect(
      controller.handleServerEvent({ type: "session.input_audio.muted", event_id: "nope" }).handled,
    ).toBe(false);
    controller.requestMute(true, () => true);
    const id = controller.pending!.eventId;
    expect(controller.handleServerEvent({ type: "session.created" }).handled).toBe(false);
    expect(
      controller.handleServerEvent({
        type: "session.input_audio.muted",
        event_id: "different",
      }).handled,
    ).toBe(false);
    const ack = controller.handleServerEvent({
      type: "session.input_audio.muted",
      event_id: id,
    });
    expect(ack.handled).toBe(true);
    expect(ack.snapshot.confirmedMuted).toBe(true);
  });

  test("error rejection clears pending and reverts desired state", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    controller.requestMute(true, send);
    const id = controller.pending!.eventId;
    const wrong = controller.handleServerEvent({
      type: "error",
      error: { code: "bad_request", message: "no", client_event_id: "other" },
    });
    expect(wrong.handled).toBe(false);
    expect(controller.pending?.eventId).toBe(id);

    const rejected = controller.handleServerEvent({
      type: "error",
      error: { code: "bad_request", message: "unsupported", client_event_id: id },
    });
    expect(rejected).toEqual({
      handled: true,
      rejected: true,
      needsResync: false,
      snapshot: { enabled: true, desiredMuted: false, confirmedMuted: false, pending: false },
    });

    expect(controller.requestMute(true, send)).not.toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.event_id).not.toBe(id);
  });

  test("unmatched or stale errors are ignored", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    expect(controller.handleServerEvent({ type: "error", error: {} }).handled).toBe(false);
    expect(controller.snapshot()).toEqual({
      enabled: true,
      desiredMuted: false,
      confirmedMuted: false,
      pending: false,
    });
  });

  test("send failure returns false and reconnect resync recovers intent", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const events: Record<string, unknown>[] = [];
    expect(
      controller.requestMute(true, (event) => {
        events.push(event);
        return false;
      }),
    ).toBe(false);
    expect(events).toHaveLength(1);
    expect(controller.snapshot()).toEqual({
      enabled: true,
      desiredMuted: true,
      confirmedMuted: false,
      pending: false,
    });

    const resync = controller.onSidebandReconnected((event) => {
      events.push(event);
      return true;
    });
    expect(resync).not.toBe(false);
    expect(events).toHaveLength(2);
    expect(events[1]!.type).toBe("session.input_audio.mute");
    expect(controller.pending).not.toBeUndefined();
  });

  test("sideband reconnect re-syncs muted desired state and mismatches", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };

    expect(controller.onSidebandReconnected(send)).toBe(false);
    expect(sent).toHaveLength(0);

    controller.requestMute(true, send);
    const firstId = controller.pending!.eventId;
    controller.handleServerEvent({ type: "session.input_audio.muted", client_event_id: firstId });

    // Even when confirmed muted, sideband reconnect re-asserts desired mute.
    const resync = controller.onSidebandReconnected(send);
    expect(resync).not.toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.type).toBe("session.input_audio.mute");
    expect(controller.pending!.eventId).not.toBe(firstId);

    controller.handleServerEvent({
      type: "session.input_audio.muted",
      client_event_id: controller.pending!.eventId,
    });

    // Desired unmuted while confirmed muted also resyncs on reconnect.
    const mismatchController = new LiveServerMuteController({ enabled: true });
    mismatchController.requestMute(true, send);
    mismatchController.handleServerEvent({
      type: "session.input_audio.muted",
      client_event_id: mismatchController.pending!.eventId,
    });
    const failedUnmute = mismatchController.requestMute(false, () => false);
    expect(failedUnmute).toBe(false);
    expect(mismatchController.snapshot()).toEqual({
      enabled: true,
      desiredMuted: false,
      confirmedMuted: true,
      pending: false,
    });
    const mismatchSent: Record<string, unknown>[] = [];
    const mismatchResync = mismatchController.onSidebandReconnected((event) => {
      mismatchSent.push(event);
      return true;
    });
    expect(mismatchResync).not.toBe(false);
    expect(mismatchSent).toHaveLength(1);
    expect(mismatchSent[0]!.type).toBe("session.input_audio.unmute");
  });

  test("snapshot is content-free", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    controller.requestMute(true, () => true);
    expect(Object.keys(controller.snapshot()).toSorted()).toEqual([
      "confirmedMuted",
      "desiredMuted",
      "enabled",
      "pending",
    ]);
    const json = JSON.stringify(controller.snapshot());
    expect(json).not.toContain("live_audio_");
  });
});

describe("ReflectedAudioTap disabled behavior", () => {
  test("observe is an immediate no-op without touching the event or decoding", () => {
    const tap = new ReflectedAudioTap({ enabled: false });
    const hostile = {};
    Object.defineProperty(hostile, "type", {
      get() {
        throw new Error("event must not be inspected when disabled");
      },
    });
    Object.defineProperty(hostile, "audio", {
      get() {
        throw new Error("audio must not be decoded when disabled");
      },
    });
    expect(() => tap.observe(hostile, true)).not.toThrow();
    expect(tap.observe(hostile, true)).toBe(false);
    expect(tap.stats()).toEqual({
      enabled: false,
      inputChunks: 0,
      outputChunks: 0,
      inputBytes: 0,
      outputBytes: 0,
      droppedChunks: 0,
    });
    expect(tap.snapshotInputPcm().pcm.byteLength).toBe(0);
    expect(tap.snapshotOutputPcm().pcm.byteLength).toBe(0);
  });
});

describe("ReflectedAudioTap", () => {
  test("ingests input append with muted tagging and filtering", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const chunkA = makeChunk(9600, 0x11);
    const chunkB = makeChunk(9600, 0x22);
    const chunkC = makeChunk(9600, 0x33);

    expect(tap.observe({ type: "session.input_audio.append", audio: chunkA.base64 }, false)).toBe(
      true,
    );
    expect(tap.observe({ type: "session.input_audio.append", audio: chunkB.base64 }, true)).toBe(
      true,
    );
    expect(tap.observe({ type: "session.input_audio.append", audio: chunkC.base64 }, false)).toBe(
      true,
    );

    const all = tap.snapshotInputPcm();
    expect(all.sampleRateHz).toBe(24000);
    expect(all.channels).toBe(1);
    expect(all.durationMs).toBe(600);
    expect(all.truncated).toBe(false);
    expect(all.pcm.byteLength).toBe(28800);
    expect(Array.from(all.pcm.slice(0, 4))).toEqual([0x11, 0x11, 0x11, 0x11]);
    expect(Array.from(all.pcm.slice(9600, 9604))).toEqual([0x22, 0x22, 0x22, 0x22]);
    expect(Array.from(all.pcm.slice(19200, 19204))).toEqual([0x33, 0x33, 0x33, 0x33]);

    const unmuted = tap.snapshotInputPcm({ excludeMuted: true });
    expect(unmuted.pcm.byteLength).toBe(19200);
    expect(unmuted.durationMs).toBe(400);
    expect(unmuted.truncated).toBe(true);
    expect(Array.from(unmuted.pcm.slice(0, 2))).toEqual([0x11, 0x11]);
    expect(Array.from(unmuted.pcm.slice(9600, 9602))).toEqual([0x33, 0x33]);
    expect(tap.stats()).toEqual({
      enabled: true,
      inputChunks: 3,
      outputChunks: 0,
      inputBytes: 28800,
      outputBytes: 0,
      droppedChunks: 0,
    });
  });

  test("ingests output delta and preserves start/end metadata", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const chunkA = makeChunk(9600, 0x44);
    const chunkB = makeChunk(9600, 0x55);
    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: chunkA.base64,
        start_ms: 1000,
        end_ms: 1200,
      }),
    ).toBe(true);
    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: chunkB.base64,
        start_ms: 1200,
        end_ms: 1400,
      }),
    ).toBe(true);

    const snapshot = tap.snapshotOutputPcm();
    expect(snapshot.sampleRateHz).toBe(24000);
    expect(snapshot.channels).toBe(1);
    expect(snapshot.durationMs).toBe(400);
    expect(snapshot.startMs).toBe(1000);
    expect(snapshot.endMs).toBe(1400);
    expect(snapshot.truncated).toBe(false);
    expect(Array.from(snapshot.pcm.slice(0, 2))).toEqual([0x44, 0x44]);
    expect(Array.from(snapshot.pcm.slice(9600, 9602))).toEqual([0x55, 0x55]);

    const clipped = tap.snapshotOutputPcm({ maxMs: 300 });
    expect(clipped.pcm.byteLength).toBe(14400);
    expect(clipped.durationMs).toBe(300);
    expect(clipped.startMs).toBe(1100);
    expect(clipped.endMs).toBe(1400);
    expect(clipped.truncated).toBe(true);
    expect(tap.stats().outputChunks).toBe(2);
    expect(tap.stats().outputBytes).toBe(19200);
  });

  test("snapshot maxMs keeps the tail and reports truncation", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const chunks = [makeChunk(9600, 0x01), makeChunk(9600, 0x02), makeChunk(9600, 0x03)];
    for (const chunk of chunks) {
      tap.observe({ type: "session.input_audio.append", audio: chunk.base64 }, false);
    }
    const snapshot = tap.snapshotInputPcm({ maxMs: 250 });
    expect(snapshot.pcm.byteLength).toBe(12000);
    expect(snapshot.durationMs).toBe(250);
    expect(snapshot.truncated).toBe(true);
    expect(Array.from(snapshot.pcm.slice(0, 2))).toEqual([0x02, 0x02]);
    expect(Array.from(snapshot.pcm.slice(2400, 2402))).toEqual([0x03, 0x03]);
    expect(Array.from(snapshot.pcm.slice(-2))).toEqual([0x03, 0x03]);

    const exact = tap.snapshotInputPcm({ maxMs: 600 });
    expect(exact.truncated).toBe(false);
    const rounded = tap.snapshotInputPcm({ maxMs: 200.01 });
    expect(rounded.pcm.byteLength % 2).toBe(0);
  });

  test("rejects invalid, odd-length, and non-PCM16 base64 payloads", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const valid = makeChunk(9600, 0x7a);
    expect(tap.observe({ type: "session.input_audio.append", audio: "not base64!!!" })).toBe(false);
    expect(tap.observe({ type: "session.input_audio.append", audio: "AAA" })).toBe(false);
    expect(tap.observe({ type: "session.input_audio.append", audio: "AA=A" })).toBe(false);
    expect(tap.observe({ type: "session.input_audio.append", audio: "" })).toBe(false);
    expect(tap.observe({ type: "session.input_audio.append", audio: 123 })).toBe(false);
    expect(tap.observe({ type: "session.input_audio.append" })).toBe(false);
    // 3 decoded bytes: odd byte length for PCM16LE.
    expect(tap.observe({ type: "session.input_audio.append", audio: encodePcm([1, 2, 3]) })).toBe(
      false,
    );
    expect(tap.observe({ type: "session.output_audio.delta", delta: encodePcm([1, 2, 3]) })).toBe(
      false,
    );
    expect(tap.observe({ type: "session.output_audio.delta", delta: "%%%%" })).toBe(false);
    expect(tap.observe({ type: "session.output_audio.delta" })).toBe(false);

    expect(tap.stats()).toEqual({
      enabled: true,
      inputChunks: 0,
      outputChunks: 0,
      inputBytes: 0,
      outputBytes: 0,
      droppedChunks: 10,
    });

    expect(tap.observe({ type: "session.input_audio.append", audio: valid.base64 })).toBe(true);
    expect(tap.stats().inputChunks).toBe(1);
    expect(tap.stats().droppedChunks).toBe(10);
    expect(tap.observe({ type: "session.other" })).toBe(false);
    expect(tap.stats().droppedChunks).toBe(10);
  });

  test("ring buffer enforces the default 15s window and evicts oldest chunks", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const windowBytes = DEFAULT_REFLECTED_AUDIO_WINDOW_MS * 48;
    expect(windowBytes).toBe(720_000);

    for (let index = 1; index <= 80; index += 1) {
      const chunk = makeChunk(9600, index);
      expect(tap.observe({ type: "session.input_audio.append", audio: chunk.base64 })).toBe(true);
    }
    const stats = tap.stats();
    expect(stats.inputChunks).toBe(75);
    expect(stats.inputBytes).toBe(720_000);
    expect(stats.droppedChunks).toBe(5);

    const snapshot = tap.snapshotInputPcm();
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.durationMs).toBe(15_000);
    // Chunks 1-5 evicted; retained audio starts at chunk 6.
    expect(snapshot.pcm[0]).toBe(6);
    expect(snapshot.pcm[snapshot.pcm.byteLength - 1]).toBe(80);

    const clipped = tap.snapshotInputPcm({ maxMs: 1000 });
    expect(clipped.pcm.byteLength).toBe(48_000);
    expect(clipped.pcm[0]).toBe(76);
    expect(clipped.pcm[clipped.pcm.byteLength - 1]).toBe(80);
  });

  test("output ring evicts oldest chunks and snapshots the tail", () => {
    const tap = new ReflectedAudioTap({ enabled: true, maxWindowMs: 400 });
    for (let index = 1; index <= 4; index += 1) {
      const chunk = makeChunk(9600, index);
      expect(
        tap.observe({
          type: "session.output_audio.delta",
          delta: chunk.base64,
          start_ms: index * 200,
          end_ms: index * 200 + 200,
        }),
      ).toBe(true);
    }
    expect(tap.stats()).toEqual({
      enabled: true,
      inputChunks: 0,
      outputChunks: 2,
      inputBytes: 0,
      outputBytes: 19200,
      droppedChunks: 2,
    });
    const snapshot = tap.snapshotOutputPcm();
    expect(snapshot.pcm.byteLength).toBe(19200);
    expect(snapshot.startMs).toBe(600);
    expect(snapshot.endMs).toBe(1000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.pcm[0]).toBe(3);
  });

  test("rejects oversize chunks and respects the hard byte cap", () => {
    const tap = new ReflectedAudioTap({ enabled: true, maxWindowMs: 60_000 });
    // Window would be 2.88 MB, but the hard cap is 1.5 MB.
    expect(REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL).toBe(1_500_000);
    const oversize = makeChunk(1_500_002, 0x09);
    expect(tap.observe({ type: "session.input_audio.append", audio: oversize.base64 })).toBe(false);
    expect(tap.stats().inputBytes).toBe(0);
    expect(tap.stats().droppedChunks).toBe(1);

    const maxChunk = makeChunk(1_500_000, 0x0a);
    expect(tap.observe({ type: "session.input_audio.append", audio: maxChunk.base64 })).toBe(true);
    expect(tap.stats().inputBytes).toBe(1_500_000);
    expect(tap.stats().inputChunks).toBe(1);

    const oversizedOutput = makeChunk(1_500_002, 0x0b);
    expect(tap.observe({ type: "session.output_audio.delta", delta: oversizedOutput.base64 })).toBe(
      false,
    );
    expect(tap.stats().outputBytes).toBe(0);
    expect(tap.stats().droppedChunks).toBe(2);

    const tinyWindow = new ReflectedAudioTap({ enabled: true, maxWindowMs: 100 });
    expect(
      tinyWindow.observe({ type: "session.input_audio.append", audio: makeChunk(4802, 1).base64 }),
    ).toBe(false);
    expect(tinyWindow.stats().droppedChunks).toBe(1);
  });

  test("supports custom maxBytesPerChannel lower than window", () => {
    const tap = new ReflectedAudioTap({ enabled: true, maxBytesPerChannel: 10_000 });
    expect(
      tap.observe({ type: "session.input_audio.append", audio: makeChunk(9600, 1).base64 }),
    ).toBe(true);
    expect(
      tap.observe({ type: "session.input_audio.append", audio: makeChunk(9600, 2).base64 }),
    ).toBe(true);
    expect(tap.stats().inputChunks).toBe(1);
    expect(tap.stats().inputBytes).toBe(9600);
    expect(tap.stats().droppedChunks).toBe(1);
  });

  test("clear zeroes and resets buffers and stats", () => {
    const tap = new ReflectedAudioTap({ enabled: true, maxWindowMs: 400 });
    for (let index = 1; index <= 3; index += 1) {
      tap.observe(
        { type: "session.input_audio.append", audio: makeChunk(9600, index).base64 },
        false,
      );
      tap.observe({ type: "session.output_audio.delta", delta: makeChunk(9600, index).base64 });
    }
    tap.clear();
    expect(tap.stats()).toEqual({
      enabled: true,
      inputChunks: 0,
      outputChunks: 0,
      inputBytes: 0,
      outputBytes: 0,
      droppedChunks: 0,
    });
    expect(tap.snapshotInputPcm()).toEqual({
      pcm: new Uint8Array(0),
      sampleRateHz: 24000,
      channels: 1,
      durationMs: 0,
      truncated: false,
    });
    expect(tap.snapshotOutputPcm()).toEqual({
      pcm: new Uint8Array(0),
      sampleRateHz: 24000,
      channels: 1,
      durationMs: 0,
      truncated: false,
    });
    // Fresh ingestion after clear starts from a clean slate.
    tap.observe({ type: "session.input_audio.append", audio: makeChunk(9600, 9).base64 }, true);
    const fresh = tap.snapshotInputPcm();
    expect(fresh.truncated).toBe(false);
    expect(fresh.pcm[0]).toBe(9);
    expect(tap.stats().inputChunks).toBe(1);
  });

  test("stats and toJSON never expose audio content", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    tap.observe({ type: "session.input_audio.append", audio: encodePcm([1, 2, 3, 4]) }, false);
    tap.observe({ type: "session.output_audio.delta", delta: encodePcm([5, 6, 7, 8]) });
    const stats = tap.stats();
    expect(Object.keys(stats).toSorted()).toEqual([
      "droppedChunks",
      "enabled",
      "inputBytes",
      "inputChunks",
      "outputBytes",
      "outputChunks",
    ]);
    expect(JSON.stringify(stats)).not.toContain("AQID");
    const serialized = JSON.stringify(tap);
    expect(serialized).toBe(JSON.stringify(stats));
    expect(serialized).not.toContain("AQID");
    expect(serialized).not.toContain("BAUGBwg");
    expect(
      Object.values(stats).every(
        (value) => typeof value === "boolean" || typeof value === "number",
      ),
    ).toBe(true);
  });

  test("handles error.event_id rejection, maxMs <= 0 empty output range, and non-finite bounds", () => {
    const controller = new LiveServerMuteController({ enabled: true });
    const sent: Record<string, unknown>[] = [];
    const send = (event: Record<string, unknown>) => {
      sent.push(event);
      return true;
    };
    const pending = controller.requestMute(true, send);
    expect(pending).not.toBe(false);
    const eventId = lastEventId(sent[0]!);
    const rejected = controller.handleServerEvent({
      type: "error",
      event_id: "srv-err-99",
      error: { event_id: eventId, message: "mute rejected" },
    });
    expect(rejected).toEqual({
      handled: true,
      rejected: true,
      needsResync: false,
      snapshot: { enabled: true, desiredMuted: false, confirmedMuted: false, pending: false },
    });
    // Subsequent request is not wedged.
    expect(controller.requestMute(true, send)).not.toBe(false);

    // Non-finite constructor bounds fall back cleanly to bounded defaults instead of disabling eviction.
    const tap = new ReflectedAudioTap({
      enabled: true,
      maxWindowMs: Number.NaN,
      maxBytesPerChannel: Number.NaN,
    });
    const oversize = makeChunk(REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL + 2, 1);
    expect(tap.observe({ type: "session.input_audio.append", audio: oversize.base64 })).toBe(false);

    const out = makeChunk(960, 4);
    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: out.base64,
        start_ms: 100,
        end_ms: 120,
      }),
    ).toBe(true);
    const zeroClip = tap.snapshotOutputPcm({ maxMs: 0 });
    expect(zeroClip.pcm.byteLength).toBe(0);
    expect(zeroClip.durationMs).toBe(0);
    expect(zeroClip.startMs).toBeUndefined();
    expect(zeroClip.endMs).toBeUndefined();
    expect(zeroClip.truncated).toBe(true);

    // Non-finite maxMs does not bypass snapshot bounds or throw.
    const nanClip = tap.snapshotOutputPcm({ maxMs: Number.NaN });
    expect(nanClip.pcm.byteLength).toBe(960);
    expect(nanClip.startMs).toBe(100);
    expect(nanClip.endMs).toBe(120);
  });

  test("deduplicates replayed reflected audio by event_id and monotonic output end_ms", () => {
    const tap = new ReflectedAudioTap({ enabled: true });
    const inChunk = makeChunk(960, 3);
    const outChunk = makeChunk(960, 6);

    expect(
      tap.observe({
        type: "session.input_audio.append",
        event_id: "in-1",
        audio: inChunk.base64,
      }),
    ).toBe(true);
    expect(
      tap.observe({
        type: "session.input_audio.append",
        event_id: "in-1",
        audio: inChunk.base64,
      }),
    ).toBe(false);

    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: outChunk.base64,
        start_ms: 0,
        end_ms: 200,
      }),
    ).toBe(true);
    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: outChunk.base64,
        start_ms: 0,
        end_ms: 200,
      }),
    ).toBe(false);
    expect(
      tap.observe({
        type: "session.output_audio.delta",
        delta: outChunk.base64,
        start_ms: 200,
        end_ms: 400,
      }),
    ).toBe(true);

    expect(tap.stats()).toEqual({
      enabled: true,
      inputChunks: 1,
      outputChunks: 2,
      inputBytes: 960,
      outputBytes: 1920,
      droppedChunks: 0,
    });
  });
});
