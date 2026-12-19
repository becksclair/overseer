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
    frame(value: number | Float32Array) {
      const input = typeof value === "number" ? new Float32Array(128).fill(value) : value;
      const output = new Float32Array(128);
      const running = processor.process([[input]], [[output]]);
      input.fill(0); // the browser reuses its buffers
      return running ? output : undefined;
    },
    tick(value: number | Float32Array) {
      return this.frame(value)?.[0];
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

test("steady room noise does not delay later turns or cut the quiet lead-in to the first word", async () => {
  const mic = await capture();
  const heard: number[] = [];
  const soft = Math.fround(0.0015);
  const consonants: number[] = [];
  for (let i = 0; i <= 3800; i++) {
    if (i === 375) mic.send("open");
    const noise = Float32Array.from(
      { length: 128 },
      (_, j) => 0.004 * Math.sin((2 * Math.PI * 500 * (128 * i + j)) / 48000),
    );
    const marker = i === 188 || i === 1500 || i === 3750;
    const sample = mic.tick(marker ? 0.5 : i >= 158 && i < 188 ? soft : noise);
    if (sample === 0.5) heard.push(i);
    if (sample === soft) consonants.push(i);
  }
  expect(heard).toEqual([420, 1500, 3750]);
  expect(consonants).toEqual(Array.from({ length: 30 }, (_, i) => 390 + i));
});

for (const [hz, level] of [
  [60, 0.004],
  [100, 0.004],
  [120, 0.004],
  [500, 0.01],
  [60, 0.01],
] as const) {
  test(`catches up after the opening over ${hz} Hz hum at ${level} with harmonics`, async () => {
    const mic = await capture();
    const heard: number[] = [];
    for (let i = 0; i <= 3750; i++) {
      if (i === 375) mic.send("open");
      const room = Float32Array.from({ length: 128 }, (_, j) => {
        const t = (2 * Math.PI * (128 * i + j)) / 48000;
        return level * (Math.sin(hz * t) + 0.17 * Math.sin(2 * hz * t) + 0.2 * Math.cos(50 * t));
      });
      if (mic.tick(i === 188 || i === 1500 || i === 3750 ? 0.5 : room) === 0.5) heard.push(i);
    }
    expect(heard).toHaveLength(3);
    expect(heard.slice(1)).toEqual([1500, 3750]);
  });
}

function randomNoise() {
  let seed = 42;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  };
}

test("stationary low-pass room noise does not keep later turns a second behind", async () => {
  const mic = await capture();
  const noise = randomNoise();
  const heard: number[] = [];
  let n = 0;
  for (let i = 0; i <= 11625; i++) {
    if (i === 375) mic.send("open");
    const room = Float32Array.from({ length: 128 }, () => {
      n = 0.75 * n + 0.004 * noise();
      return n;
    });
    const marker = i === 188 || i === 1500 || i === 3750 || i === 11250;
    if (mic.tick(marker ? 0.5 : room) === 0.5) heard.push(i);
  }
  expect(heard).toEqual([563, 1500, 3750, 11250]);
});

for (const [hz, level, noise, start] of [
  [60, 0.004, 0, "silence"],
  [100, 0.004, 0, "speech"],
  [59.99, 0.004, 0, "room"],
  [500, 0.01, 0.0005, "room"],
  [0, 0, 0.004, "room"],
] as const) {
  test(`returns live over ${hz} Hz + ${noise} broadband noise after ${start} at tap`, async () => {
    const mic = await capture();
    const heard: number[] = [];
    const random = randomNoise();
    for (let i = 0; i <= 3750; i++) {
      if (i === 375) mic.send("open");
      const room = Float32Array.from({ length: 128 }, (_, j) => {
        return level * Math.sin((2 * Math.PI * hz * (128 * i + j)) / 48000) + noise * random();
      });
      const marker = i === 188 || i === 1500 || i === 3750;
      const input = i === 0 && start !== "room" ? (start === "speech" ? 0.25 : 0) : room;
      const sample = mic.tick(marker ? 0.5 : input);
      if (sample === 0.25 || sample === 0.5) heard.push(i);
    }
    expect(heard).toEqual(start === "speech" ? [375, 563, 1500, 3750] : [563, 1500, 3750]);
    expect(mic.posted).toEqual([]);
  });
}

for (const hz of [100, 120, 150]) {
  test(`a quiet standalone ${hz} Hz utterance resembling hum survives sample-for-sample`, async () => {
    const mic = await capture();
    const utterance = Array.from({ length: 100 }, (_frame, i) =>
      Float32Array.from({ length: 128 }, (_, j) => {
        const t = (2 * Math.PI * (128 * i + j)) / 48000;
        return (
          0.004 * (Math.sin(hz * t) + 0.35 * Math.cos(2 * hz * t)) * (1 + 0.015 * Math.sin(3 * t))
        );
      }),
    );
    for (const frame of utterance) expect(mic.tick(frame.slice())).toBe(0);
    for (let i = utterance.length; i < 375; i++) mic.tick(0);
    mic.send("open");
    for (const frame of utterance) expect(mic.frame(0)).toEqual(frame);
  });
}

for (const level of [0.0008, 0.004]) {
  test(`standalone soft speech and sustained vowels at ${level} survive without a loud marker`, async () => {
    const mic = await capture();
    const expected: number[] = [];
    for (let i = 0; i < 375; i++) {
      const frame = Float32Array.from({ length: 128 }, (_, j) => {
        const t = (2 * Math.PI * (128 * i + j)) / 48000;
        return (
          level * (1 + 0.25 * Math.sin(3 * t)) * (Math.sin(135 * t) + 0.35 * Math.cos(270 * t))
        );
      });
      if (i < 125) expected.push(frame[0]!);
      expect(mic.tick(i < 125 ? frame : 0)).toBe(0);
    }
    mic.send("open");
    expect(Array.from({ length: 125 }, () => mic.tick(0))).toEqual(expected);
  });
}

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

for (const [vibrato, length] of [
  [1, 487],
  [0, 750],
] as const) {
  test(`a quiet vowel with ${vibrato} Hz pitch variation spanning authorization plays in full`, async () => {
    const mic = await capture();
    const vowel = Array.from({ length }, (_frame, i) =>
      Float32Array.from({ length: 128 }, (_, j) => {
        const t = (2 * Math.PI * (128 * i + j)) / 48000;
        const phase = 120 * t + (vibrato * Math.sin(3 * t)) / 3;
        return (
          0.002 * (1 + 0.003 * Math.sin(3 * t)) * (Math.sin(phase) + 0.35 * Math.cos(2 * phase))
        );
      }),
    );
    const heard: Float32Array[] = [];
    for (let i = 0; i < vowel.length + 375; i++) {
      if (i === 375) mic.send("open");
      const frame = mic.frame(vowel[i]?.slice() ?? 0)!;
      if (frame.some(Boolean)) heard.push(frame);
    }
    expect(heard).toHaveLength(vowel.length);
    expect(heard).toEqual(vowel);
  });
}

test("continuous quiet voiced audio is never skipped to catch up", async () => {
  const mic = await capture();
  const frames = Array.from({ length: 1200 }, (_frame, i) =>
    Float32Array.from({ length: 128 }, (_, j) => {
      const t = (2 * Math.PI * (i * 128 + j)) / 48000;
      return 0.002 * (Math.sin(120 * t) + 0.35 * Math.cos(240 * t)) * (1 + 0.015 * Math.sin(3 * t));
    }),
  );
  for (let i = 0; i < frames.length; i++) {
    if (i === 375) mic.send("open");
    const result = mic.frame(frames[i]!.slice());
    if (i >= 375) expect(result).toEqual(frames[i - 375]!);
  }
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
