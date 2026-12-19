import { expect, test } from "bun:test";
import { join } from "node:path";

async function capture() {
  const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "opening-audio-worklet.ts")],
    target: "browser",
  });
  const posted: unknown[] = [];
  class Port extends EventTarget {
    start() {}
    postMessage(message: unknown) {
      posted.push(message);
    }
  }
  const port = new Port();
  class Processor {
    port = port;
  }
  type Worklet = { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };
  let processor!: Worklet;
  new Function(
    "sampleRate",
    "AudioWorkletProcessor",
    "registerProcessor",
    await bundle.outputs[0]!.text(),
  )(48_000, Processor, (name: string, ctor: new () => Worklet) => {
    expect(name).toBe("overseer-opening-audio");
    processor = new ctor();
  });
  return {
    posted,
    send: (data: string) => port.dispatchEvent(new MessageEvent("message", { data })),
    tick(value: number) {
      const input = new Float32Array(128).fill(value);
      const output = new Float32Array(128);
      const running = processor.process([[input]], [[output]]);
      input.fill(0); // the browser reuses its buffers
      return running ? output[0] : undefined;
    },
  };
}

test("speech at 0.5s stays local through delayed authorization, then plays once and catches up in silence", async () => {
  const mic = await capture();
  const opening = Array.from({ length: 150 }, (_, i) => (i + 1) / 256);
  for (let i = 0; i < 375; i++) expect(mic.tick(opening[i - 188] ?? 0)).toBe(0);
  mic.send("open");
  const emitted = Array.from({ length: 400 }, () => mic.tick(0)).filter(Boolean);
  expect(emitted).toEqual(opening);
  expect(mic.tick(0.75)).toBe(0.75);
  expect(mic.posted).toEqual([]);
});

test("a quiet start needs no replay; cancellation discards buffered speech even on late success", async () => {
  const quiet = await capture();
  for (let i = 0; i < 500; i++) quiet.tick(0);
  quiet.send("open");
  expect(quiet.tick(0)).toBe(0);
  expect(quiet.tick(0.5)).toBe(0.5);
  const cancelled = await capture();
  expect(cancelled.tick(0.75)).toBe(0);
  cancelled.send("close");
  cancelled.send("open");
  expect(cancelled.tick(0.25)).toBeUndefined();
  expect(cancelled.posted).toEqual([]);
});

test("continuous speech survives compaction and a stalled transport fails explicitly", async () => {
  const mic = await capture();
  for (let i = 0; i < 200; i++) mic.tick(0.5);
  mic.send("open");
  for (let i = 0; i < 2500; i++) expect(mic.tick(0.25)).toBe(i < 200 ? 0.5 : 0.25);
  const stalled = await capture();
  for (let i = 0; i < 60 * 375; i++) stalled.tick(0.25);
  expect(stalled.tick(0.25)).toBeUndefined();
  expect(stalled.posted).toEqual(["overflow"]);
});
