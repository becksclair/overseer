import { describe, expect, test } from "bun:test";
import {
  attachWebAudioAcousticDsp,
  createAcousticDsp,
  type WebAudioAcousticOptions,
} from "./camera-affect-acoustic.ts";
import type { AcousticSample } from "../../../packages/camera-affect/src/index.ts";

const SAMPLE_RATE = 16_000;
const FRAME_MS = 1_000 / 15;

function sineFrame(frequencyHz: number, amplitude: number, length = 1024, phase = 0): Float32Array {
  const samples = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] =
      amplitude * Math.sin((2 * Math.PI * frequencyHz * index) / SAMPLE_RATE + phase);
  }
  return samples;
}

function noiseFrame(amplitude: number, seed: number, length = 1024): Float32Array {
  let state = seed >>> 0;
  const samples = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    const normalized = state / 0xffff_ffff;
    samples[index] = (normalized * 2 - 1) * amplitude;
  }
  return samples;
}

function silenceFrame(length = 1024): Float32Array {
  return new Float32Array(length);
}

describe("createAcousticDsp", () => {
  test("validates sample rate", () => {
    expect(() => createAcousticDsp({ sampleRate: 0 })).toThrow();
    expect(() => createAcousticDsp({ sampleRate: Number.NaN })).toThrow();
  });

  test("silence is non-speech with growing pause duration", () => {
    const dsp = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    const first = dsp.processPcmFrame(silenceFrame(), 0);
    expect(first.speechActive).toBe(false);
    expect(first.rms).toBe(0);
    expect(first.pauseDurationMs).toBe(0);
    expect(first.pitchHz).toBeUndefined();
    expect(first.pitchFlatness).toBe(0);
    expect(first.sniffleSobScore).toBe(0);
    const later = dsp.processPcmFrame(silenceFrame(), 500);
    expect(later.speechActive).toBe(false);
    expect(later.pauseDurationMs).toBe(500);
  });

  test("detects speech, estimates F0, and applies hangover before pausing", () => {
    const dsp = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    const speech = sineFrame(200, 0.2);
    const frames: AcousticSample[] = [];
    for (let index = 0; index < 4; index += 1) {
      frames.push(dsp.processPcmFrame(speech, index * 66));
    }
    const lastSpeech = frames[frames.length - 1]!;
    expect(lastSpeech.speechActive).toBe(true);
    expect(lastSpeech.pauseDurationMs).toBe(0);
    expect(lastSpeech.rms).toBeCloseTo(0.2 / Math.SQRT2, 1);
    expect(lastSpeech.pitchHz).toBeGreaterThan(190);
    expect(lastSpeech.pitchHz).toBeLessThan(210);
    expect(lastSpeech.pitchFlatness).toBeGreaterThan(0.95);
    expect(lastSpeech.sniffleSobScore).toBeLessThan(0.1);

    // Last speech tick was 3 * 66 = 198; hangover is 220 ms -> active until 418.
    const hangover = dsp.processPcmFrame(silenceFrame(), 350);
    expect(hangover.speechActive).toBe(true);
    expect(hangover.pauseDurationMs).toBe(0);

    const paused = dsp.processPcmFrame(silenceFrame(), 500);
    expect(paused.speechActive).toBe(false);
    expect(paused.pauseDurationMs).toBe(150);
    expect(paused.pitchHz).toBeUndefined();
  });

  test("estimates pitch across the 75-420 Hz voiced band", () => {
    for (const frequency of [100, 180, 300, 380]) {
      const dsp = createAcousticDsp({ sampleRate: SAMPLE_RATE });
      const frame = sineFrame(frequency, 0.15);
      let sample: AcousticSample | undefined;
      for (let index = 0; index < 3; index += 1) {
        sample = dsp.processPcmFrame(frame, index * 66);
      }
      expect(sample?.pitchHz).toBeDefined();
      expect(Math.abs((sample?.pitchHz ?? 0) - frequency)).toBeLessThan(8);
    }
  });

  test("pitch flatness is high for monotone speech and low for varying pitch", () => {
    const monotone = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    let monotoneSample: AcousticSample | undefined;
    for (let index = 0; index < 8; index += 1) {
      monotoneSample = monotone.processPcmFrame(sineFrame(200, 0.15), index * 66);
    }
    expect(monotoneSample!.pitchFlatness).toBeGreaterThan(0.9);

    const varying = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    let varyingSample: AcousticSample | undefined;
    for (let index = 0; index < 8; index += 1) {
      varyingSample = varying.processPcmFrame(sineFrame(200, 0.15), index * 66);
    }
    for (let index = 0; index < 8; index += 1) {
      const frequency = index % 2 === 0 ? 150 : 260;
      varyingSample = varying.processPcmFrame(sineFrame(frequency, 0.15), (8 + index) * 66);
    }
    expect(varyingSample!.pitchFlatness).toBeLessThan(0.15);
  });

  test("scores impulsive non-speech sniffle/sob bursts above steady hum or speech", () => {
    const burst = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    for (let index = 0; index < 3; index += 1) {
      burst.processPcmFrame(silenceFrame(), index * 66);
    }
    const burstSample = burst.processPcmFrame(noiseFrame(0.3, 7), 3 * 66);
    expect(burstSample.speechActive).toBe(false);
    expect(burstSample.sniffleSobScore).toBeGreaterThan(0.8);
    const decayed = burst.processPcmFrame(silenceFrame(), 3 * 66 + 300);
    expect(decayed.sniffleSobScore).toBeGreaterThan(0);
    expect(decayed.sniffleSobScore).toBeLessThan(burstSample.sniffleSobScore);

    const hum = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    let humSample: AcousticSample | undefined;
    for (let index = 0; index < 12; index += 1) {
      humSample = hum.processPcmFrame(sineFrame(200, 0.12), index * 66);
    }
    expect(humSample!.sniffleSobScore).toBeLessThan(0.05);

    const steadyNoise = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    let noiseSample: AcousticSample | undefined;
    for (let index = 0; index < 12; index += 1) {
      noiseSample = steadyNoise.processPcmFrame(noiseFrame(0.2, 11), index * 66);
    }
    expect(noiseSample!.sniffleSobScore).toBeLessThan(0.05);

    const speech = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    let speechSample: AcousticSample | undefined;
    for (let index = 0; index < 12; index += 1) {
      speechSample = speech.processPcmFrame(sineFrame(220, 0.15), index * 66);
    }
    expect(speechSample!.speechActive).toBe(true);
    expect(speechSample!.sniffleSobScore).toBeLessThan(0.05);

    const firstFrame = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    expect(firstFrame.processPcmFrame(noiseFrame(0.3, 5), 0).sniffleSobScore).toBe(0);
  });

  test("reset clears learned state", () => {
    const dsp = createAcousticDsp({ sampleRate: SAMPLE_RATE });
    dsp.processPcmFrame(sineFrame(200, 0.2), 0);
    dsp.reset();
    const sample = dsp.processPcmFrame(silenceFrame(), 1_000);
    expect(sample.speechActive).toBe(false);
    expect(sample.pauseDurationMs).toBe(0);
    expect(sample.pitchFlatness).toBe(0);
  });
});

describe("attachWebAudioAcousticDsp", () => {
  test("samples at ~15 Hz and releases nodes on stop", () => {
    let connected = false;
    let sourceDisconnected = 0;
    let analyserDisconnected = 0;
    let dataRequested = 0;
    const fakeAnalyser = {
      fftSize: 0,
      smoothingTimeConstant: 1,
      connect() {},
      disconnect() {
        analyserDisconnected += 1;
      },
      getFloatTimeDomainData(target: Float32Array) {
        dataRequested += 1;
        for (let index = 0; index < target.length; index += 1) {
          target[index] = 0.1 * Math.sin((2 * Math.PI * 200 * index) / SAMPLE_RATE);
        }
      },
    };
    const fakeSource = {
      connect() {
        connected = true;
      },
      disconnect() {
        sourceDisconnected += 1;
      },
    };
    const fakeContext = {
      sampleRate: SAMPLE_RATE,
      createMediaStreamSource() {
        return fakeSource;
      },
      createAnalyser() {
        return fakeAnalyser;
      },
      async close() {},
    } as unknown as AudioContext;

    let clock = 1_000;
    let tick: (() => void) | undefined;
    let period = 0;
    let cancelled = 0;
    const options: WebAudioAcousticOptions = {
      audioContext: fakeContext,
      now: () => clock,
      every: (periodMs, run) => {
        period = periodMs;
        tick = run;
        return () => {
          cancelled += 1;
        };
      },
    };
    const samples: AcousticSample[] = [];
    const handle = attachWebAudioAcousticDsp(
      {} as MediaStream,
      (sample) => samples.push(sample),
      options,
    );
    expect(connected).toBe(true);
    expect(fakeAnalyser.fftSize).toBe(2048);
    expect(fakeAnalyser.smoothingTimeConstant).toBe(0);
    expect(handle.sampleRate).toBe(SAMPLE_RATE);
    expect(period).toBeCloseTo(FRAME_MS, 6);

    tick!();
    clock += 100;
    tick!();
    expect(dataRequested).toBe(2);
    expect(samples).toHaveLength(2);
    expect(samples[0]!.atMs).toBe(0);
    expect(samples[1]!.atMs).toBe(100);
    expect(handle.stats().samples).toBe(2);

    handle.stop();
    handle.stop();
    expect(cancelled).toBe(1);
    expect(sourceDisconnected).toBe(1);
    expect(analyserDisconnected).toBe(1);
    tick!();
    expect(samples).toHaveLength(2);
  });
});
