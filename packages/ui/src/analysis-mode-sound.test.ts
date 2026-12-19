import { describe, expect, test } from "bun:test";
import { playAnalysisTransitionTone } from "./analysis-mode-sound.ts";

function createFakeAudioContext(state: AudioContextState = "running") {
  const oscillators: Array<{
    type: OscillatorType;
    starts: number[];
    stops: number[];
    freqCalls: Array<{ kind: string; value: number; time: number }>;
  }> = [];
  const gains: Array<{ calls: Array<{ kind: string; value: number; time: number }> }> = [];
  let closed = false;
  let resumed = false;

  const ctx = {
    state,
    currentTime: 10,
    destination: { kind: "destination" },
    resume: async () => {
      resumed = true;
    },
    close: async () => {
      closed = true;
    },
    createOscillator() {
      const rec = {
        type: "sine" as OscillatorType,
        starts: [] as number[],
        stops: [] as number[],
        freqCalls: [] as Array<{ kind: string; value: number; time: number }>,
      };
      oscillators.push(rec);
      return {
        get type() {
          return rec.type;
        },
        set type(v: OscillatorType) {
          rec.type = v;
        },
        frequency: {
          setValueAtTime: (value: number, time: number) =>
            rec.freqCalls.push({ kind: "set", value, time }),
          exponentialRampToValueAtTime: (value: number, time: number) =>
            rec.freqCalls.push({ kind: "exp", value, time }),
        },
        connect: () => undefined,
        start: (t: number) => rec.starts.push(t),
        stop: (t: number) => rec.stops.push(t),
      };
    },
    createGain() {
      const rec = { calls: [] as Array<{ kind: string; value: number; time: number }> };
      gains.push(rec);
      return {
        gain: {
          setValueAtTime: (value: number, time: number) =>
            rec.calls.push({ kind: "set", value, time }),
          linearRampToValueAtTime: (value: number, time: number) =>
            rec.calls.push({ kind: "lin", value, time }),
          exponentialRampToValueAtTime: (value: number, time: number) =>
            rec.calls.push({ kind: "exp", value, time }),
        },
        connect: () => undefined,
      };
    },
  };

  return {
    ctx: ctx as unknown as AudioContext,
    oscillators,
    gains,
    get closed() {
      return closed;
    },
    get resumed() {
      return resumed;
    },
  };
}

describe("playAnalysisTransitionTone", () => {
  test("schedules descending enter cue and rising exit cue on a caller-owned AudioContext without closing it", () => {
    const fake = createFakeAudioContext("running");

    expect(playAnalysisTransitionTone("enter", { audioContext: fake.ctx })).toBe(true);
    expect(fake.oscillators).toHaveLength(2);
    expect(fake.oscillators[0]!.freqCalls[0]!.value).toBeGreaterThan(
      fake.oscillators[0]!.freqCalls[1]!.value,
    );
    expect(fake.closed).toBe(false);

    expect(playAnalysisTransitionTone("exit", { audioContext: fake.ctx })).toBe(true);
    expect(fake.oscillators).toHaveLength(4);
    expect(fake.oscillators[2]!.freqCalls[0]!.value).toBeLessThan(
      fake.oscillators[2]!.freqCalls[1]!.value,
    );
    expect(fake.closed).toBe(false);
  });

  test("resumes suspended context and fails silent when WebAudio is unavailable or throws", () => {
    const suspended = createFakeAudioContext("suspended");
    expect(playAnalysisTransitionTone("enter", { audioContext: suspended.ctx })).toBe(true);
    expect(suspended.resumed).toBe(true);

    expect(playAnalysisTransitionTone("exit", { createContext: () => undefined as never })).toBe(
      false,
    );
    expect(
      playAnalysisTransitionTone("enter", {
        createContext: () => {
          throw new Error("AudioContext blocked");
        },
      }),
    ).toBe(false);
    expect(playAnalysisTransitionTone("enter", { audioContext: suspended.ctx, volume: 0 })).toBe(
      false,
    );
  });
});
