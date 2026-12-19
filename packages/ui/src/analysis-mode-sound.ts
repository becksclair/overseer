/**
 * Subtle Westworld-inspired harmonic micro-cues played locally when a live voice call enters or
 * exits Analysis Mode. Gives quiet eyes-free confirmation without the assistant ever breaking
 * immersion to announce a mode switch.
 */

export type AnalysisTransitionDirection = "enter" | "exit";

export type AnalysisTransitionSoundOptions = {
  /** Reuse an existing WebAudio context when one is already live; caller retains ownership. */
  audioContext?: AudioContext;
  /** Peak master gain (default 0.042 for enter, 0.036 for exit). Clamped to [0, 0.25]. */
  volume?: number;
  /** Optional factory override for unit tests. */
  createContext?: () => AudioContext;
};

type WebAudioWindow = typeof globalThis & {
  webkitAudioContext?: typeof AudioContext;
};

function defaultCreateContext(): AudioContext | undefined {
  const host = globalThis as WebAudioWindow;
  const Ctor = host.AudioContext ?? host.webkitAudioContext;
  if (typeof Ctor !== "function") return undefined;
  return new Ctor();
}

function scheduleTone(
  ctx: AudioContext,
  now: number,
  config: {
    type: OscillatorType;
    startHz: number;
    endHz: number;
    peakGain: number;
    delaySec: number;
    attackSec: number;
    durationSec: number;
  },
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const t0 = now + config.delaySec;
  const tAttack = t0 + config.attackSec;
  const tEnd = t0 + config.durationSec;

  osc.type = config.type;
  osc.frequency.setValueAtTime(config.startHz, t0);
  if (config.endHz !== config.startHz) {
    osc.frequency.exponentialRampToValueAtTime(config.endHz, t0 + config.durationSec * 0.72);
  }

  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(Math.max(0.0002, config.peakGain), tAttack);
  gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t0);
  osc.stop(tEnd + 0.01);
}

/**
 * Synthesizes a hushed, low-volume transition micro-tone:
 * - `enter`: soft descending fifth (D4 -> A3) with a faint A2 sub-pad mirroring clinical stillness.
 * - `exit`: brief rising harmonic release (A3 -> E4) confirming normal conversation is back online.
 *
 * Always fails silent if WebAudio is unavailable, closed, or blocked.
 */
export function playAnalysisTransitionTone(
  direction: AnalysisTransitionDirection,
  options: AnalysisTransitionSoundOptions = {},
): boolean {
  let ctx = options.audioContext;
  let owned = false;
  try {
    if (ctx && ctx.state === "closed") ctx = undefined;
    if (!ctx) {
      ctx = options.createContext ? options.createContext() : defaultCreateContext();
      owned = ctx !== undefined;
    }
    if (!ctx || ctx.state === "closed") return false;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void ctx.resume().catch(() => undefined);
    }

    const baseVolume =
      typeof options.volume === "number" && Number.isFinite(options.volume)
        ? Math.min(0.25, Math.max(0, options.volume))
        : direction === "enter"
          ? 0.042
          : 0.036;
    if (baseVolume <= 0) {
      if (owned) void ctx.close().catch(() => undefined);
      return false;
    }

    const now = ctx.currentTime + 0.005;
    if (direction === "enter") {
      scheduleTone(ctx, now, {
        type: "sine",
        startHz: 293.66,
        endHz: 220.0,
        peakGain: baseVolume,
        delaySec: 0,
        attackSec: 0.022,
        durationSec: 0.34,
      });
      scheduleTone(ctx, now, {
        type: "sine",
        startHz: 110.0,
        endHz: 110.0,
        peakGain: baseVolume * 0.45,
        delaySec: 0.03,
        attackSec: 0.035,
        durationSec: 0.38,
      });
    } else {
      scheduleTone(ctx, now, {
        type: "sine",
        startHz: 220.0,
        endHz: 329.63,
        peakGain: baseVolume,
        delaySec: 0,
        attackSec: 0.018,
        durationSec: 0.28,
      });
      scheduleTone(ctx, now, {
        type: "triangle",
        startHz: 440.0,
        endHz: 659.25,
        peakGain: baseVolume * 0.22,
        delaySec: 0.025,
        attackSec: 0.02,
        durationSec: 0.24,
      });
    }

    if (owned) {
      const ownedCtx = ctx;
      setTimeout(() => {
        void ownedCtx.close().catch(() => undefined);
      }, 650);
    }
    return true;
  } catch {
    if (owned && ctx) void ctx.close().catch(() => undefined);
    return false;
  }
}
