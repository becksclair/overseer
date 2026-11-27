import { CODEX_FRAGMENT_SHADER, CODEX_VERTEX_SHADER } from "./voice-orb-shaders.ts";

/**
 * Voice orb visual ported from the Codex Desktop renderer shipped in this workspace.
 * Reference: src/webview/assets/app-initial-BTphDPeq.js (WebGL orb renderer).
 * This is an independent TypeScript adaptation; no upstream runtime code is imported.
 */

export type VoiceOrbPhase = "inactive" | "starting" | "active";
export type VoiceOrbActivity = "idle" | "listening" | "thinking" | "speaking";

export interface VoiceOrbState {
  phase: VoiceOrbPhase;
  activity: VoiceOrbActivity;
  audioLevel?: number;
  reduceMotion?: boolean;
  previewTimeMs?: number;
}

export interface VoiceOrbAudioBands {
  low: number;
  mid: number;
  high: number;
  overall: number;
}

const analyserBuffers = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();

export function readVoiceOrbBands(analyser: AnalyserNode | undefined): VoiceOrbAudioBands {
  if (!analyser) return { low: 0, mid: 0, high: 0, overall: 0 };
  let values = analyserBuffers.get(analyser);
  if (!values || values.length !== analyser.frequencyBinCount) {
    values = new Uint8Array(analyser.frequencyBinCount);
    analyserBuffers.set(analyser, values);
  }
  analyser.getByteFrequencyData(values);
  const average = (from: number, to: number) => {
    let total = 0;
    const end = Math.min(values.length, Math.max(from + 1, to));
    for (let index = from; index < end; index += 1) total += values[index] ?? 0;
    return total / Math.max(1, end - from) / 255;
  };
  const bin = (hz: number) =>
    Math.max(
      0,
      Math.min(values.length, Math.round((hz * analyser.fftSize) / analyser.context.sampleRate)),
    );
  const low = average(bin(40), bin(250));
  const mid = average(bin(250), bin(2_000));
  const high = average(bin(2_000), bin(8_000));
  return { low, mid, high, overall: Math.max(low, mid, high) };
}

const VERTEX_SHADER = CODEX_VERTEX_SHADER;
const FRAGMENT_SHADER = CODEX_FRAGMENT_SHADER;

const QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
const MAX_ORB_PIXEL_RATIO = 3;
const ORB_CANVAS_BLEED = 1.75;
const ORB_BORDER_COLOR = "rgba(219, 39, 119, 0.08)";
const ORB_SHADOW_COLOR = "rgba(219, 39, 119, 0.1)";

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

export class VoiceOrb {
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  private readonly effectCanvas: HTMLCanvasElement;
  private readonly effectContext: CanvasRenderingContext2D;
  private gl: WebGLRenderingContext | null;
  private context2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private uniforms = new Map<string, WebGLUniformLocation>();
  private frame: number | null = null;
  private lastTime = 0;
  private elapsed = 0.75;
  private state: Required<Omit<VoiceOrbState, "previewTimeMs">> & { previewTimeMs?: number } = {
    phase: "inactive",
    activity: "idle",
    audioLevel: 0,
    reduceMotion: false,
  };
  private audio = new Float32Array(4);
  private bands = new Float32Array(4);
  private cumulative = new Float32Array(4);
  private published: VoiceOrbAudioBands | null = null;
  private listen = 0;
  private think = 0;
  private speak = 0;
  private mic = 0;
  private output = 0;
  private hasState = false;
  private readonly geometry = { x: 0, y: 0, radius: 0 };

  constructor(options: { size?: number; label?: string } = {}) {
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
      premultipliedAlpha: false,
    });
    if (this.gl) this.initializeWebGl(this.gl);
    else this.context2d = this.canvas.getContext("2d");
  }

  setState(next: VoiceOrbState) {
    this.state = {
      phase: next.phase,
      activity: next.activity,
      audioLevel: next.audioLevel ?? 0,
      reduceMotion:
        next.reduceMotion ?? window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      ...(next.previewTimeMs === undefined ? {} : { previewTimeMs: next.previewTimeMs }),
    };
    this.element.dataset.phase = next.phase;
    this.element.dataset.activity = next.activity;
    if (!this.hasState) {
      const target = resolveVoiceOrbState(next.phase, next.activity);
      this.listen = target.listen;
      this.think = target.think;
      this.speak = target.speak;
      this.hasState = true;
    }
    if (this.state.reduceMotion || next.previewTimeMs !== undefined || next.phase === "inactive") {
      this.stop();
      const shaderTime =
        next.previewTimeMs !== undefined ? next.previewTimeMs / 1000 : this.elapsed;
      this.render(shaderTime, 0.016);
    } else if (this.frame === null) {
      const now = performance.now() / 1000;
      this.render(this.elapsed, 0.016);
      this.lastTime = now;
      this.frame = requestAnimationFrame(this.renderFrame);
    }
  }

  setAudioBands(levels: VoiceOrbAudioBands | null) {
    this.published = levels;
  }
  mount(parent: ParentNode) {
    parent.appendChild(this.element);
    return this;
  }
  dispose() {
    this.stop();
    this.element.remove();
  }

  private stop() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
  private renderFrame = (nowMs: number) => {
    this.frame = null;
    const now = nowMs / 1000;
    const delta = Math.max(0, Math.min(0.05, now - this.lastTime));
    const speed = this.state.activity === "idle" && this.state.phase === "active" ? 0.62 : 1;
    this.elapsed += delta * speed;
    this.render(this.elapsed, delta);
    this.lastTime = now;
    if (
      !this.state.reduceMotion &&
      this.state.previewTimeMs === undefined &&
      this.state.phase !== "inactive"
    )
      this.frame = requestAnimationFrame(this.renderFrame);
  };

  private render(time: number, delta: number) {
    this.resize();
    this.updateState(delta);
    this.updateAudio(delta, time);
    this.updateGeometry(time);
    this.renderEffect();
    if (!this.gl || !this.program) return this.renderFallback();
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    this.uniform1("u_time", time);
    this.uniform1("u_micLevel", this.mic);
    this.uniform1("u_outputLevel", this.output);
    this.uniform1("u_stateListen", this.listen);
    this.uniform1("u_stateThink", this.think);
    this.uniform1("u_stateSpeak", this.speak);
    gl.uniform2f(this.uniforms.get("u_resolution")!, this.canvas.width, this.canvas.height);
    gl.uniform4fv(this.uniforms.get("u_audio")!, this.audio);
    gl.uniform4fv(this.uniforms.get("u_cumulativeAudio")!, this.cumulative);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private updateState(delta: number) {
    const target = resolveVoiceOrbState(this.state.phase, this.state.activity);
    const blend =
      this.state.reduceMotion || this.state.previewTimeMs !== undefined
        ? 1
        : 1 - Math.exp(-delta / 0.28);
    this.listen += (target.listen - this.listen) * blend;
    this.think += (target.think - this.think) * blend;
    this.speak += (target.speak - this.speak) * blend;
    if (this.state.phase === "starting") this.think = Math.max(this.think, 0.6);
  }

  private updateAudio(delta: number, time: number) {
    const bands = this.bands;
    if (this.published) {
      bands[0] = this.published.low;
      bands[1] = this.published.mid;
      bands[2] = this.published.high;
      bands[3] = this.published.overall;
      const frameScale = delta * 60;
      const blend = 1 - Math.exp(-delta / 2);
      for (let index = 0; index < 4; index++) {
        const level = bands[index]! * frameScale;
        this.audio[index] = this.audio[index]! + (level - this.audio[index]!) * blend;
        this.cumulative[index] = this.cumulative[index]! + bands[index]! * frameScale * 40 * blend;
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
    const ratio = Math.min(devicePixelRatio || 1, MAX_ORB_PIXEL_RATIO);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    if (this.effectCanvas.width !== width) this.effectCanvas.width = width;
    if (this.effectCanvas.height !== height) this.effectCanvas.height = height;
  }

  private updateGeometry(time: number) {
    const width = this.effectCanvas.width;
    const height = this.effectCanvas.height;
    const resolution = Math.min(width, height);
    const stateAmount = Math.max(this.listen, this.think, this.speak);
    const entry = smoothstep(0, 0.9, stateAmount);
    const maxDrawableRadius =
      Math.min(0.36, Math.min(0.5, (0.5 * width) / height) - 0.16) / ORB_CANVAS_BLEED;
    const baseRadius = maxDrawableRadius * (0.88 + (0.94 - 0.88) * this.think);
    const outputEnergy = smoothstep(0.04, 0.46, this.output);
    const breath = Math.sin(time * Math.PI * 0.34) * 0.5 + 0.5;
    const restingBreath =
      (1 - this.think) * (1 - outputEnergy) * breath * maxDrawableRadius * 0.028;
    const radius = Math.min(
      maxDrawableRadius,
      baseRadius * (0.82 + (1 - 0.82) * entry) +
        outputEnergy * maxDrawableRadius * 0.12 +
        restingBreath,
    );
    this.geometry.x = width * (0.5 + (Math.sin(time * 0.43) * 0.0028) / ORB_CANVAS_BLEED);
    this.geometry.y = height * (0.5 - (Math.sin(time * 0.36 + 1.7) * 0.0035) / ORB_CANVAS_BLEED);
    this.geometry.radius = radius * resolution;
  }

  private renderEffect() {
    const context = this.effectContext;
    const width = this.effectCanvas.width;
    const height = this.effectCanvas.height;
    const pixelRatio = Math.min(devicePixelRatio || 1, MAX_ORB_PIXEL_RATIO);

    context.clearRect(0, 0, width, height);
    context.save();
    context.fillStyle = ORB_BORDER_COLOR;
    context.shadowColor = ORB_SHADOW_COLOR;
    context.shadowBlur = 10 * pixelRatio;
    context.shadowOffsetY = 0;
    context.beginPath();
    context.arc(this.geometry.x, this.geometry.y, this.geometry.radius, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }

  private initializeWebGl(gl: WebGLRenderingContext) {
    const vertex = this.compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = this.compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) {
      this.gl = null;
      this.context2d = this.effectContext;
      return;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.gl = null;
      this.context2d = this.effectContext;
      return;
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW);
    gl.useProgram(program);
    const position = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    // Single full-screen pass writes straight (non-premultiplied) RGBA directly.
    this.program = program;
    for (const name of [
      "u_resolution",
      "u_time",
      "u_audio",
      "u_cumulativeAudio",
      "u_micLevel",
      "u_outputLevel",
      "u_stateListen",
      "u_stateThink",
      "u_stateSpeak",
    ]) {
      const location = gl.getUniformLocation(program, name);
      if (location) this.uniforms.set(name, location);
    }
  }

  private compile(kind: number, source: string) {
    const shader = this.gl?.createShader(kind) ?? null;
    if (!shader || !this.gl) return null;
    this.gl.shaderSource(shader, source);
    this.gl.compileShader(shader);
    return this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS) ? shader : null;
  }

  private uniform1(name: string, value: number) {
    this.gl!.uniform1f(this.uniforms.get(name)!, value);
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
    gradient.addColorStop(0, "rgba(155, 29, 114, 1)");
    gradient.addColorStop(0.48, "rgba(244, 114, 182, 0.98)");
    gradient.addColorStop(1, "rgba(255, 244, 250, 0.98)");
    context.fillStyle = gradient;
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
}
