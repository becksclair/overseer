import { describe, expect, test } from "bun:test";
import type { FrameCandidate } from "@overseer/camera-vision";
import { captureCamera, toLuma, type CaptureSurface } from "./camera-capture.ts";

const idle = () => {};

function rig() {
  let clock = 1_000;
  let tick = idle;
  let period = 0;
  let cancelled = false;
  let released = 0;
  let ready = true;
  const encodes: Array<{ done(): void; fail(): void }> = [];
  const tracks = [0, 1].map(() => ({
    readyState: "live" as MediaStreamTrackState,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  }));
  const stream = {
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
  } as unknown as MediaStream;
  const surface: CaptureSurface = {
    grab: () =>
      ready
        ? {
            width: 640,
            height: 360,
            luma: { width: 160, height: 90, data: new Uint8Array(160 * 90) },
            encode: () =>
              new Promise((resolve, reject) =>
                encodes.push({
                  done: () => resolve(new Uint8Array([0xff, 0xd8])),
                  fail: () => reject(new Error("no blob")),
                }),
              ),
          }
        : undefined,
    release: () => void (released += 1),
  };
  const frames: FrameCandidate[] = [];
  const errors: unknown[] = [];
  const capture = captureCamera(stream, {
    onFrame: (candidate) => frames.push(candidate),
    onError: (error) => errors.push(error),
    surface: () => surface,
    now: () => clock,
    every: (periodMs, run) => {
      period = periodMs;
      tick = run;
      return () => void (cancelled = true);
    },
  });
  return {
    capture,
    frames,
    errors,
    encodes,
    tracks,
    period: () => period,
    cancelled: () => cancelled,
    released: () => released,
    setReady: (value: boolean) => void (ready = value),
    /** Moves the clock, runs the timer once and lets any finished encode land. */
    async advance(ms = 250) {
      clock += ms;
      tick();
      await Bun.sleep(0);
    },
    async finish(index: number, how: "done" | "fail" = "done") {
      encodes[index]![how]();
      await Bun.sleep(0);
    },
  };
}

describe("captureCamera", () => {
  test("starts scene time at the first picture, not when capture was asked for", async () => {
    const r = rig();
    expect(r.period()).toBe(250);
    r.setReady(false);
    await r.advance();
    await r.advance();
    expect(r.capture.startedAtMs).toBeUndefined();
    r.setReady(true);
    await r.advance();
    await r.finish(0);
    await r.advance();
    await r.finish(1);
    expect(r.capture.startedAtMs).toBe(1_750);
    expect(r.frames.map(({ frame }) => [frame.id, frame.atMs])).toEqual([
      ["cam-1", 0],
      ["cam-2", 250],
    ]);
    expect(r.frames[0]!.frame).toMatchObject({ mime: "image/jpeg", width: 640, height: 360 });
    expect(r.frames[0]!.luma.width).toBe(160);
  });

  test("encodes one picture at a time and counts the ones it skips", async () => {
    const r = rig();
    for (let i = 0; i < 4; i += 1) await r.advance();
    expect(r.encodes).toHaveLength(1);
    expect(r.capture.stats()).toEqual({ delivered: 0, skipped: 3, failed: 0 });
    await r.finish(0);
    await r.advance();
    expect(r.encodes).toHaveLength(2);
    await r.finish(1);
    // Nothing was queued: the second frame carries the time it was taken.
    expect(r.frames.map(({ frame }) => frame.atMs)).toEqual([0, 1_000]);
    expect(r.capture.stats()).toEqual({ delivered: 2, skipped: 3, failed: 0 });
  });

  test("carries on after a failed encode", async () => {
    const r = rig();
    await r.advance();
    await r.finish(0, "fail");
    await r.advance();
    await r.finish(1);
    expect(r.errors).toHaveLength(1);
    expect(r.frames).toHaveLength(1);
    expect(r.capture.stats().failed).toBe(1);
  });

  test("stops every track and delivers nothing afterwards, even mid-encode", async () => {
    const r = rig();
    await r.advance();
    r.capture.stop();
    r.capture.stop();
    await r.finish(0);
    await r.advance();
    expect(r.frames).toEqual([]);
    expect(r.encodes).toHaveLength(1);
    expect(r.tracks.map((track) => track.stopped)).toEqual([true, true]);
    expect(r.cancelled()).toBe(true);
    expect(r.released()).toBe(1);
  });

  test("stops by itself when the camera goes away", async () => {
    const r = rig();
    for (const track of r.tracks) track.readyState = "ended";
    await r.advance();
    expect(r.encodes).toEqual([]);
    expect(r.cancelled()).toBe(true);
    expect(r.released()).toBe(1);
  });
});

test("toLuma weighs the channels and ignores alpha", () => {
  const rgba = new Uint8ClampedArray([255, 0, 0, 0, 0, 255, 0, 9, 0, 0, 255, 9, 255, 255, 255, 9]);
  expect([...toLuma(rgba, 4, 1).data]).toEqual([76, 150, 29, 255]);
});
