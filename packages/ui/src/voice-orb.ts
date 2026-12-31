import {
  CORONA_BLIT_FRAGMENT_SHADER,
  CORONA_FRAGMENT_SHADER,
  ORB_CORE_FRAGMENT_SHADER,
  ORB_DISC_VERTEX_SHADER,
  VOICE_ORB_NOISE_SIZE,
  VOICE_ORB_NOISE_SLICE_SHIFT_X,
  VOICE_ORB_NOISE_SLICE_SHIFT_Y,
} from "./voice-orb-shaders.ts";

/**
 * Voice orb visual ported from the Codex Desktop renderer shipped in this workspace.
 * Reference: src/webview/assets/app-initial-BTphDPeq.js (WebGL orb renderer).
 * This is an independent TypeScript adaptation; no upstream runtime code is imported.
 */

export type VoiceOrbPhase = "inactive" | "starting" | "active";
export type VoiceOrbActivity = "idle" | "listening" | "thinking" | "speaking" | "standby";

export interface VoiceOrbState {
  phase: VoiceOrbPhase;
  activity: VoiceOrbActivity;
  workPending?: boolean;
  audioLevel?: number;
  reduceMotion?: boolean;
  analysisMode?: boolean;
  previewTimeMs?: number;
}

export interface VoiceOrbAudioBands {
  low: number;
  mid: number;
  high: number;
  overall: number;
}

interface AnalyserCache {
  values: Uint8Array<ArrayBuffer>;
  lowFrom: number;
  lowTo: number;
  midFrom: number;
  midTo: number;
  highFrom: number;
  highTo: number;
}

const analyserCaches = new WeakMap<AnalyserNode, AnalyserCache>();

function averageRange(values: Uint8Array<ArrayBuffer>, from: number, to: number): number {
  let total = 0;
  const end = Math.min(values.length, Math.max(from + 1, to));
  for (let index = from; index < end; index += 1) total += values[index] ?? 0;
  return total / Math.max(1, end - from) / 255;
}

export function readVoiceOrbBands(analyser: AnalyserNode | undefined): VoiceOrbAudioBands {
  if (!analyser) return { low: 0, mid: 0, high: 0, overall: 0 };
  let cache = analyserCaches.get(analyser);
  if (!cache || cache.values.length !== analyser.frequencyBinCount) {
    const count = analyser.frequencyBinCount;
    const bin = (hz: number) =>
      Math.max(
        0,
        Math.min(count, Math.round((hz * analyser.fftSize) / analyser.context.sampleRate)),
      );
    cache = {
      values: new Uint8Array(count),
      lowFrom: bin(40),
      lowTo: bin(250),
      midFrom: bin(250),
      midTo: bin(2_000),
      highFrom: bin(2_000),
      highTo: bin(8_000),
    };
    analyserCaches.set(analyser, cache);
  }
  analyser.getByteFrequencyData(cache.values);
  const low = averageRange(cache.values, cache.lowFrom, cache.lowTo);
  const mid = averageRange(cache.values, cache.midFrom, cache.midTo);
  const high = averageRange(cache.values, cache.highFrom, cache.highTo);
  return { low, mid, high, overall: Math.max(low, mid, high) };
}

const DEFAULT_MAX_ORB_PIXEL_RATIO = 2;
const SUBDUED_MAX_ORB_PIXEL_RATIO = 1.5;
const CORONA_FBO_SIZE = 128;
const CORONA_SEGMENTS = 16;
const ORB_SEGMENTS = 24;
const CORONA_VERTEX_COUNT = CORONA_SEGMENTS * 3;
const ORB_VERTEX_COUNT = ORB_SEGMENTS * 3;
// Active pacing: native 60/75Hz without judder; halves 90/100/120/144/165Hz with ~0.5ms vsync margin.
const ACTIVE_MIN_FRAME_MS = 11.6;
const IDLE_MIN_FRAME_MS = 31; // Standby slow-breathing animation runs at a silky 30 FPS.
const IDLE_SLEEP_MS = 28; // Sleep past intermediate 60/90/120Hz vsyncs so rAF lands on the 33.3ms slot.
const ORB_CANVAS_BLEED = 1.75;
const CORONA_TOP_EDGE_MARGIN = 0.008;
const CORONA_TOP_EDGE_FEATHER = 0.16;
const ORB_BORDER_COLOR = "rgba(219, 39, 119, 0.08)";
const ORB_SHADOW_COLOR = "rgba(219, 39, 119, 0.1)";

function buildUnitDiscGeometry(): Float32Array<ArrayBuffer> {
  const data = new Float32Array((CORONA_VERTEX_COUNT + ORB_VERTEX_COUNT) * 2);
  let offset = 0;
  const writeDisc = (segments: number) => {
    const outer = 1 / Math.cos(Math.PI / segments);
    for (let i = 0; i < segments; i += 1) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      data[offset++] = 0;
      data[offset++] = 0;
      data[offset++] = Math.cos(a0) * outer;
      data[offset++] = Math.sin(a0) * outer;
      data[offset++] = Math.cos(a1) * outer;
      data[offset++] = Math.sin(a1) * outer;
    }
  };
  writeDisc(CORONA_SEGMENTS);
  writeDisc(ORB_SEGMENTS);
  return data;
}

const DISC_GEOMETRY = buildUnitDiscGeometry();

let cachedNoisePixels: Uint8Array<ArrayBuffer> | null = null;

// Deterministic 32-bit integer hash (zero small-sample bias across periodic grids).
function hashCell(x: number, y: number, seed: number): number {
  let h =
    (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

function buildHashGrid(period: number, seed: number): Float32Array<ArrayBuffer> {
  const grid = new Float32Array(period * period);
  for (let y = 0; y < period; y += 1) {
    const row = y * period;
    for (let x = 0; x < period; x += 1) {
      grid[row + x] = hashCell(x, y, seed);
    }
  }
  return grid;
}

interface AxisLookup {
  i0: Uint16Array<ArrayBuffer>;
  i1: Uint16Array<ArrayBuffer>;
  u: Float32Array<ArrayBuffer>;
}

function buildAxisLookup(size: number, period: number, offset: number, stride: number): AxisLookup {
  const i0 = new Uint16Array(size);
  const i1 = new Uint16Array(size);
  const u = new Float32Array(size);
  const mask = period - 1;
  const scale = period / size;
  for (let i = 0; i < size; i += 1) {
    const p = i * scale + offset;
    const ip = Math.floor(p);
    const f = p - ip;
    i0[i] = (ip & mask) * stride;
    i1[i] = ((ip + 1) & mask) * stride;
    u[i] = f * f * f * (f * (f * 6 - 15) + 10);
  }
  return { i0, i1, u };
}

export function getVoiceOrbNoiseTexturePixels(): Uint8Array<ArrayBuffer> {
  if (cachedNoisePixels) return cachedNoisePixels;
  const size = VOICE_ORB_NOISE_SIZE;
  const lattice = new Uint8Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * size;
    for (let x = 0; x < size; x += 1) {
      const v = (hashCell(x, y, 1) * 256) | 0;
      lattice[row + x] = v > 255 ? 255 : v;
    }
  }
  // Precompute periodic hash tables and 1D interpolation lookups so first-mount baking stays ~1-2 ms.
  const gridB1 = buildHashGrid(16, 101);
  const gridB2 = buildHashGrid(32, 211);
  const gridA1 = buildHashGrid(16, 307);
  const gridA2 = buildHashGrid(32, 409);

  const x16 = buildAxisLookup(size, 16, 0, 1);
  const y16 = buildAxisLookup(size, 16, 0, 16);
  const xb32 = buildAxisLookup(size, 32, 3.7, 1);
  const yb32 = buildAxisLookup(size, 32, 1.9, 32);
  const xa32 = buildAxisLookup(size, 32, 5.1, 1);
  const ya32 = buildAxisLookup(size, 32, 2.3, 32);

  const pixels = new Uint8Array(size * size * 4);
  const mask = size - 1;
  const scaleB = (0.5 / 0.75) * 255;
  const scaleB2 = (0.25 / 0.75) * 255;

  for (let y = 0; y < size; y += 1) {
    const gy = (y + VOICE_ORB_NOISE_SLICE_SHIFT_Y) & mask;
    const row = y * size;
    const grow = gy * size;

    const y16_0 = y16.i0[y]!;
    const y16_1 = y16.i1[y]!;
    const uy16 = y16.u[y]!;

    const yb32_0 = yb32.i0[y]!;
    const yb32_1 = yb32.i1[y]!;
    const uyb32 = yb32.u[y]!;

    const ya32_0 = ya32.i0[y]!;
    const ya32_1 = ya32.i1[y]!;
    const uya32 = ya32.u[y]!;

    for (let x = 0; x < size; x += 1) {
      const gx = (x + VOICE_ORB_NOISE_SLICE_SHIFT_X) & mask;
      const idx = (row + x) * 4;
      pixels[idx] = lattice[row + x]!;
      pixels[idx + 1] = lattice[grow + gx]!;

      const x16_0 = x16.i0[x]!;
      const x16_1 = x16.i1[x]!;
      const ux16 = x16.u[x]!;

      // Channel B: seamless 2-octave quintic fBm (period 16 + octave period 32).
      const b1a = gridB1[y16_0 + x16_0]!;
      const b1ab = b1a + (gridB1[y16_0 + x16_1]! - b1a) * ux16;
      const b1c = gridB1[y16_1 + x16_0]!;
      const b1cd = b1c + (gridB1[y16_1 + x16_1]! - b1c) * ux16;
      const b1r = b1ab + (b1cd - b1ab) * uy16;

      const xb0 = xb32.i0[x]!;
      const xb1 = xb32.i1[x]!;
      const uxb = xb32.u[x]!;
      const b2a = gridB2[yb32_0 + xb0]!;
      const b2ab = b2a + (gridB2[yb32_0 + xb1]! - b2a) * uxb;
      const b2c = gridB2[yb32_1 + xb0]!;
      const b2cd = b2c + (gridB2[yb32_1 + xb1]! - b2c) * uxb;
      const b2r = b2ab + (b2cd - b2ab) * uyb32;

      const bVal = (b1r * b1r * scaleB + b2r * b2r * scaleB2 + 0.5) | 0;
      pixels[idx + 2] = bVal > 255 ? 255 : bVal;

      // Channel A: independent seamless 2-octave quintic fBm for shimmer/grain.
      const a1a = gridA1[y16_0 + x16_0]!;
      const a1ab = a1a + (gridA1[y16_0 + x16_1]! - a1a) * ux16;
      const a1c = gridA1[y16_1 + x16_0]!;
      const a1cd = a1c + (gridA1[y16_1 + x16_1]! - a1c) * ux16;
      const a1r = a1ab + (a1cd - a1ab) * uy16;

      const xa0 = xa32.i0[x]!;
      const xa1 = xa32.i1[x]!;
      const uxa = xa32.u[x]!;
      const a2a = gridA2[ya32_0 + xa0]!;
      const a2ab = a2a + (gridA2[ya32_0 + xa1]! - a2a) * uxa;
      const a2c = gridA2[ya32_1 + xa0]!;
      const a2cd = a2c + (gridA2[ya32_1 + xa1]! - a2c) * uxa;
      const a2r = a2ab + (a2cd - a2ab) * uya32;

      const aVal = (a1r * a1r * scaleB + a2r * a2r * scaleB2 + 0.5) | 0;
      pixels[idx + 3] = aVal > 255 ? 255 : aVal;
    }
  }
  cachedNoisePixels = pixels;
  return pixels;
}

export function computeCoronaTopFade(
  rectTop: number,
  rectHeight: number,
  orbTopV: number,
): [number, number] {
  if (!(rectHeight > 0) || !Number.isFinite(rectTop)) return [2, 2.1];
  const viewportTopV = 1 + rectTop / rectHeight;
  const fadeEnd = viewportTopV - CORONA_TOP_EDGE_MARGIN;
  const fadeStart = Math.min(fadeEnd - 0.004, Math.max(orbTopV, fadeEnd - CORONA_TOP_EDGE_FEATHER));
  return [fadeStart, fadeEnd];
}

export function isPointInsideOrb(
  target: Pick<Element, "getBoundingClientRect">,
  point: Pick<MouseEvent, "clientX" | "clientY">,
) {
  const rect = target.getBoundingClientRect();
  const radius = Math.min(rect.width, rect.height) * 0.34;
  return (
    Math.hypot(
      point.clientX - (rect.left + rect.width / 2),
      point.clientY - (rect.top + rect.height / 2),
    ) <= radius
  );
}

export function resolveVoiceOrbState(phase: VoiceOrbPhase, activity: VoiceOrbActivity) {
  if (phase === "inactive") return { listen: 0, think: 0, speak: 0 };
  if (phase === "starting") return { listen: 0, think: 1, speak: 0 };
  if (activity === "standby") return { listen: 0.15, think: 0, speak: 0 };
  if (activity === "thinking") return { listen: 0.65, think: 1, speak: 0 };
  if (activity === "speaking") return { listen: 0.2, think: 0, speak: 1 };
  return { listen: 1, think: 0, speak: 0 };
}

function syntheticBands(
  target: Float32Array<ArrayBuffer>,
  activity: VoiceOrbActivity,
  level: number,
  time: number,
) {
  const amount = Math.max(activity === "speaking" ? 0.42 : 0, Math.min(1, level));
  const pulse = smoothstep(0.08, 0.72, Math.sin(time * 0.78) * 0.5 + 0.5);
  const motion = 0.58 + Math.sin(time * 3.1 + 0.6) * 0.17 + Math.sin(time * 4.2 + 2.1) * 0.12;
  const speaking = activity === "speaking" ? amount * (0.08 + pulse * Math.max(0.24, motion)) : 0;
  const thinking =
    activity === "thinking" ? amount * (0.1 + (Math.sin(time * 1.4) * 0.5 + 0.5) * 0.06) : 0;
  const listening = activity === "listening" ? amount * 0.08 : 0;
  const overall = Math.min(1, Math.max(speaking, thinking, listening));
  target[0] = overall * (0.82 + Math.sin(time * 1.1) * 0.14);
  target[1] = overall * (0.76 + Math.sin(time * 1.5 + 1.2) * 0.16);
  target[2] = overall * (0.68 + Math.sin(time * 1.9 + 2.1) * 0.18);
  target[3] = overall;
  return target;
}

function smoothstep(edge0: number, edge1: number, value: number) {
  const amount = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return amount * amount * (3 - 2 * amount);
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

interface CoronaUniforms {
  discTransform: WebGLUniformLocation | null;
  noiseTex: WebGLUniformLocation | null;
  coronaGeom: WebGLUniformLocation | null;
  coronaParams: WebGLUniformLocation | null;
  coronaDeep: WebGLUniformLocation | null;
  coronaMid: WebGLUniformLocation | null;
  subdued: WebGLUniformLocation | null;
}

interface BlitUniforms {
  discTransform: WebGLUniformLocation | null;
  coronaTex: WebGLUniformLocation | null;
  coronaOpacity: WebGLUniformLocation | null;
  topFade: WebGLUniformLocation | null;
}

interface OrbUniforms {
  discTransform: WebGLUniformLocation | null;
  invTwoRadius: WebGLUniformLocation | null;
  noiseTex: WebGLUniformLocation | null;
  time: WebGLUniformLocation | null;
  audio: WebGLUniformLocation | null;
  cumulativeAudio: WebGLUniformLocation | null;
  orbGeom: WebGLUniformLocation | null;
  orbAnim: WebGLUniformLocation | null;
  mainColor: WebGLUniformLocation | null;
  lowColor: WebGLUniformLocation | null;
  midColor: WebGLUniformLocation | null;
  highColor: WebGLUniformLocation | null;
  subdued: WebGLUniformLocation | null;
}

interface WebGlPipeline {
  idleSubdued?: boolean;
  coronaProgram: WebGLProgram;
  blitProgram: WebGLProgram;
  orbProgram: WebGLProgram;
  coronaUniforms: CoronaUniforms;
  blitUniforms: BlitUniforms;
  orbUniforms: OrbUniforms;
  noiseTexture: WebGLTexture;
  coronaTexture: WebGLTexture;
  coronaFbo: WebGLFramebuffer;
}

export class VoiceOrb {
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  private readonly effectCanvas: HTMLCanvasElement;
  private readonly effectContext: CanvasRenderingContext2D;
  private readonly maxPixelRatio: number;
  private gl: WebGLRenderingContext | null;
  private pipeline: WebGlPipeline | null = null;
  private context2d: CanvasRenderingContext2D | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observingResize = false;
  private needsResize = true;
  private lastDpr = 0;
  private subdued = false;
  private frame: number | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTime = 0;
  private lastRenderMs = -Infinity;
  private elapsed = 0.75;
  private state: Required<Omit<VoiceOrbState, "previewTimeMs" | "workPending">> & {
    previewTimeMs?: number;
  } = {
    phase: "inactive",
    activity: "idle",
    audioLevel: 0,
    reduceMotion: false,
    analysisMode: false,
  };
  private audio = new Float32Array(4);
  private bands = new Float32Array(4);
  private cumulative = new Float32Array(4);
  private published: VoiceOrbAudioBands | null = null;
  private listen = 0;
  private think = 0;
  private speak = 0;
  private analysis = 0;
  private mic = 0;
  private output = 0;
  private hasState = false;
  private readonly geometry = {
    x: 0,
    y: 0,
    radius: 0,
    radiusNorm: 0,
    driftX: 0,
    driftY: 0,
    breath: 0,
    outputEnergy: 0,
    stateAmount: 0,
  };

  constructor(options: { size?: number; label?: string; maxPixelRatio?: number } = {}) {
    this.maxPixelRatio = options.maxPixelRatio ?? DEFAULT_MAX_ORB_PIXEL_RATIO;
    this.element = document.createElement("div");
    this.element.className = "voice-orb";
    this.element.style.setProperty("--voice-orb-size", `${options.size ?? 240}px`);
    this.effectCanvas = document.createElement("canvas");
    this.effectCanvas.className = "voice-orb__effect";
    const effectContext = this.effectCanvas.getContext("2d");
    if (!effectContext) throw new Error("Voice orb effect canvas is unavailable");
    this.effectContext = effectContext;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "voice-orb__canvas";
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute("aria-label", options.label ?? "Voice activity");
    this.element.append(this.effectCanvas, this.canvas);
    this.gl = this.canvas.getContext("webgl", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (this.gl) this.initializeWebGl(this.gl);
    else this.context2d = this.canvas.getContext("2d");

    if (this.pipeline) this.setEffectCanvasVisible(false);

    if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
      this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    }

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.needsResize = true;
        if (
          this.frame === null &&
          this.frameTimer === null &&
          this.hasState &&
          this.element.isConnected
        ) {
          this.render(this.currentRenderTime(), 0);
        }
      });
    }
  }

  setState(next: VoiceOrbState) {
    const analysisMode = next.analysisMode === true;
    const activity = next.workPending && next.activity === "listening" ? "thinking" : next.activity;
    this.state = {
      phase: next.phase,
      activity,
      audioLevel: next.audioLevel ?? 0,
      reduceMotion:
        next.reduceMotion ?? window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      analysisMode,
      ...(next.previewTimeMs === undefined ? {} : { previewTimeMs: next.previewTimeMs }),
    };
    this.element.dataset.phase = next.phase;
    this.element.dataset.activity = activity;
    if (analysisMode) this.element.dataset.analysisMode = "true";
    else delete this.element.dataset.analysisMode;
    if (!this.hasState) {
      const target = resolveVoiceOrbState(next.phase, activity);
      this.listen = target.listen;
      this.think = target.think;
      this.speak = target.speak;
      this.analysis = analysisMode ? 1 : 0;
      this.hasState = true;
    }
    if (this.state.reduceMotion || next.previewTimeMs !== undefined || next.phase === "inactive") {
      this.stop();
      // Static renders do not have a later animation frame to catch a ResizeObserver callback
      // queued in the same task as a layout change.
      this.needsResize = true;
      this.render(this.currentRenderTime(), 0.016);
    } else if (this.frame === null && this.frameTimer === null) {
      const nowMs = performance.now();
      this.render(this.elapsed, 0.016);
      this.lastTime = nowMs / 1000;
      this.lastRenderMs = nowMs;
      this.scheduleNextFrame();
    } else if (this.frameTimer !== null && !this.isStandbyIdle()) {
      // Transitioning from standby idle to active speech/listening wakes immediately on the next VSync.
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
      this.frame = requestAnimationFrame(this.renderFrame);
    }
  }

  setAudioBands(levels: VoiceOrbAudioBands | null) {
    this.published = levels;
  }

  mount(parent: ParentNode) {
    parent.appendChild(this.element);
    this.needsResize = true;
    if (this.resizeObserver) {
      try {
        this.resizeObserver.observe(this.canvas, { box: "device-pixel-content-box" });
      } catch {
        this.resizeObserver.observe(this.canvas);
      }
      this.observingResize = true;
    }
    return this;
  }

  dispose() {
    this.stop();
    this.resizeObserver?.disconnect();
    this.observingResize = false;
    this.element.remove();
  }

  private currentRenderTime() {
    return this.state.previewTimeMs !== undefined ? this.state.previewTimeMs / 1000 : this.elapsed;
  }

  private setEffectCanvasVisible(visible: boolean) {
    if (visible) {
      this.effectCanvas.hidden = false;
      this.effectCanvas.style.display = "";
      return;
    }
    // In WebGL mode, the soft rim shadow is folded into the corona pass: keep the 2D effect
    // canvas unallocated and display:none (overriding .voice-orb__effect { display: block })
    // so it consumes zero GPU memory, zero shadowBlur time, and zero compositor layers.
    this.effectCanvas.width = 0;
    this.effectCanvas.height = 0;
    this.effectCanvas.hidden = true;
    this.effectCanvas.style.display = "none";
  }

  private handleContextLost = (event: Event) => {
    event.preventDefault();
    this.pipeline = null;
    this.context2d = this.effectContext;
    this.setEffectCanvasVisible(true);
    this.needsResize = true;
    if (this.hasState) this.render(this.currentRenderTime(), 0);
  };

  private handleContextRestored = () => {
    if (this.gl) {
      this.initializeWebGl(this.gl);
    }
    if (this.pipeline) {
      this.context2d = null;
      this.setEffectCanvasVisible(false);
    } else {
      this.setEffectCanvasVisible(true);
    }
    this.needsResize = true;
    if (this.hasState) this.render(this.currentRenderTime(), 0);
  };

  private isStandbyIdle() {
    return (
      (this.state.activity === "idle" || this.state.activity === "standby") &&
      this.state.phase === "active"
    );
  }

  private stop() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    if (this.frameTimer !== null) clearTimeout(this.frameTimer);
    this.frameTimer = null;
  }

  private renderFrame = (nowMs: number) => {
    this.frame = null;
    const isStandbyIdle = this.isStandbyIdle();
    const minIntervalMs = isStandbyIdle ? IDLE_MIN_FRAME_MS : ACTIVE_MIN_FRAME_MS;
    const sinceLastMs = nowMs - this.lastRenderMs;

    if (sinceLastMs >= 0 && sinceLastMs < minIntervalMs) {
      const remainingMs = minIntervalMs - sinceLastMs;
      this.scheduleNextFrame(remainingMs > 12 ? nowMs + remainingMs - 8 : -Infinity);
      return;
    }

    const now = nowMs / 1000;
    const delta = Math.max(0, Math.min(0.05, now - this.lastTime));
    const speed = isStandbyIdle ? 0.62 : 1;
    this.elapsed += delta * speed;
    this.render(this.elapsed, delta);
    this.lastTime = now;
    this.lastRenderMs = nowMs;
    this.scheduleNextFrame();
  };

  private scheduleNextFrame(
    wakeAtMs = this.isStandbyIdle() ? this.lastRenderMs + IDLE_SLEEP_MS : -Infinity,
  ) {
    if (
      this.state.reduceMotion ||
      this.state.previewTimeMs !== undefined ||
      this.state.phase === "inactive"
    ) {
      return;
    }
    // During 30 FPS standby idle, sleep past intermediate 90/120Hz vsyncs via setTimeout before
    // requesting rAF so mobile Choreographer/RenderThread/VizWebView do not wake at 120Hz.
    // The wake deadline is anchored to the vsync timestamp, so rAF dispatch latency and render
    // CPU time do not push the timer past the next 33.3ms slot.
    const sleepMs = Math.floor(wakeAtMs - performance.now());
    if (sleepMs > 0) {
      this.frameTimer = setTimeout(() => {
        this.frameTimer = null;
        if (
          !this.state.reduceMotion &&
          this.state.previewTimeMs === undefined &&
          this.state.phase !== "inactive" &&
          this.frame === null
        ) {
          this.frame = requestAnimationFrame(this.renderFrame);
        }
      }, sleepMs);
      return;
    }
    this.frame = requestAnimationFrame(this.renderFrame);
  }

  private render(time: number, delta: number) {
    this.resize();
    this.updateState(delta);
    this.updateAudio(delta, time);
    this.updateGeometry(time);
    if (!this.gl || !this.pipeline) {
      this.renderEffect();
      this.renderFallback();
      return;
    }

    const gl = this.gl;
    const pipe = this.pipeline;
    const width = this.canvas.width;
    const height = this.canvas.height;
    const aspect = width / height;
    const invAspect = height / width;
    const minDim = Math.min(width, height);

    const analysis = this.analysis;
    const { radiusNorm, driftX, driftY, breath, outputEnergy, stateAmount } = this.geometry;
    const sound = Math.max(this.audio[0]!, this.audio[1]!, this.audio[2]!, this.audio[3]!);
    const rawAudioEnergy = smoothstep(0.08, 0.72, Math.max(sound, this.mic));
    const audioEnergy = rawAudioEnergy * lerp(1, 0.25, analysis);
    const thinking = this.think;
    const outerLimit = Math.min(0.495, 0.495 * aspect);
    const edgeWidth = Math.max(1.25 / minDim, 0.001);
    const softRimWidth = lerp(
      Math.max(edgeWidth * 2.5, 0.014),
      Math.max(edgeWidth * 1.8, 0.006),
      analysis,
    );
    const coreOpacity = smoothstep(0, 0.18, stateAmount + 0.3) * lerp(1, 0.9, analysis);
    const overallSoundScale = 1 + audioEnergy * lerp(0.22, 0.05, analysis);
    const microAmp = lerp(0.0052 + audioEnergy * 0.0024, 0.0018, analysis);

    const energy = Math.min(
      1,
      Math.max(0, audioEnergy * 0.72 + outputEnergy * 0.65 + stateAmount * 0.14),
    );
    const driftT = time * 0.44 + this.cumulative[0]! * 0.024;
    const slowDriftX = Math.sin(driftT * 0.48) * 0.72;
    const slowDriftY = Math.cos(driftT * 0.37) * 0.72;

    // WebGL keeps uniform values on each program. Only reuse the initial silent
    // palette and audio when every input is still at rest, including accumulated drift.
    const silent =
      this.isStandbyIdle() &&
      analysis === 0 &&
      thinking === 0 &&
      this.mic === 0 &&
      this.output === 0 &&
      this.audio.every((v) => v === 0) &&
      this.cumulative.every((v) => v === 0);
    const reuse = silent && pipe.idleSubdued === this.subdued;
    pipe.idleSubdued = silent ? this.subdued : undefined;

    const thinkDeep = thinking * 0.72;
    const invTwoRadius = 0.5 / Math.max(radiusNorm, 0.0001);
    const coronaOpacity = Math.max(0, 1 - analysis * 1.15);

    if (coronaOpacity <= 0.002) {
      // Exterior smoke / solar flare corona completely gone once settled in Analysis Mode.
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else {
      // --- Pass 1: Low-res solar corona + subtle rim shadow into 128x128 premultiplied FBO ---
      gl.bindFramebuffer(gl.FRAMEBUFFER, pipe.coronaFbo);
      gl.viewport(0, 0, CORONA_FBO_SIZE, CORONA_FBO_SIZE);
      gl.disable(gl.BLEND);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(pipe.coronaProgram);
      gl.bindTexture(gl.TEXTURE_2D, pipe.noiseTexture);
      gl.uniform4f(pipe.coronaUniforms.discTransform, driftX, driftY, outerLimit, invAspect);
      gl.uniform4f(pipe.coronaUniforms.coronaGeom, radiusNorm, softRimWidth, outerLimit, breath);
      gl.uniform4f(pipe.coronaUniforms.coronaParams, energy, driftT, slowDriftX, slowDriftY);
      if (!reuse) {
        const thinkMid = thinking * 0.45;
        const coronaDeepR = lerp(0.77, 0.56, thinkDeep);
        const coronaDeepG = lerp(0.14, 0.21, thinkDeep);
        const coronaDeepB = lerp(0.49, 0.74, thinkDeep);
        const coronaMidR = lerp(0.98, 0.8, thinkMid);
        const coronaMidG = lerp(0.52, 0.54, thinkMid);
        const coronaMidB = lerp(0.79, 0.95, thinkMid);

        gl.uniform3f(pipe.coronaUniforms.coronaDeep, coronaDeepR, coronaDeepG, coronaDeepB);
        gl.uniform3f(pipe.coronaUniforms.coronaMid, coronaMidR, coronaMidG, coronaMidB);
        gl.uniform1f(pipe.coronaUniforms.subdued, this.subdued ? 1 : 0);
      }
      gl.drawArrays(gl.TRIANGLES, 0, CORONA_VERTEX_COUNT);

      // --- Pass 2a: Blit corona FBO onto main canvas with hardware GL_LINEAR upsampling ---
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const orbTopV = 0.5 + driftY + radiusNorm + softRimWidth;
      const rect =
        typeof this.canvas.getBoundingClientRect === "function"
          ? this.canvas.getBoundingClientRect()
          : null;
      const [topFadeStart, topFadeEnd] = rect
        ? computeCoronaTopFade(rect.top, rect.height, orbTopV)
        : ([2, 2.1] as const);

      gl.useProgram(pipe.blitProgram);
      gl.bindTexture(gl.TEXTURE_2D, pipe.coronaTexture);
      gl.uniform4f(pipe.blitUniforms.discTransform, driftX, driftY, outerLimit, invAspect);
      if (!reuse) gl.uniform1f(pipe.blitUniforms.coronaOpacity, coronaOpacity);
      gl.uniform2f(pipe.blitUniforms.topFade, topFadeStart, topFadeEnd);
      gl.drawArrays(gl.TRIANGLES, 0, CORONA_VERTEX_COUNT);
    }

    // --- Pass 2b: Tight 24-gon orb core composited over corona via premultiplied SRC-OVER ---
    gl.enable(gl.BLEND);
    gl.useProgram(pipe.orbProgram);
    gl.bindTexture(gl.TEXTURE_2D, pipe.noiseTexture);
    const orbBoundRadius = (radiusNorm + softRimWidth) * 1.01;
    gl.uniform4f(pipe.orbUniforms.discTransform, driftX, driftY, orbBoundRadius, invAspect);
    gl.uniform1f(pipe.orbUniforms.invTwoRadius, invTwoRadius);
    gl.uniform1f(pipe.orbUniforms.time, time);
    gl.uniform4f(pipe.orbUniforms.orbGeom, radiusNorm, softRimWidth, coreOpacity, audioEnergy);
    if (!reuse) {
      // Smoothly transition from live T3 pink into dulled matte `--t3-audio-accent` slate-cyan.
      const micCalm = this.mic * 0.25;
      const mainR = lerp(1.0, lerp(0.54, 0.59, micCalm), analysis);
      const mainG = lerp(lerp(0.945, 0.975, this.mic), lerp(0.75, 0.79, micCalm), analysis);
      const mainB = lerp(lerp(0.98, 0.992, this.mic), lerp(0.86, 0.9, micCalm), analysis);
      const lowR = lerp(lerp(0.76, 0.56, thinkDeep), 0.12, analysis);
      const lowG = lerp(lerp(0.14, 0.19, thinkDeep), 0.32, analysis);
      const lowB = lerp(lerp(0.48, 0.66, thinkDeep), 0.44, analysis);
      const midR = lerp(lerp(0.97, 1.0, this.mic), lerp(0.22, 0.27, micCalm), analysis);
      const midG = lerp(lerp(0.54, 0.84, this.mic), lerp(0.5, 0.55, micCalm), analysis);
      const midB = lerp(lerp(0.78, 0.94, this.mic), lerp(0.66, 0.71, micCalm), analysis);
      const highR = lerp(1.0, 0.72, analysis);
      const highG = lerp(0.975, 0.86, analysis);
      const highB = lerp(0.992, 0.93, analysis);

      gl.uniform4fv(pipe.orbUniforms.audio, this.audio);
      gl.uniform4fv(pipe.orbUniforms.cumulativeAudio, this.cumulative);
      gl.uniform4f(
        pipe.orbUniforms.orbAnim,
        overallSoundScale,
        microAmp,
        1 - analysis,
        outputEnergy,
      );
      gl.uniform3f(pipe.orbUniforms.mainColor, mainR, mainG, mainB);
      gl.uniform3f(pipe.orbUniforms.lowColor, lowR, lowG, lowB);
      gl.uniform3f(pipe.orbUniforms.midColor, midR, midG, midB);
      gl.uniform3f(pipe.orbUniforms.highColor, highR, highG, highB);
      gl.uniform1f(pipe.orbUniforms.subdued, this.subdued ? 1 : 0);
    }
    gl.drawArrays(gl.TRIANGLES, CORONA_VERTEX_COUNT, ORB_VERTEX_COUNT);
  }

  private updateState(delta: number) {
    const target = resolveVoiceOrbState(this.state.phase, this.state.activity);
    const instant =
      this.state.reduceMotion ||
      this.state.previewTimeMs !== undefined ||
      this.state.phase === "inactive";
    const blend = instant ? 1 : 1 - Math.exp(-delta / 0.28);
    this.listen += (target.listen - this.listen) * blend;
    this.think += (target.think - this.think) * blend;
    this.speak += (target.speak - this.speak) * blend;
    if (this.state.phase === "starting") this.think = Math.max(this.think, 0.6);

    const analysisTarget = this.state.analysisMode ? 1 : 0;
    const analysisBlend = instant ? 1 : 1 - Math.exp(-delta / 0.26);
    this.analysis += (analysisTarget - this.analysis) * analysisBlend;
    if (Math.abs(analysisTarget - this.analysis) < 0.002) this.analysis = analysisTarget;
  }

  private updateAudio(delta: number, time: number) {
    const bands = this.bands;
    if (this.published && this.state.activity !== "standby") {
      bands[0] = this.published.low;
      bands[1] = this.published.mid;
      bands[2] = this.published.high;
      bands[3] = this.published.overall;
      // Elapsed time enters via the exponential smoothing factor so steady-state audio and
      // cumulative drift remain independent of display refresh rate (30/45/60/75/120/144/165Hz).
      const blend = 1 - Math.exp(-delta / 2);
      for (let index = 0; index < 4; index++) {
        const level = bands[index]!;
        this.audio[index] = this.audio[index]! + (level - this.audio[index]!) * blend;
        this.cumulative[index] = this.cumulative[index]! + level * 20 * delta;
      }
      const overall = Math.max(bands[0]!, bands[1]!, bands[2]!, bands[3]!);
      this.mic +=
        (overall - this.mic) * (1 - Math.exp(-delta / (overall > this.mic ? 0.12 : 0.32)));
      this.output +=
        (bands[3]! - this.output) * (1 - Math.exp(-delta / (bands[3]! > this.output ? 0.09 : 0.3)));
      return;
    }
    syntheticBands(bands, this.state.activity, this.state.audioLevel, time);
    if (this.state.reduceMotion) bands.fill(0);
    const deterministic = this.state.previewTimeMs !== undefined;
    for (let index = 0; index < 4; index++) {
      if (deterministic) {
        this.audio[index] = bands[index]!;
        this.cumulative[index] = bands[index]! * time * 2.5;
        continue;
      }
      const blend = 1 - Math.exp(-delta / (bands[index]! > this.audio[index]! ? 0.24 : 0.72));
      this.audio[index] = this.audio[index]! + (bands[index]! - this.audio[index]!) * blend;
      this.cumulative[index] =
        this.cumulative[index]! +
        this.audio[index]! * delta * (this.state.activity === "speaking" ? 7 : 3.5);
    }
    const overall = bands[3]!;
    this.mic += (overall - this.mic) * (1 - Math.exp(-delta / (overall > this.mic ? 0.26 : 0.8)));
    const outputTarget = this.state.activity === "speaking" ? overall : 0;
    this.output +=
      (outputTarget - this.output) *
      (1 - Math.exp(-delta / (outputTarget > this.output ? 0.09 : 0.3)));
  }

  private resize() {
    const ratio = Math.min(devicePixelRatio || 1, this.maxPixelRatio);
    if (
      this.observingResize &&
      !this.needsResize &&
      ratio === this.lastDpr &&
      this.canvas.width > 0
    ) {
      return;
    }
    this.needsResize = false;
    this.lastDpr = ratio;
    this.subdued =
      typeof getComputedStyle === "function" &&
      getComputedStyle(this.element).getPropertyValue("--voice-orb-subdued").trim() === "1";
    const pixels = this.subdued ? Math.min(ratio, SUBDUED_MAX_ORB_PIXEL_RATIO) : ratio;
    const width = Math.max(1, Math.round(this.canvas.clientWidth * pixels));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * pixels));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    if (!this.pipeline) {
      if (this.effectCanvas.width !== width) this.effectCanvas.width = width;
      if (this.effectCanvas.height !== height) this.effectCanvas.height = height;
    }
  }

  private updateGeometry(time: number) {
    const width = this.canvas.width;
    const height = this.canvas.height;
    const resolution = Math.min(width, height);
    const stateAmount = Math.max(this.listen, this.think, this.speak);
    const entry = smoothstep(0, 0.9, stateAmount);
    const maxDrawableRadius =
      Math.min(0.36, Math.min(0.5, (0.5 * width) / height) - 0.16) / ORB_CANVAS_BLEED;
    const baseRadius = maxDrawableRadius * (0.88 + (0.94 - 0.88) * this.think);
    const analysis = this.analysis;
    const outputEnergy = smoothstep(0.04, 0.46, this.output) * lerp(1, 0.2, analysis);
    const breath = Math.sin(time * Math.PI * 0.34) * 0.5 + 0.5;
    const restingBreath =
      (1 - analysis) * (1 - this.think) * (1 - outputEnergy) * breath * maxDrawableRadius * 0.028;
    const analysisScale = lerp(1, 0.82, analysis);
    const radiusNorm =
      Math.min(
        maxDrawableRadius,
        baseRadius * (0.82 + (1 - 0.82) * entry) +
          outputEnergy * maxDrawableRadius * 0.12 +
          restingBreath,
      ) * analysisScale;
    const driftScale = 1 - analysis;
    const driftX = ((Math.sin(time * 0.43) * 0.0028) / ORB_CANVAS_BLEED) * driftScale;
    const driftY = ((Math.sin(time * 0.36 + 1.7) * 0.0035) / ORB_CANVAS_BLEED) * driftScale;
    this.geometry.x = width * (0.5 + driftX);
    this.geometry.y = height * (0.5 - driftY);
    this.geometry.radius = radiusNorm * resolution;
    this.geometry.radiusNorm = radiusNorm;
    this.geometry.driftX = driftX;
    this.geometry.driftY = driftY;
    this.geometry.breath = breath;
    this.geometry.outputEnergy = outputEnergy;
    this.geometry.stateAmount = stateAmount;
  }

  private renderEffect() {
    const context = this.effectContext;
    const width = this.effectCanvas.width;
    const height = this.effectCanvas.height;
    const pixelRatio = Math.min(devicePixelRatio || 1, this.maxPixelRatio);

    context.clearRect(0, 0, width, height);
    const coronaOpacity = Math.max(0, 1 - this.analysis * 1.15);
    if (coronaOpacity <= 0.002) return;
    context.save();
    context.globalAlpha = coronaOpacity;
    context.fillStyle = ORB_BORDER_COLOR;
    context.shadowColor = ORB_SHADOW_COLOR;
    context.shadowBlur = 10 * pixelRatio;
    context.shadowOffsetY = 0;
    context.beginPath();
    context.arc(this.geometry.x, this.geometry.y, this.geometry.radius, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }

  private linkProgram(gl: WebGLRenderingContext, vertex: WebGLShader, fragmentSource: string) {
    const fragment = this.compile(gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (!fragment || !program) {
      if (fragment) gl.deleteShader(fragment);
      if (program) gl.deleteProgram(program);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, "a_unit");
    gl.linkProgram(program);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }

  private initializeWebGl(gl: WebGLRenderingContext) {
    let coronaProgram: WebGLProgram | null = null;
    let blitProgram: WebGLProgram | null = null;
    let orbProgram: WebGLProgram | null = null;
    let buffer: WebGLBuffer | null = null;
    let noiseTexture: WebGLTexture | null = null;
    let coronaTexture: WebGLTexture | null = null;
    let coronaFbo: WebGLFramebuffer | null = null;

    const fallbackTo2d = () => {
      if (coronaFbo) gl.deleteFramebuffer(coronaFbo);
      if (coronaTexture) gl.deleteTexture(coronaTexture);
      if (noiseTexture) gl.deleteTexture(noiseTexture);
      if (buffer) gl.deleteBuffer(buffer);
      if (orbProgram) gl.deleteProgram(orbProgram);
      if (blitProgram) gl.deleteProgram(blitProgram);
      if (coronaProgram) gl.deleteProgram(coronaProgram);
      this.pipeline = null;
      this.context2d = this.effectContext;
    };

    const vertex = this.compile(gl.VERTEX_SHADER, ORB_DISC_VERTEX_SHADER);
    if (!vertex) return fallbackTo2d();

    coronaProgram = this.linkProgram(gl, vertex, CORONA_FRAGMENT_SHADER);
    blitProgram = this.linkProgram(gl, vertex, CORONA_BLIT_FRAGMENT_SHADER);
    orbProgram = this.linkProgram(gl, vertex, ORB_CORE_FRAGMENT_SHADER);
    gl.deleteShader(vertex);
    if (!coronaProgram || !blitProgram || !orbProgram) return fallbackTo2d();

    buffer = gl.createBuffer();
    if (!buffer) return fallbackTo2d();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, DISC_GEOMETRY, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const createLinearTexture = (
      wrap: number,
      size: number,
      pixels: Uint8Array<ArrayBuffer> | null,
    ) => {
      const texture = gl.createTexture();
      if (!texture) return null;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return texture;
    };

    gl.activeTexture(gl.TEXTURE0);
    // Precomputed 128x128 tileable RGBA8 noise texture (GL_LINEAR + GL_REPEAT).
    noiseTexture = createLinearTexture(
      gl.REPEAT,
      VOICE_ORB_NOISE_SIZE,
      getVoiceOrbNoiseTexturePixels(),
    );
    // Compact 128x128 POT premultiplied FBO for the low-frequency corona pass.
    coronaTexture = createLinearTexture(gl.CLAMP_TO_EDGE, CORONA_FBO_SIZE, null);
    coronaFbo = gl.createFramebuffer();
    if (!noiseTexture || !coronaTexture || !coronaFbo) return fallbackTo2d();
    gl.bindFramebuffer(gl.FRAMEBUFFER, coronaFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, coronaTexture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return fallbackTo2d();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Static GL state configured once.
    gl.clearColor(0, 0, 0, 0);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const coronaUniforms: CoronaUniforms = {
      discTransform: gl.getUniformLocation(coronaProgram, "u_discTransform"),
      noiseTex: gl.getUniformLocation(coronaProgram, "u_noiseTex"),
      coronaGeom: gl.getUniformLocation(coronaProgram, "u_coronaGeom"),
      coronaParams: gl.getUniformLocation(coronaProgram, "u_coronaParams"),
      coronaDeep: gl.getUniformLocation(coronaProgram, "u_coronaDeep"),
      coronaMid: gl.getUniformLocation(coronaProgram, "u_coronaMid"),
      subdued: gl.getUniformLocation(coronaProgram, "u_subdued"),
    };
    const setStellarMix = (program: WebGLProgram) => {
      gl.uniform4f(gl.getUniformLocation(program, "u_stellarMix"), 0.55, 0.24, 0.21, 0.75);
    };
    gl.useProgram(coronaProgram);
    setStellarMix(coronaProgram);
    gl.uniform1i(coronaUniforms.noiseTex, 0);

    const blitUniforms: BlitUniforms = {
      discTransform: gl.getUniformLocation(blitProgram, "u_discTransform"),
      coronaTex: gl.getUniformLocation(blitProgram, "u_coronaTex"),
      coronaOpacity: gl.getUniformLocation(blitProgram, "u_coronaOpacity"),
      topFade: gl.getUniformLocation(blitProgram, "u_topFade"),
    };
    gl.useProgram(blitProgram);
    gl.uniform1i(blitUniforms.coronaTex, 0);
    gl.uniform1f(blitUniforms.coronaOpacity, 1);

    const orbUniforms: OrbUniforms = {
      discTransform: gl.getUniformLocation(orbProgram, "u_discTransform"),
      invTwoRadius: gl.getUniformLocation(orbProgram, "u_invTwoRadius"),
      noiseTex: gl.getUniformLocation(orbProgram, "u_noiseTex"),
      time: gl.getUniformLocation(orbProgram, "u_time"),
      audio: gl.getUniformLocation(orbProgram, "u_audio"),
      cumulativeAudio: gl.getUniformLocation(orbProgram, "u_cumulativeAudio"),
      orbGeom: gl.getUniformLocation(orbProgram, "u_orbGeom"),
      orbAnim: gl.getUniformLocation(orbProgram, "u_orbAnim"),
      mainColor: gl.getUniformLocation(orbProgram, "u_mainColor"),
      lowColor: gl.getUniformLocation(orbProgram, "u_lowColor"),
      midColor: gl.getUniformLocation(orbProgram, "u_midColor"),
      highColor: gl.getUniformLocation(orbProgram, "u_highColor"),
      subdued: gl.getUniformLocation(orbProgram, "u_subdued"),
    };
    gl.useProgram(orbProgram);
    setStellarMix(orbProgram);
    gl.uniform1i(orbUniforms.noiseTex, 0);

    this.pipeline = {
      coronaProgram,
      blitProgram,
      orbProgram,
      coronaUniforms,
      blitUniforms,
      orbUniforms,
      noiseTexture,
      coronaTexture,
      coronaFbo,
    };
  }

  private compile(kind: number, source: string) {
    const shader = this.gl?.createShader(kind) ?? null;
    if (!shader || !this.gl) return null;
    this.gl.shaderSource(shader, source);
    this.gl.compileShader(shader);
    if (!this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS)) {
      this.gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  private renderFallback() {
    const context = this.context2d ?? this.effectContext;
    const { x, y, radius } = this.geometry;
    if (context !== this.effectContext) {
      context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    const gradient = context.createLinearGradient(
      x - radius * 0.7,
      y - radius,
      x + radius * 0.55,
      y + radius,
    );
    const a = this.analysis;
    const stop = (from: [number, number, number, number], to: [number, number, number, number]) => {
      const r = Math.round(lerp(from[0], to[0], a));
      const g = Math.round(lerp(from[1], to[1], a));
      const b = Math.round(lerp(from[2], to[2], a));
      const alpha = lerp(from[3], to[3], a).toFixed(3);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    };
    gradient.addColorStop(0, stop([155, 29, 114, 1], [31, 82, 112, 0.92]));
    gradient.addColorStop(0.5, stop([244, 114, 182, 0.98], [56, 128, 168, 0.9]));
    gradient.addColorStop(1, stop([255, 244, 250, 0.98], [184, 219, 237, 0.9]));
    context.fillStyle = gradient;
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
}
