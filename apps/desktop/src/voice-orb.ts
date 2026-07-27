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

const VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision highp float;
varying vec2 v_uv;
uniform vec2 u_resolution;
uniform float u_time;
uniform vec4 u_audio;
uniform vec4 u_cumulativeAudio;
uniform float u_micLevel;
uniform float u_outputLevel;
uniform float u_stateListen;
uniform float u_stateThink;
uniform float u_stateSpeak;

#define PI 3.14159265359

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0)), f.x), f.y);
}

float fbm(vec2 p) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 5; i++) {
    value += amplitude * noise(p);
    p = p * 2.02 + vec2(13.1, 7.7);
    amplitude *= 0.5;
  }
  return value;
}

vec3 linearBurn(vec3 base, vec3 blend, float opacity) {
  return mix(base, max(base + blend - 1.0, 0.0), opacity);
}

void main() {
  vec2 st = v_uv - 0.5;
  st.x *= u_resolution.x / u_resolution.y;
  float sound = max(max(u_audio.x, u_audio.y), max(u_audio.z, u_audio.w));
  float stateAmount = max(u_stateListen, max(u_stateThink, u_stateSpeak));
  float audioEnergy = smoothstep(0.08, 0.72, max(sound, u_micLevel));
  float outputEnergy = smoothstep(0.04, 0.46, u_outputLevel);
  float breath = sin(u_time * PI * 0.34) * 0.5 + 0.5;
  float maxRadius = min(0.36, min(0.5, 0.5 * u_resolution.x / u_resolution.y) - 0.16);
  float radius = mix(maxRadius * 0.88, maxRadius * 0.94, u_stateThink);
  radius *= mix(0.82, 1.0, smoothstep(0.0, 0.9, stateAmount));
  radius += outputEnergy * maxRadius * 0.12;
  radius += (1.0 - u_stateThink) * (1.0 - outputEnergy) * breath * maxRadius * 0.01;
  radius = min(maxRadius, radius);

  vec2 lifted = st - vec2(sin(u_time * 0.43) * 0.0028, sin(u_time * 0.36 + 1.7) * 0.0035);
  float edgeWidth = max(1.25 / min(u_resolution.x, u_resolution.y), 0.0014);
  float distanceToOrb = length(lifted) - radius;
  if (distanceToOrb > edgeWidth) discard;
  float edge = 1.0 - smoothstep(-edgeWidth, edgeWidth, distanceToOrb);

  vec2 uv = lifted / (2.0 * radius) + 0.5;
  float energyScale = 1.0 + audioEnergy * 0.22;
  float time = u_time * 0.34;
  vec2 warp = vec2(
    fbm(uv * 3.1 + vec2(time * 0.19, u_cumulativeAudio.x * 0.085)),
    fbm(uv * 3.4 + vec2(u_cumulativeAudio.y * 0.075, -time * 0.17))
  ) - 0.5;
  uv += warp * (0.18 + audioEnergy * 0.04);
  uv.y += sin(uv.x * 5.4 + u_cumulativeAudio.w * 0.19) * audioEnergy * 0.016;
  uv.y = 1.0 - uv.y;
  float angle = -0.16;
  uv = mat2(cos(angle), -sin(angle), sin(angle), cos(angle)) * (uv - 0.5) + 0.5;

  vec2 q = vec2(fbm(uv * 0.625 + time * 0.075), fbm(uv * 0.625 - time * 0.064));
  vec2 r = vec2(fbm(uv * 1.25 + q + vec2(0.3, 9.2) + u_cumulativeAudio.y * 0.035),
    fbm(uv * 1.25 + q + vec2(8.3, 0.8) + u_cumulativeAudio.z * 0.027));
  float fullFbm = pow(clamp((fbm(uv * 1.25 + r - q) * 2.3 + 0.5) * 0.5, 0.0, 1.0), 0.55);

  vec3 mainColor = mix(vec3(0.94, 0.965, 1.0), vec3(1.0, 0.99, 0.96), u_micLevel);
  vec3 lowColor = vec3(0.36, 0.34, 0.96);
  vec3 midColor = mix(vec3(0.57, 0.64, 1.0), vec3(0.96, 0.92, 1.0), u_micLevel);
  vec3 highColor = vec3(1.0, 0.99, 0.97);
  float lowField = smoothstep(0.24, 0.76, fbm(uv * 2.0 + vec2(fullFbm * 1.2, time * 0.5)));
  float midField = smoothstep(0.18, 0.82, fbm(uv * 4.0 + vec2(293.0, time + u_cumulativeAudio.y * 0.5)));
  float highField = smoothstep(0.3, 0.8, fbm(uv * 6.0 + vec2(153.0, time * 1.2)));
  vec3 color = linearBurn(mainColor, lowColor, (1.0 - lowField) * energyScale);
  color = linearBurn(color, mix(mainColor, midColor, 1.0 - midField), lowField);
  color = mix(color, mix(mainColor, highColor, 1.0 - highField), lowField * midField);
  color = mix(color, highColor, smoothstep(0.58, 0.9, fbm(uv * 12.0 + r * 0.4)) * (0.035 + audioEnergy * 0.025));
  gl_FragColor = vec4(color, edge * smoothstep(0.0, 0.18, stateAmount + 0.3));
}`;

const QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);

export function resolveVoiceOrbState(phase: VoiceOrbPhase, activity: VoiceOrbActivity) {
  if (phase === "inactive") return { listen: 0, think: 0, speak: 0 };
  if (phase === "starting" || activity === "thinking") return { listen: 0, think: 1, speak: 0 };
  if (activity === "speaking") return { listen: 0, think: 0, speak: 1 };
  return { listen: 1, think: 0, speak: 0 };
}

function syntheticBands(
  target: Float32Array<ArrayBuffer>,
  activity: VoiceOrbActivity,
  level: number,
  time: number,
) {
  const activityScale = activity === "speaking" ? 1 : activity === "listening" ? 0.72 : 0.28;
  const amount = Math.max(0, Math.min(1, level || activityScale));
  target[0] = amount * (0.56 + Math.sin(time * 2.1) * 0.14);
  target[1] = amount * (0.48 + Math.sin(time * 2.9 + 1.3) * 0.16);
  target[2] = amount * (0.38 + Math.sin(time * 4.2 + 2.1) * 0.12);
  target[3] = amount * (0.62 + Math.sin(time * 1.7 + 0.4) * 0.1);
  return target;
}

export class VoiceOrb {
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null;
  private context2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private uniforms = new Map<string, WebGLUniformLocation>();
  private frame: number | null = null;
  private lastTime = 0;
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

  constructor(options: { size?: number; label?: string } = {}) {
    this.element = document.createElement("div");
    this.element.className = "voice-orb";
    this.element.style.setProperty("--voice-orb-size", `${options.size ?? 240}px`);
    this.canvas = document.createElement("canvas");
    this.canvas.className = "voice-orb__canvas";
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute("aria-label", options.label ?? "Voice activity");
    this.element.append(this.canvas);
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
    if (this.state.reduceMotion || next.previewTimeMs !== undefined || next.phase === "inactive") {
      this.stop();
      this.render((next.previewTimeMs ?? performance.now()) / 1000, 0.016);
    } else if (this.frame === null) {
      this.lastTime = performance.now() / 1000;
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
    this.render(now, Math.max(0, Math.min(0.05, now - this.lastTime)));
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
    if (!this.gl || !this.program) return this.renderFallback(time);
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
    } else syntheticBands(bands, this.state.activity, this.state.audioLevel, time);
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
    const ratio = Math.min(devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  private initializeWebGl(gl: WebGLRenderingContext) {
    const vertex = this.compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = this.compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) {
      this.gl = null;
      this.context2d = this.canvas.getContext("2d");
      return;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.gl = null;
      this.context2d = this.canvas.getContext("2d");
      return;
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW);
    gl.useProgram(program);
    const position = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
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

  private renderFallback(time: number) {
    const context = this.context2d;
    if (!context) return;
    const radius = Math.min(this.canvas.width, this.canvas.height) * 0.29;
    const x = this.canvas.width / 2;
    const y = this.canvas.height / 2 + Math.sin(time * 0.36) * 1.5;
    context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const gradient = context.createLinearGradient(
      x - radius * 0.7,
      y - radius,
      x + radius * 0.55,
      y + radius,
    );
    gradient.addColorStop(0, "rgba(1, 129, 254, 1)");
    gradient.addColorStop(0.46, "rgba(164, 239, 255, 0.98)");
    gradient.addColorStop(1, "rgba(255, 253, 239, 0.98)");
    context.fillStyle = gradient;
    context.beginPath();
    context.arc(x, y, radius * (1 + this.output * 0.12), 0, Math.PI * 2);
    context.fill();
  }
}
