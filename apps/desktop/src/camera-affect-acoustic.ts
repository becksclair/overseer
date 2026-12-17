/**
 * Layer 2 deterministic acoustic DSP for the local camera affect-awareness pipeline.
 *
 * These cues exist strictly to disambiguate visual signals (for example masking mouth/jaw motion
 * while the user is speaking). They are never narrated back to GPT-Live, which already hears the
 * raw audio natively. Everything stays in memory.
 */
import type { AcousticSample, SceneMs } from "../../../packages/camera-affect/src/index.ts";

export interface AcousticDspOptions {
  sampleRate: number;
  /** Speech VAD hangover after the last active frame, in milliseconds. */
  hangoverMs?: number;
  /** Absolute minimum RMS for speech activity. */
  minSpeechRms?: number;
  /** Sliding threshold multiplier above the adaptive noise floor. */
  noiseFactor?: number;
  /** Zero-crossing rate above which energy is treated as non-speech noise. */
  maxSpeechZeroCrossingRate?: number;
  /** Recent voiced-window for pitch flatness, in milliseconds. */
  pitchWindowMs?: number;
  /** Decay time of the sniffle/sob burst score, in milliseconds. */
  sniffleDecayMs?: number;
  /** Minimum recent voiced frames before pitch flatness is computed. */
  minFlatnessSamples?: number;
}

export interface AcousticDsp {
  processPcmFrame(samples: Float32Array, atMs: SceneMs): AcousticSample;
  reset(): void;
}

const MIN_PITCH_HZ = 75;
const MAX_PITCH_HZ = 420;
const PITCH_ANALYSIS_SAMPLE_RATE = 8_000;
const PITCH_CLARITY_THRESHOLD = 0.5;
const FLATNESS_CV_SPAN = 0.2;
const MIN_SNIFFLE_RMS = 0.02;
const SNIFFLE_BASELINE_ALPHA = 0.12;

interface VoicedFrame {
  atMs: SceneMs;
  hz: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function estimatePitch(samples: Float32Array, sampleRate: number): number | undefined {
  if (samples.length < 64) return undefined;
  const step = Math.max(1, Math.floor(sampleRate / PITCH_ANALYSIS_SAMPLE_RATE));
  const effectiveRate = sampleRate / step;
  const length = Math.floor(samples.length / step);
  if (length < 32) return undefined;

  const decimated = new Float32Array(length);
  let mean = 0;
  for (let index = 0; index < length; index += 1) {
    let sum = 0;
    const start = index * step;
    for (let offset = 0; offset < step; offset += 1) sum += samples[start + offset] ?? 0;
    const value = sum / step;
    decimated[index] = value;
    mean += value;
  }
  mean /= length;

  let energy = 0;
  for (let index = 0; index < length; index += 1) {
    const value = decimated[index]! - mean;
    decimated[index] = value;
    energy += value * value;
  }
  if (!(energy > 1e-9)) return undefined;

  const minLag = Math.max(1, Math.floor(effectiveRate / MAX_PITCH_HZ));
  const maxLag = Math.min(Math.floor(effectiveRate / MIN_PITCH_HZ), Math.floor(length / 2));
  if (maxLag <= minLag + 1) return undefined;

  const correlation = new Float32Array(maxLag + 2);
  let best = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let dot = 0;
    let leftEnergy = 0;
    let rightEnergy = 0;
    const limit = length - lag;
    for (let index = 0; index < limit; index += 1) {
      const left = decimated[index]!;
      const right = decimated[index + lag]!;
      dot += left * right;
      leftEnergy += left * left;
      rightEnergy += right * right;
    }
    const denominator = Math.sqrt(leftEnergy * rightEnergy);
    const normalized = denominator > 1e-12 ? dot / denominator : 0;
    correlation[lag] = normalized;
    if (normalized > best) best = normalized;
  }
  if (best < PITCH_CLARITY_THRESHOLD) return undefined;

  let chosenLag = minLag;
  const threshold = best * 0.9;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const value = correlation[lag]!;
    const previous = lag > minLag ? correlation[lag - 1]! : -Infinity;
    const next = lag < maxLag ? correlation[lag + 1]! : -Infinity;
    if (value >= threshold && value >= previous && value >= next) {
      chosenLag = lag;
      break;
    }
  }

  const left = correlation[chosenLag - 1] ?? correlation[chosenLag]!;
  const center = correlation[chosenLag]!;
  const right = correlation[chosenLag + 1] ?? center;
  const denominator = left - 2 * center + right;
  const shift =
    Math.abs(denominator) > 1e-9 ? clamp(0.5 * ((left - right) / denominator), -0.5, 0.5) : 0;
  const refinedLag = chosenLag + shift;
  if (!(refinedLag > 0)) return undefined;
  const pitchHz = effectiveRate / refinedLag;
  if (pitchHz < MIN_PITCH_HZ * 0.98 || pitchHz > MAX_PITCH_HZ * 1.02) return undefined;
  return clamp(pitchHz, MIN_PITCH_HZ, MAX_PITCH_HZ);
}

export function createAcousticDsp(options: AcousticDspOptions): AcousticDsp {
  const sampleRate = options.sampleRate;
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) {
    throw new Error("Acoustic DSP sampleRate must be a positive finite number");
  }
  const hangoverMs = Math.max(0, options.hangoverMs ?? 220);
  const minSpeechRms = Math.max(0, options.minSpeechRms ?? 0.01);
  const noiseFactor = Math.max(1, options.noiseFactor ?? 3);
  const maxSpeechZeroCrossingRate = clamp01(options.maxSpeechZeroCrossingRate ?? 0.35);
  const pitchWindowMs = Math.max(1, options.pitchWindowMs ?? 2_500);
  const sniffleDecayMs = Math.max(1, options.sniffleDecayMs ?? 220);
  const minFlatnessSamples = Math.max(2, Math.floor(options.minFlatnessSamples ?? 3));

  let noiseFloor = 1e-4;
  let baselineRms: number | undefined;
  let activeUntilMs = -Infinity;
  let lastVoiceAtMs: number | undefined;
  let firstAtMs: number | undefined;
  let lastFrameAtMs: number | undefined;
  let voiced: VoicedFrame[] = [];
  let sniffleHold = 0;

  const reset = () => {
    noiseFloor = 1e-4;
    baselineRms = undefined;
    activeUntilMs = -Infinity;
    lastVoiceAtMs = undefined;
    firstAtMs = undefined;
    lastFrameAtMs = undefined;
    voiced = [];
    sniffleHold = 0;
  };

  return {
    processPcmFrame(samples: Float32Array, atMs: SceneMs): AcousticSample {
      const length = samples.length;
      firstAtMs ??= atMs;
      let sumSquares = 0;
      let diffSquares = 0;
      let crossings = 0;
      let previous = samples[0] ?? 0;
      for (let index = 0; index < length; index += 1) {
        const value = samples[index] ?? 0;
        sumSquares += value * value;
        if (index > 0) {
          const diff = value - previous;
          diffSquares += diff * diff;
          if (previous >= 0 !== value >= 0) crossings += 1;
          previous = value;
        }
      }
      const rawRms = length > 0 ? Math.sqrt(sumSquares / length) : 0;
      const diffRms = length > 1 ? Math.sqrt(diffSquares / (length - 1)) : 0;
      const zeroCrossingRate = length > 1 ? crossings / (length - 1) : 0;
      const rms = clamp01(rawRms);

      const energyThreshold = Math.max(minSpeechRms, noiseFloor * noiseFactor);
      const speechCandidate =
        rms >= energyThreshold &&
        rms >= minSpeechRms &&
        zeroCrossingRate <= maxSpeechZeroCrossingRate;
      if (speechCandidate) {
        activeUntilMs = Math.max(activeUntilMs, atMs + hangoverMs);
      } else {
        const alpha = rms >= energyThreshold ? 0.02 : 0.05;
        noiseFloor = Math.max(1e-5, noiseFloor + alpha * (rms - noiseFloor));
      }

      const speechActive = atMs <= activeUntilMs;
      if (speechActive) lastVoiceAtMs = atMs;
      const pauseDurationMs = speechActive
        ? 0
        : Math.max(0, atMs - (lastVoiceAtMs ?? firstAtMs ?? atMs));

      const pitchHz = speechActive ? estimatePitch(samples, sampleRate) : undefined;
      if (pitchHz !== undefined) {
        voiced.push({ atMs, hz: pitchHz });
        if (voiced.length > 240) voiced.shift();
      }
      while (voiced.length > 0 && voiced[0]!.atMs < atMs - pitchWindowMs) voiced.shift();

      let pitchFlatness = 0;
      if (voiced.length >= minFlatnessSamples) {
        let pitchMean = 0;
        for (const sample of voiced) pitchMean += sample.hz;
        pitchMean /= voiced.length;
        let variance = 0;
        for (const sample of voiced) {
          const delta = sample.hz - pitchMean;
          variance += delta * delta;
        }
        variance /= voiced.length;
        const coefficientOfVariation = pitchMean > 0 ? Math.sqrt(variance) / pitchMean : 0;
        pitchFlatness = clamp01(1 - coefficientOfVariation / FLATNESS_CV_SPAN);
      }

      const hfEquivalentHz = rawRms > 1e-6 ? (diffRms / rawRms) * (sampleRate / (2 * Math.PI)) : 0;
      const highFrequencyFactor = clamp01((hfEquivalentHz - 900) / 1_800);
      const baselineEstimate = Math.max(baselineRms ?? rawRms, noiseFloor, 1e-4);
      const burstRatio = rawRms / baselineEstimate;
      const burstStrength = rawRms >= MIN_SNIFFLE_RMS ? clamp01((burstRatio - 1.8) / 2.5) : 0;
      const speechAllowance = !speechActive ? 1 : pitchHz === undefined ? 0.7 : 0.05;
      const rawSniffleScore = clamp01(
        burstStrength * (0.45 + 0.55 * highFrequencyFactor) * speechAllowance,
      );
      const deltaMs = lastFrameAtMs !== undefined ? Math.max(1, atMs - lastFrameAtMs) : 0;
      const held = sniffleHold * Math.exp(-deltaMs / sniffleDecayMs);
      sniffleHold = Math.max(rawSniffleScore, held);
      lastFrameAtMs = atMs;

      if (baselineRms === undefined) {
        baselineRms = rawRms;
      } else {
        baselineRms += SNIFFLE_BASELINE_ALPHA * (rawRms - baselineRms);
      }

      return {
        atMs,
        speechActive,
        pauseDurationMs,
        rms,
        ...(pitchHz !== undefined ? { pitchHz } : {}),
        pitchFlatness,
        sniffleSobScore: clamp01(sniffleHold),
      };
    },

    reset,
  };
}

export interface WebAudioAcousticOptions {
  /** Defaults to the AudioContext sample rate. */
  sampleRate?: number;
  fftSize?: number;
  framesPerSecond?: number;
  audioContext?: AudioContext;
  dsp?: AcousticDsp;
  dspOptions?: Omit<AcousticDspOptions, "sampleRate">;
  now?: () => number;
  every?: (periodMs: number, tick: () => void) => () => void;
  onError?: (error: unknown) => void;
}

export interface WebAudioAcousticHandle {
  readonly sampleRate: number;
  stop(): void;
  stats(): { samples: number };
}

interface AudioContextConstructor {
  new (): AudioContext;
}

/**
 * Attaches a WebAudio analyser to an existing MediaStream and runs the acoustic DSP at ~15 Hz.
 * `stop()` releases the timer, graph nodes, and an internally created AudioContext. The caller's
 * stream tracks are left untouched.
 */
export function attachWebAudioAcousticDsp(
  stream: MediaStream,
  onSample: (sample: AcousticSample) => void,
  options: WebAudioAcousticOptions = {},
): WebAudioAcousticHandle {
  const context = options.audioContext ?? createAudioContext();
  const ownedContext = options.audioContext === undefined;
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = options.fftSize ?? 2048;
  analyser.smoothingTimeConstant = 0;
  source.connect(analyser);

  const sampleRate = options.sampleRate ?? context.sampleRate;
  const dsp = options.dsp ?? createAcousticDsp({ sampleRate, ...options.dspOptions });
  const buffer = new Float32Array(analyser.fftSize);
  const now = options.now ?? (() => performance.now());
  const every =
    options.every ??
    ((periodMs: number, tick: () => void) => {
      const timer = setInterval(tick, periodMs);
      return () => clearInterval(timer);
    });
  const framesPerSecond = options.framesPerSecond ?? 15;
  const stats = { samples: 0 };
  let startedAtMs: number | undefined;
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    try {
      analyser.getFloatTimeDomainData(buffer);
      const timestamp = now();
      startedAtMs ??= timestamp;
      const sample = dsp.processPcmFrame(buffer, timestamp - startedAtMs);
      if (stopped) return;
      stats.samples += 1;
      onSample(sample);
    } catch (error) {
      options.onError?.(error);
    }
  };

  const cancel = every(1_000 / framesPerSecond, tick);

  return {
    sampleRate,
    stats: () => ({ ...stats }),
    stop() {
      if (stopped) return;
      stopped = true;
      cancel();
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
      try {
        analyser.disconnect();
      } catch {
        // Already disconnected.
      }
      if (ownedContext) void context.close().catch(() => {});
    },
  };
}

function createAudioContext(): AudioContext {
  const globalScope = globalThis as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const Constructor = globalScope.AudioContext ?? globalScope.webkitAudioContext;
  if (!Constructor) throw new Error("WebAudio AudioContext is unavailable");
  return new Constructor();
}
