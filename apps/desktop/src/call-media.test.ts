import { describe, expect, test } from "bun:test";
import { hasInboundAudioStarted, waitForMicrophoneAccess } from "./call-media.ts";

describe("call media", () => {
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

  test("hasInboundAudioStarted requires real inbound audio RTP or audible playback", async () => {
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
