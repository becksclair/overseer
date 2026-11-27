import { afterEach, describe, expect, test } from "bun:test";
import { VoiceOrb } from "./voice-orb.ts";
import { CODEX_FRAGMENT_SHADER } from "./voice-orb-shaders.ts";

type FrameCallback = (timeMs: number) => void;

class FakeStyle {
  readonly values = new Map<string, string>();

  setProperty(name: string, value: string) {
    this.values.set(name, value);
  }
}

class FakeElement {
  className = "";
  parentNode: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style = new FakeStyle();
  readonly attributes = new Map<string, string>();
  removed = false;

  append(...nodes: unknown[]) {
    for (const node of nodes) {
      if (node instanceof FakeElement) this.appendChild(node);
    }
  }

  appendChild(node: FakeElement) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeElement) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  remove() {
    this.parentNode?.removeChild(this);
    this.removed = true;
  }

  after(node: FakeElement) {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    node.parentNode?.removeChild(node);
    node.parentNode = this.parentNode;
    this.parentNode.children.splice(index + 1, 0, node);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}

class FakeGradient {
  readonly stops: Array<{ offset: number; color: string }> = [];

  addColorStop(offset: number, color: string) {
    this.stops.push({ offset, color });
  }
}

class FakeCanvas2d {
  readonly calls: string[] = [];
  fillStyle: unknown = null;
  shadowColor = "";
  shadowBlur = 0;
  shadowOffsetY = 0;

  clearRect() {
    this.calls.push("clearRect");
  }

  save() {
    this.calls.push("save");
  }

  restore() {
    this.calls.push("restore");
  }

  beginPath() {
    this.calls.push("beginPath");
  }

  arc() {
    this.calls.push("arc");
  }

  fill() {
    this.calls.push("fill");
  }

  createLinearGradient() {
    this.calls.push("createLinearGradient");
    return new FakeGradient();
  }
}

class FakeWebGl {
  readonly VERTEX_SHADER = 1;
  readonly FRAGMENT_SHADER = 2;
  readonly COMPILE_STATUS = 3;
  readonly LINK_STATUS = 4;
  readonly ARRAY_BUFFER = 5;
  readonly STATIC_DRAW = 6;
  readonly FLOAT = 7;
  readonly BLEND = 8;
  readonly SRC_ALPHA = 9;
  readonly ONE_MINUS_SRC_ALPHA = 10;
  readonly TRIANGLES = 11;
  readonly COLOR_BUFFER_BIT = 12;
  readonly calls: Array<{ name: string; values: unknown[] }> = [];

  constructor(
    private readonly compileSucceeds = true,
    private readonly linkSucceeds = true,
  ) {}

  createShader(kind: number) {
    this.calls.push({ name: "createShader", values: [kind] });
    return { kind };
  }

  shaderSource(shader: unknown, source: string) {
    this.calls.push({ name: "shaderSource", values: [shader, source] });
  }

  compileShader(shader: unknown) {
    this.calls.push({ name: "compileShader", values: [shader] });
  }

  getShaderParameter(_shader: unknown, parameter: number) {
    return parameter === this.COMPILE_STATUS && this.compileSucceeds;
  }

  createProgram() {
    this.calls.push({ name: "createProgram", values: [] });
    return {};
  }

  attachShader(program: unknown, shader: unknown) {
    this.calls.push({ name: "attachShader", values: [program, shader] });
  }

  linkProgram(program: unknown) {
    this.calls.push({ name: "linkProgram", values: [program] });
  }

  getProgramParameter(_program: unknown, parameter: number) {
    return parameter === this.LINK_STATUS && this.linkSucceeds;
  }

  createBuffer() {
    this.calls.push({ name: "createBuffer", values: [] });
    return {};
  }

  bindBuffer(target: number, buffer: unknown) {
    this.calls.push({ name: "bindBuffer", values: [target, buffer] });
  }

  bufferData(target: number, data: unknown, usage: number) {
    this.calls.push({ name: "bufferData", values: [target, data, usage] });
  }

  useProgram(program: unknown) {
    this.calls.push({ name: "useProgram", values: [program] });
  }

  getAttribLocation(_program: unknown, name: string) {
    this.calls.push({ name: "getAttribLocation", values: [name] });
    return 0;
  }

  enableVertexAttribArray(index: number) {
    this.calls.push({ name: "enableVertexAttribArray", values: [index] });
  }

  vertexAttribPointer(...values: unknown[]) {
    this.calls.push({ name: "vertexAttribPointer", values });
  }

  enable(capability: number) {
    this.calls.push({ name: "enable", values: [capability] });
  }

  blendFunc(source: number, destination: number) {
    this.calls.push({ name: "blendFunc", values: [source, destination] });
  }

  getUniformLocation(_program: unknown, name: string) {
    return { name };
  }

  clearColor(...values: number[]) {
    this.calls.push({ name: "clearColor", values });
  }

  clear(mask: number) {
    this.calls.push({ name: "clear", values: [mask] });
  }

  viewport(...values: number[]) {
    this.calls.push({ name: "viewport", values });
  }

  uniform1f(location: unknown, value: number) {
    this.calls.push({ name: "uniform1f", values: [location, value] });
  }

  uniform2f(location: unknown, first: number, second: number) {
    this.calls.push({ name: "uniform2f", values: [location, first, second] });
  }

  uniform4fv(location: unknown, values: Float32Array) {
    this.calls.push({ name: "uniform4fv", values: [location, [...values]] });
  }

  drawArrays(...values: number[]) {
    this.calls.push({ name: "drawArrays", values });
  }
}

class FakeCanvas extends FakeElement {
  width = 0;
  height = 0;
  clientWidth = 240;
  clientHeight = 240;
  readonly contextKinds: string[] = [];
  readonly context2d = new FakeCanvas2d();
  private boundContextKind: string | null = null;

  constructor(readonly webgl: FakeWebGl | null) {
    super();
  }

  getContext(kind: string) {
    this.contextKinds.push(kind);
    if (this.boundContextKind && this.boundContextKind !== kind) return null;
    if (kind === "webgl") {
      if (this.webgl) this.boundContextKind = "webgl";
      return this.webgl;
    }
    if (kind === "2d") {
      this.boundContextKind = "2d";
      return this.context2d;
    }
    return null;
  }
}

function uniform1fValue(webgl: FakeWebGl, uniformName: string): number {
  const call = webgl.calls.find(
    ({ name, values }) =>
      name === "uniform1f" && (values[0] as { name?: string })?.name === uniformName,
  );
  if (!call) throw new Error(`Missing ${uniformName} uniform`);
  return call.values[1] as number;
}

function uniform4fvValue(webgl: FakeWebGl, uniformName: string): number[] {
  const call = webgl.calls.find(
    ({ name, values }) =>
      name === "uniform4fv" && (values[0] as { name?: string })?.name === uniformName,
  );
  if (!call) throw new Error(`Missing ${uniformName} uniform`);
  return call.values[1] as number[];
}

const runtime = globalThis as unknown as Record<string, unknown>;
const originalGlobals = new Map<string, unknown>();
const installedGlobalNames = [
  "document",
  "window",
  "devicePixelRatio",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

function installDomHarness(options: { webgl?: FakeWebGl | null; reduceMotion?: boolean } = {}) {
  const pending = new Map<number, FrameCallback>();
  const cancelled: number[] = [];
  const createdCanvases: FakeCanvas[] = [];
  let nextFrameId = 1;

  for (const name of installedGlobalNames) originalGlobals.set(name, runtime[name]);
  runtime.document = {
    createElement(tagName: string) {
      if (tagName === "canvas") {
        const canvas = new FakeCanvas(options.webgl ?? new FakeWebGl());
        createdCanvases.push(canvas);
        return canvas;
      }
      return new FakeElement();
    },
  };
  runtime.window = { matchMedia: () => ({ matches: options.reduceMotion ?? false }) };
  runtime.devicePixelRatio = 1;
  runtime.requestAnimationFrame = (callback: FrameCallback) => {
    const id = nextFrameId++;
    pending.set(id, callback);
    return id;
  };
  runtime.cancelAnimationFrame = (id: number) => {
    cancelled.push(id);
    pending.delete(id);
  };

  return {
    root: new FakeElement(),
    createdCanvases,
    cancelled,
    pending,
    flush(nowMs: number) {
      const first = pending.entries().next().value as [number, FrameCallback] | undefined;
      if (!first) return;
      pending.delete(first[0]);
      first[1](nowMs);
    },
  };
}

function restoreDomHarness() {
  for (const name of installedGlobalNames) {
    const value = originalGlobals.get(name);
    if (value === undefined) delete runtime[name];
    else runtime[name] = value;
  }
  originalGlobals.clear();
}

afterEach(restoreDomHarness);

describe("VoiceOrb", () => {
  test("constructs, mounts, updates, and disposes its shared element", () => {
    const harness = installDomHarness();
    const orb = new VoiceOrb({ size: 128, label: "Assistant activity" });
    const element = orb.element as unknown as FakeElement;

    expect(orb.element.className).toBe("voice-orb");
    expect(element.style.values.get("--voice-orb-size")).toBe("128px");
    expect(orb.canvas.getAttribute("role")).toBe("img");
    expect(orb.canvas.getAttribute("aria-label")).toBe("Assistant activity");
    expect(orb.mount(harness.root as unknown as ParentNode)).toBe(orb);
    expect(harness.root.children).toEqual([element]);

    orb.setState({ phase: "active", activity: "listening" });
    expect(orb.element.dataset).toEqual({ phase: "active", activity: "listening" });
    expect(harness.pending.size).toBe(1);

    orb.dispose();
    expect(element.removed).toBe(true);
    expect(harness.root.children).toHaveLength(0);
    expect(harness.cancelled).toEqual([1]);
    expect(harness.pending.size).toBe(0);
  });

  test("schedules one active animation and cancels it for reduce motion and inactive states", () => {
    const harness = installDomHarness();
    const orb = new VoiceOrb();

    orb.setState({ phase: "active", activity: "thinking" });
    expect(harness.pending.size).toBe(1);
    orb.setState({ phase: "active", activity: "speaking" });
    expect(harness.pending.size).toBe(1);

    harness.flush(1000);
    expect(harness.pending.size).toBe(1);

    orb.setState({ phase: "active", activity: "speaking", reduceMotion: true });
    expect(harness.pending.size).toBe(0);
    expect(harness.cancelled).toHaveLength(1);

    orb.setState({ phase: "active", activity: "speaking", reduceMotion: false });
    const freshAnimationId = [...harness.pending.keys()][0]!;
    expect(freshAnimationId).toBeDefined();
    expect(harness.pending.size).toBe(1);

    orb.setState({ phase: "inactive", activity: "idle" });
    expect(harness.pending.size).toBe(0);
    expect(harness.cancelled).toContain(freshAnimationId);
  });

  test("renders a deterministic preview at the requested time", () => {
    const harness = installDomHarness();
    const firstOrb = new VoiceOrb();
    const secondOrb = new VoiceOrb();

    firstOrb.setState({ phase: "active", activity: "speaking", previewTimeMs: 750 });
    secondOrb.setState({ phase: "active", activity: "speaking", previewTimeMs: 750 });

    expect(harness.pending.size).toBe(0);
    const firstWebgl = harness.createdCanvases[1]!.webgl!;
    const secondWebgl = harness.createdCanvases[3]!.webgl!;
    expect(firstWebgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(1);
    expect(uniform1fValue(firstWebgl, "u_time")).toBe(0.75);
    expect(uniform1fValue(secondWebgl, "u_time")).toBe(0.75);
    expect(uniform4fvValue(firstWebgl, "u_audio")).toEqual(uniform4fvValue(secondWebgl, "u_audio"));
    expect(uniform4fvValue(firstWebgl, "u_cumulativeAudio")).toEqual(
      uniform4fvValue(secondWebgl, "u_cumulativeAudio"),
    );
  });

  test("honors the system reduce-motion preference without scheduling animation", () => {
    const harness = installDomHarness({ reduceMotion: true });
    const orb = new VoiceOrb();

    orb.setState({ phase: "active", activity: "speaking" });

    expect(harness.pending.size).toBe(0);
  });

  test("initializes WebGL and publishes audio/state uniforms during rendering", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();

    orb.setAudioBands({ low: 0.2, mid: 0.4, high: 0.6, overall: 0.8 });
    orb.setState({ phase: "active", activity: "speaking", previewTimeMs: 750 });

    expect(harness.createdCanvases[1]?.contextKinds).toEqual(["webgl"]);
    expect(webgl.calls.some(({ name }) => name === "linkProgram")).toBe(true);
    expect(webgl.calls.some(({ name }) => name === "drawArrays")).toBe(true);
    expect(uniform1fValue(webgl, "u_time")).toBe(0.75);
    expect(uniform1fValue(webgl, "u_stateSpeak")).toBe(1);
    expect(uniform4fvValue(webgl, "u_audio")).toEqual([
      0.0015298724174499512, 0.0030597448348999023, 0.0045896172523498535, 0.006119489669799805,
    ]);
    expect(uniform4fvValue(webgl, "u_cumulativeAudio")).toEqual([
      0.06119489669799805, 0.1223897933959961, 0.18358469009399414, 0.2447795867919922,
    ]);
  });

  test("falls back to 2D on the effect canvas when WebGL shader initialization fails", () => {
    const failedWebgl = new FakeWebGl(false);
    const harness = installDomHarness({ webgl: failedWebgl });
    const orb = new VoiceOrb();

    expect(harness.createdCanvases[1]?.contextKinds).toEqual(["webgl"]);
    orb.setState({ phase: "active", activity: "listening", previewTimeMs: 500 });

    const effectCanvas = harness.createdCanvases[0]!;
    expect(effectCanvas.context2d.calls).toContain("createLinearGradient");
    expect(effectCanvas.context2d.calls).toContain("arc");
    expect(effectCanvas.context2d.calls).toContain("fill");
  });

  test("advances standby idle time more slowly than active voice states", () => {
    const idleWebgl = new FakeWebGl();
    const idleHarness = installDomHarness({ webgl: idleWebgl });
    const idleOrb = new VoiceOrb();
    idleOrb.setState({ phase: "active", activity: "idle" });
    idleWebgl.calls.length = 0;
    const baseMs = performance.now();
    idleHarness.flush(baseMs + 50);
    const idleTime = uniform1fValue(idleWebgl, "u_time");
    restoreDomHarness();

    const speakWebgl = new FakeWebGl();
    const speakHarness = installDomHarness({ webgl: speakWebgl });
    const speakOrb = new VoiceOrb();
    speakOrb.setState({ phase: "active", activity: "speaking" });
    speakWebgl.calls.length = 0;
    const speakBaseMs = performance.now();
    speakHarness.flush(speakBaseMs + 50);
    const speakTime = uniform1fValue(speakWebgl, "u_time");

    expect(idleTime).toBeGreaterThan(0.75);
    expect(idleTime - 0.75).toBeLessThan((speakTime - 0.75) * 0.75);
  });

  test("guards pow(0, y) and avoids sin-based lattice hashing in the fragment shader", () => {
    expect(CODEX_FRAGMENT_SHADER).toContain("float safePow(");
    const nonHelperPowCalls = CODEX_FRAGMENT_SHADER.replace(
      /pow\(max\(base,[^)]+\), exponent\)/,
      "",
    );
    expect(nonHelperPowCalls).not.toMatch(/\bpow\(/);
    expect(CODEX_FRAGMENT_SHADER).not.toContain("43758.5453");
  });
});
