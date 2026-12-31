import { afterEach, describe, expect, test } from "bun:test";
import { VoiceOrb, computeCoronaTopFade, getVoiceOrbNoiseTexturePixels } from "./voice-orb.ts";
import {
  CORONA_BLIT_FRAGMENT_SHADER,
  CORONA_FRAGMENT_SHADER,
  ORB_CORE_FRAGMENT_SHADER,
  VOICE_ORB_NOISE_SIZE,
} from "./voice-orb-shaders.ts";

type FrameCallback = (timeMs: number) => void;
type EventListenerFn = (event: { preventDefault(): void }) => void;

class FakeStyle {
  display = "";
  readonly values = new Map<string, string>();

  setProperty(name: string, value: string) {
    this.values.set(name, value);
  }
}

class FakeElement {
  className = "";
  hidden = false;
  parentNode: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style = new FakeStyle();
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, EventListenerFn[]>();
  removed = false;

  get isConnected() {
    return this.parentNode !== null;
  }

  addEventListener(type: string, listener: EventListenerFn) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string) {
    let prevented = false;
    const event = {
      preventDefault() {
        prevented = true;
      },
    };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return prevented;
  }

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
  readonly ONE = 9;
  readonly SRC_ALPHA = 10;
  readonly ONE_MINUS_SRC_ALPHA = 11;
  readonly TRIANGLES = 12;
  readonly COLOR_BUFFER_BIT = 13;
  readonly TEXTURE0 = 14;
  readonly TEXTURE_2D = 15;
  readonly TEXTURE_MIN_FILTER = 16;
  readonly TEXTURE_MAG_FILTER = 17;
  readonly TEXTURE_WRAP_S = 18;
  readonly TEXTURE_WRAP_T = 19;
  readonly LINEAR = 20;
  readonly REPEAT = 21;
  readonly CLAMP_TO_EDGE = 22;
  readonly RGBA = 23;
  readonly UNSIGNED_BYTE = 24;
  readonly FRAMEBUFFER = 25;
  readonly COLOR_ATTACHMENT0 = 26;
  readonly FRAMEBUFFER_COMPLETE = 27;
  readonly calls: Array<{ name: string; values: unknown[] }> = [];

  constructor(
    private readonly compileSucceeds = true,
    private readonly linkSucceeds = true,
    private readonly fboComplete = true,
  ) {}

  createShader(kind: number) {
    this.calls.push({ name: "createShader", values: [kind] });
    return { kind };
  }

  deleteShader(shader: unknown) {
    this.calls.push({ name: "deleteShader", values: [shader] });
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

  deleteProgram(program: unknown) {
    this.calls.push({ name: "deleteProgram", values: [program] });
  }

  attachShader(program: unknown, shader: unknown) {
    this.calls.push({ name: "attachShader", values: [program, shader] });
  }

  bindAttribLocation(program: unknown, index: number, name: string) {
    this.calls.push({ name: "bindAttribLocation", values: [program, index, name] });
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

  deleteBuffer(buffer: unknown) {
    this.calls.push({ name: "deleteBuffer", values: [buffer] });
  }

  bindBuffer(target: number, buffer: unknown) {
    this.calls.push({ name: "bindBuffer", values: [target, buffer] });
  }

  bufferData(target: number, data: unknown, usage: number) {
    this.calls.push({ name: "bufferData", values: [target, data, usage] });
  }

  createTexture() {
    this.calls.push({ name: "createTexture", values: [] });
    return {};
  }

  deleteTexture(texture: unknown) {
    this.calls.push({ name: "deleteTexture", values: [texture] });
  }

  activeTexture(texture: number) {
    this.calls.push({ name: "activeTexture", values: [texture] });
  }

  bindTexture(target: number, texture: unknown) {
    this.calls.push({ name: "bindTexture", values: [target, texture] });
  }

  texParameteri(target: number, pname: number, param: number) {
    this.calls.push({ name: "texParameteri", values: [target, pname, param] });
  }

  texImage2D(...values: unknown[]) {
    this.calls.push({ name: "texImage2D", values });
  }

  createFramebuffer() {
    this.calls.push({ name: "createFramebuffer", values: [] });
    return {};
  }

  deleteFramebuffer(framebuffer: unknown) {
    this.calls.push({ name: "deleteFramebuffer", values: [framebuffer] });
  }

  bindFramebuffer(target: number, framebuffer: unknown) {
    this.calls.push({ name: "bindFramebuffer", values: [target, framebuffer] });
  }

  framebufferTexture2D(...values: unknown[]) {
    this.calls.push({ name: "framebufferTexture2D", values });
  }

  checkFramebufferStatus(_target: number) {
    return this.fboComplete ? this.FRAMEBUFFER_COMPLETE : 0;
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

  disable(capability: number) {
    this.calls.push({ name: "disable", values: [capability] });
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

  uniform1i(location: unknown, value: number) {
    this.calls.push({ name: "uniform1i", values: [location, value] });
  }

  uniform1f(location: unknown, value: number) {
    this.calls.push({ name: "uniform1f", values: [location, value] });
  }

  uniform2f(location: unknown, first: number, second: number) {
    this.calls.push({ name: "uniform2f", values: [location, first, second] });
  }

  uniform3f(location: unknown, first: number, second: number, third: number) {
    this.calls.push({ name: "uniform3f", values: [location, first, second, third] });
  }

  uniform4f(location: unknown, first: number, second: number, third: number, fourth: number) {
    this.calls.push({ name: "uniform4f", values: [location, first, second, third, fourth] });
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

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  static rejectDevicePixelBox = false;
  observed: unknown[] = [];
  observedOptions: Array<ResizeObserverOptions | undefined> = [];
  disconnected = false;

  constructor(private readonly callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }

  observe(target: unknown, options?: ResizeObserverOptions) {
    if (FakeResizeObserver.rejectDevicePixelBox && options?.box === "device-pixel-content-box") {
      throw new TypeError("device-pixel-content-box unsupported");
    }
    this.disconnected = false;
    this.observed.push(target);
    this.observedOptions.push(options);
  }

  disconnect() {
    this.disconnected = true;
    this.observed = [];
    this.observedOptions = [];
  }

  trigger() {
    if (!this.disconnected) this.callback();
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

function uniform4fValue(webgl: FakeWebGl, uniformName: string): number[] {
  const call = webgl.calls.find(
    ({ name, values }) =>
      name === "uniform4f" && (values[0] as { name?: string })?.name === uniformName,
  );
  if (!call) throw new Error(`Missing ${uniformName} uniform`);
  return call.values.slice(1) as number[];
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
  "setTimeout",
  "clearTimeout",
  "performance",
  "ResizeObserver",
  "getComputedStyle",
] as const;

function installDomHarness(
  options: {
    webgl?: FakeWebGl | null;
    reduceMotion?: boolean;
    devicePixelRatio?: number;
    enableResizeObserver?: boolean;
  } = {},
) {
  const pending = new Map<number, FrameCallback>();
  const pendingTimers = new Map<number, { runAt: number; callback: () => void }>();
  const cancelled: number[] = [];
  const cancelledTimers: number[] = [];
  const createdCanvases: FakeCanvas[] = [];
  let nextFrameId = 1;
  let nextTimerId = 1;
  let nowMs = 1_000;

  FakeResizeObserver.instances = [];
  FakeResizeObserver.rejectDevicePixelBox = false;
  for (const name of installedGlobalNames) {
    if (!originalGlobals.has(name)) originalGlobals.set(name, runtime[name]);
  }
  runtime.document = {
    createElement(tagName: string) {
      if (tagName === "canvas") {
        const webgl = "webgl" in options ? (options.webgl ?? null) : new FakeWebGl();
        const canvas = new FakeCanvas(webgl);
        createdCanvases.push(canvas);
        return canvas;
      }
      return new FakeElement();
    },
  };
  runtime.window = { matchMedia: () => ({ matches: options.reduceMotion ?? false }) };
  runtime.devicePixelRatio = options.devicePixelRatio ?? 1;
  runtime.performance = { now: () => nowMs };
  if (options.enableResizeObserver) {
    runtime.ResizeObserver = FakeResizeObserver;
  } else {
    delete runtime.ResizeObserver;
  }
  runtime.requestAnimationFrame = (callback: FrameCallback) => {
    const id = nextFrameId++;
    pending.set(id, callback);
    return id;
  };
  runtime.cancelAnimationFrame = (id: number) => {
    cancelled.push(id);
    pending.delete(id);
  };
  runtime.setTimeout = (callback: () => void, delayMs = 0) => {
    const id = nextTimerId++;
    pendingTimers.set(id, { runAt: nowMs + delayMs, callback });
    return id;
  };
  runtime.clearTimeout = (id: number) => {
    cancelledTimers.push(id);
    pendingTimers.delete(id);
  };

  return {
    root: new FakeElement(),
    createdCanvases,
    cancelled,
    cancelledTimers,
    pending,
    pendingTimers,
    get now() {
      return nowMs;
    },
    setNow(value: number) {
      nowMs = value;
    },
    flush(timestampMs: number) {
      nowMs = timestampMs;
      // Fire any timers due at or before timestampMs so rAF callbacks scheduled by idle sleep run.
      for (const [id, entry] of Array.from(pendingTimers.entries())) {
        if (entry.runAt <= timestampMs) {
          pendingTimers.delete(id);
          entry.callback();
        }
      }
      const first = pending.entries().next().value as [number, FrameCallback] | undefined;
      if (!first) return;
      pending.delete(first[0]);
      first[1](timestampMs);
    },
  };
}

function restoreDomHarness() {
  if (originalGlobals.size === 0) return;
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

    harness.flush(1050);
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
    // Split pipeline draws: corona FBO, corona blit, tight orb core disc.
    expect(firstWebgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform1fValue(firstWebgl, "u_time")).toBe(0.75);
    expect(uniform1fValue(secondWebgl, "u_time")).toBe(0.75);
    expect(uniform4fvValue(firstWebgl, "u_audio")).toEqual(uniform4fvValue(secondWebgl, "u_audio"));
    expect(uniform4fvValue(firstWebgl, "u_cumulativeAudio")).toEqual(
      uniform4fvValue(secondWebgl, "u_cumulativeAudio"),
    );
  });

  test("a work caption changes the listening halo without masking speech or standby", () => {
    installDomHarness({ reduceMotion: true });
    const orb = new VoiceOrb();
    orb.setState({ phase: "active", activity: "listening", workPending: true });
    expect(orb.element.dataset.activity).toBe("thinking");
    for (const activity of ["speaking", "standby", "idle"] as const) {
      orb.setState({ phase: "active", activity, workPending: true });
      expect(orb.element.dataset.activity).toBe(activity);
    }
    orb.setState({ phase: "active", activity: "listening", workPending: false });
    expect(orb.element.dataset.activity).toBe("listening");
  });

  test("honors the system reduce-motion preference without scheduling animation", () => {
    const harness = installDomHarness({ reduceMotion: true });
    const orb = new VoiceOrb();

    orb.setState({ phase: "active", activity: "speaking" });

    expect(harness.pending.size).toBe(0);
  });

  test("initializes split-pass WebGL pipeline, enforces blend invariants, hides 2D shadow canvas, and respects maxPixelRatio", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl, devicePixelRatio: 3 });
    const orb = new VoiceOrb({ maxPixelRatio: 1.5 });

    orb.setAudioBands({ low: 0.2, mid: 0.4, high: 0.6, overall: 0.8 });
    orb.setState({ phase: "active", activity: "speaking", previewTimeMs: 750 });

    const effectCanvas = harness.createdCanvases[0]!;
    const glCanvas = harness.createdCanvases[1]!;
    expect(glCanvas.contextKinds).toEqual(["webgl"]);
    // Effect canvas stays unallocated & display:none (overriding .voice-orb__effect { display: block }).
    expect(effectCanvas.hidden).toBe(true);
    expect(effectCanvas.style.display).toBe("none");
    expect(effectCanvas.width).toBe(0);
    expect(effectCanvas.height).toBe(0);
    expect(effectCanvas.context2d.calls).toHaveLength(0);
    // Backing resolution respects explicit mobile cap (1.5x -> 360px).
    expect(glCanvas.width).toBe(360);
    expect(glCanvas.height).toBe(360);

    expect(webgl.calls.filter(({ name }) => name === "linkProgram")).toHaveLength(3);
    expect(webgl.calls.filter(({ name }) => name === "deleteShader")).toHaveLength(4);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);

    // Blend-state invariants: premultiplied SRC-OVER configured once; blending off for corona/blit, on for core.
    expect(webgl.calls).toContainEqual({
      name: "blendFunc",
      values: [webgl.ONE, webgl.ONE_MINUS_SRC_ALPHA],
    });
    const renderEvents = webgl.calls
      .filter(({ name }) => name === "disable" || name === "enable" || name === "drawArrays")
      .map(({ name }) => name);
    expect(renderEvents).toEqual(["disable", "drawArrays", "drawArrays", "enable", "drawArrays"]);

    const stellarMixes = webgl.calls.filter(
      ({ name, values }) =>
        name === "uniform4f" && (values[0] as { name?: string })?.name === "u_stellarMix",
    );
    expect(stellarMixes).toHaveLength(2);
    for (const { values } of stellarMixes)
      expect(values.slice(1)).toEqual([0.55, 0.24, 0.21, 0.75]);
    expect(uniform4fValue(webgl, "u_orbAnim")[2]).toBe(1);
    expect(uniform1fValue(webgl, "u_time")).toBe(0.75);
    expect(uniform4fValue(webgl, "u_orbGeom")[2]).toBe(1);
    const previewBlend = 1 - Math.exp(-0.016 / 2);
    const previewBands = [0.2, 0.4, 0.6, 0.8].map((level) => Math.fround(level));
    expect(uniform4fvValue(webgl, "u_audio")).toEqual(
      previewBands.map((level) => Math.fround(level * previewBlend)),
    );
    expect(uniform4fvValue(webgl, "u_cumulativeAudio")).toEqual(
      previewBands.map((level) => Math.fround(level * 20 * 0.016)),
    );

    // Default cap preserves native 2x Retina sharpness on desktop/bubble (240 * 2 = 480px).
    const desktopOrb = new VoiceOrb();
    desktopOrb.setState({ phase: "active", activity: "idle", previewTimeMs: 750 });
    expect(harness.createdCanvases[3]!.width).toBe(480);
  });

  test("standby reuses constant uniforms until the first audio frame", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();
    orb.setState({ phase: "active", activity: "idle" });
    webgl.calls.length = 0;
    harness.flush(harness.now + 40);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(webgl.calls.filter(({ name }) => name.startsWith("uniform"))).toHaveLength(9);
    expect(uniform1fValue(webgl, "u_time")).toBeGreaterThan(0);

    webgl.calls.length = 0;
    orb.setAudioBands({ low: 1, mid: 1, high: 1, overall: 1 });
    orb.setState({ phase: "active", activity: "speaking" });
    harness.flush(harness.now + 40);
    expect(uniform4fvValue(webgl, "u_audio")[0]).toBeGreaterThan(0);
    expect(webgl.calls.filter(({ name }) => name === "uniform3f")).toHaveLength(6);
  });

  test("softens the glow and saves pixels only where the stylesheet covers the orb", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl, devicePixelRatio: 2 });
    let subdued = "";
    runtime.getComputedStyle = () => ({ getPropertyValue: () => subdued });
    const orb = new VoiceOrb({ size: 240 });
    const canvas = harness.createdCanvases[1]!;
    const draw = () => {
      webgl.calls.length = 0;
      orb.setState({ phase: "active", activity: "idle", previewTimeMs: 750 });
      return {
        width: canvas.width,
        uniforms: webgl.calls
          .filter(
            ({ name, values }) =>
              name === "uniform1f" && (values[0] as { name?: string })?.name === "u_subdued",
          )
          .map(({ values }) => values[1]),
      };
    };

    expect(draw()).toEqual({ width: 480, uniforms: [0, 0] });
    subdued = " 1";
    expect(draw()).toEqual({ width: 360, uniforms: [1, 1] });
  });

  test("falls back to 2D on the effect canvas and releases partial WebGL objects when setup fails", () => {
    for (const failedWebgl of [
      null,
      new FakeWebGl(false),
      new FakeWebGl(true, false, true),
      new FakeWebGl(true, true, false),
    ]) {
      const harness = installDomHarness({ webgl: failedWebgl });
      const orb = new VoiceOrb();

      orb.setState({ phase: "active", activity: "listening", previewTimeMs: 500 });

      const effectCanvas = harness.createdCanvases[0]!;
      const mainCanvas = harness.createdCanvases[1]!;
      expect(effectCanvas.hidden).toBe(false);
      expect(effectCanvas.style.display).toBe("");
      const fallbackTarget = failedWebgl === null ? mainCanvas.context2d : effectCanvas.context2d;
      expect(fallbackTarget.calls).toContain("createLinearGradient");
      expect(fallbackTarget.calls).toContain("arc");
      expect(fallbackTarget.calls).toContain("fill");
      if (failedWebgl) {
        expect(failedWebgl.calls.filter(({ name }) => name === "deleteProgram")).toHaveLength(
          failedWebgl.calls.filter(({ name }) => name === "createProgram").length,
        );
        expect(failedWebgl.calls.filter(({ name }) => name === "deleteBuffer")).toHaveLength(
          failedWebgl.calls.filter(({ name }) => name === "createBuffer").length,
        );
        expect(failedWebgl.calls.filter(({ name }) => name === "deleteTexture")).toHaveLength(
          failedWebgl.calls.filter(({ name }) => name === "createTexture").length,
        );
        expect(failedWebgl.calls.filter(({ name }) => name === "deleteFramebuffer")).toHaveLength(
          failedWebgl.calls.filter(({ name }) => name === "createFramebuffer").length,
        );
      }
      restoreDomHarness();
    }
  });

  test("recovers to 2D fallback on webglcontextlost and restores WebGL without advancing audio", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();
    orb.setAudioBands({ low: 0.5, mid: 0.5, high: 0.5, overall: 0.5 });
    orb.setState({ phase: "active", activity: "idle", reduceMotion: true });

    const initialAudio = uniform4fvValue(webgl, "u_audio");
    const initialCumulative = uniform4fvValue(webgl, "u_cumulativeAudio");
    const effectCanvas = harness.createdCanvases[0]!;
    const glCanvas = harness.createdCanvases[1]!;
    expect(effectCanvas.style.display).toBe("none");

    // Losing WebGL context must prevent default, reveal 2D effect canvas, and repaint paused orb immediately.
    const prevented = glCanvas.dispatch("webglcontextlost");
    expect(prevented).toBe(true);
    expect(effectCanvas.hidden).toBe(false);
    expect(effectCanvas.style.display).toBe("");
    expect(effectCanvas.width).toBe(240);
    expect(effectCanvas.context2d.calls).toContain("createLinearGradient");

    // Restoring WebGL context reinitializes the pipeline, re-hides effectCanvas, and repaints without advancing audio.
    webgl.calls.length = 0;
    glCanvas.dispatch("webglcontextrestored");
    expect(effectCanvas.hidden).toBe(true);
    expect(effectCanvas.style.display).toBe("none");
    expect(effectCanvas.width).toBe(0);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform4fvValue(webgl, "u_audio")).toEqual(initialAudio);
    expect(uniform4fvValue(webgl, "u_cumulativeAudio")).toEqual(initialCumulative);
  });

  test("repaints static orbs on ResizeObserver and DPR updates without advancing audio", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl, enableResizeObserver: true, devicePixelRatio: 1 });
    const orb = new VoiceOrb({ maxPixelRatio: 1.5 });
    const glCanvas = harness.createdCanvases[1]!;

    // Render before mount (observer not yet observing): subsequent layout changes must still resize.
    glCanvas.clientWidth = 100;
    glCanvas.clientHeight = 100;
    orb.setAudioBands({ low: 0.5, mid: 0.5, high: 0.5, overall: 0.5 });
    orb.setState({ phase: "active", activity: "idle", reduceMotion: true });
    expect(glCanvas.width).toBe(100);
    const initialAudio = uniform4fvValue(webgl, "u_audio");
    const initialCumulative = uniform4fvValue(webgl, "u_cumulativeAudio");

    glCanvas.clientWidth = 240;
    glCanvas.clientHeight = 240;
    orb.mount(harness.root as unknown as ParentNode);
    const observer = FakeResizeObserver.instances[0]!;
    expect(observer.observed).toEqual([glCanvas]);
    expect(observer.observedOptions).toEqual([{ box: "device-pixel-content-box" }]);

    // ResizeObserver triggers immediate repaint for static/paused mounted orb without advancing audio.
    webgl.calls.length = 0;
    observer.trigger();
    expect(glCanvas.width).toBe(240);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform4fvValue(webgl, "u_audio")).toEqual(initialAudio);
    expect(uniform4fvValue(webgl, "u_cumulativeAudio")).toEqual(initialCumulative);

    // DPR move (e.g. 1x -> 2x display) updates backing resolution respecting maxPixelRatio cap.
    runtime.devicePixelRatio = 2;
    webgl.calls.length = 0;
    observer.trigger();
    expect(glCanvas.width).toBe(360);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform4fvValue(webgl, "u_audio")).toEqual(initialAudio);
    expect(uniform4fvValue(webgl, "u_cumulativeAudio")).toEqual(initialCumulative);

    // Fallback to default content-box observation when device-pixel-content-box is unsupported.
    FakeResizeObserver.rejectDevicePixelBox = true;
    const fallbackOrb = new VoiceOrb();
    fallbackOrb.mount(harness.root as unknown as ParentNode);
    const fallbackObserver = FakeResizeObserver.instances[1]!;
    expect(fallbackObserver.observed).toHaveLength(1);
    expect(fallbackObserver.observedOptions).toEqual([undefined]);
  });

  test("paces active rendering cleanly on 60/75/90/120Hz displays and standby idle to 30 FPS", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();

    orb.setState({ phase: "active", activity: "speaking" });
    webgl.calls.length = 0;
    const baseMs = harness.now;

    // 120Hz frame (8ms later) is skipped for active speech; 13.3ms (75Hz) or 16ms (60Hz/120Hz) draws.
    harness.flush(baseMs + 8);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(0);
    harness.flush(baseMs + 16);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);

    // Switch to standby idle: 20ms later is skipped, 34ms later draws at 30 FPS and sleeps via timer instead of spinning rAF.
    orb.setState({ phase: "active", activity: "idle" });
    webgl.calls.length = 0;
    harness.flush(baseMs + 36);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(0);
    harness.flush(baseMs + 50);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(harness.pending.size).toBe(0);
    expect(harness.pendingTimers.size).toBe(1);

    // Transitioning from standby idle to speaking cancels the idle sleep timer and requests rAF immediately.
    orb.setState({ phase: "active", activity: "speaking" });
    expect(harness.pendingTimers.size).toBe(0);
    expect(harness.pending.size).toBe(1);
  });

  test("holds 30 FPS standby idle on 60/120Hz vsync when rAF callbacks run late after vsync", () => {
    for (const refreshHz of [60, 120]) {
      for (const callbackLatencyMs of [0, 4, 7, 10]) {
        const webgl = new FakeWebGl();
        const harness = installDomHarness({ webgl });
        try {
          const orb = new VoiceOrb();
          orb.setState({ phase: "active", activity: "idle" });
          const periodMs = 1000 / refreshHz;
          const startMs = harness.now;
          const renderTimes: number[] = [];
          let rafCallbacks = 0;
          for (let vsync = 1; vsync <= refreshHz * 2; vsync++) {
            const vsyncMs = startMs + vsync * periodMs;
            harness.setNow(vsyncMs);
            for (const [id, entry] of Array.from(harness.pendingTimers.entries())) {
              if (entry.runAt <= vsyncMs) {
                harness.pendingTimers.delete(id);
                entry.callback();
              }
            }
            const first = harness.pending.entries().next().value as
              | [number, FrameCallback]
              | undefined;
            if (!first) continue;
            harness.pending.delete(first[0]);
            // The rAF timestamp is the vsync time, but dispatch latency plus render CPU time
            // advance performance.now() before the idle sleep timer is armed.
            harness.setNow(vsyncMs + callbackLatencyMs);
            rafCallbacks++;
            const drawsBefore = webgl.calls.filter(({ name }) => name === "drawArrays").length;
            first[1](vsyncMs);
            const drawsAfter = webgl.calls.filter(({ name }) => name === "drawArrays").length;
            if (drawsAfter > drawsBefore) renderTimes.push(vsyncMs);
          }
          const intervals = renderTimes.slice(1).map((t, i) => t - renderTimes[i]!);
          const maxIntervalMs = Math.max(...intervals);
          expect({
            refreshHz,
            callbackLatencyMs,
            maxIntervalMs: Math.round(maxIntervalMs),
            // Idle sleep must not wake rAF on intermediate vsyncs that skip rendering.
            wakesWithoutRender: rafCallbacks - renderTimes.length,
          }).toEqual({ refreshHz, callbackLatencyMs, maxIntervalMs: 33, wakesWithoutRender: 0 });
        } finally {
          restoreDomHarness();
        }
      }
    }
  });

  test("keeps published audio and cumulative drift consistent across 30Hz idle and 60/75/144/165Hz active displays", () => {
    const cases = [
      { activity: "idle" as const, stepMs: 1000 / 60 }, // paced to 30 FPS
      { activity: "speaking" as const, stepMs: 1000 / 60 }, // 60 FPS
      { activity: "speaking" as const, stepMs: 1000 / 75 }, // 75 FPS
      { activity: "speaking" as const, stepMs: 1000 / 144 }, // paced to 72 FPS
      { activity: "speaking" as const, stepMs: 1000 / 165 }, // paced to 82.5 FPS
    ];
    for (const { activity, stepMs } of cases) {
      const webgl = new FakeWebGl();
      const harness = installDomHarness({ webgl });
      try {
        const orb = new VoiceOrb();
        orb.setAudioBands({ low: 0.5, mid: 0.5, high: 0.5, overall: 0.5 });
        orb.setState({ phase: "active", activity });

        let nowMs = harness.now;
        const steps = Math.round(20_000 / stepMs);
        for (let i = 0; i < steps; i++) {
          nowMs += stepMs;
          harness.flush(nowMs);
        }

        const audioCalls = webgl.calls.filter(
          ({ name, values }) =>
            name === "uniform4fv" && (values[0] as { name?: string })?.name === "u_audio",
        );
        const cumulativeCalls = webgl.calls.filter(
          ({ name, values }) =>
            name === "uniform4fv" && (values[0] as { name?: string })?.name === "u_cumulativeAudio",
        );
        const settledAudio = audioCalls.at(-1)!.values[1] as number[];
        const initialCumulative = (cumulativeCalls[0]!.values[1] as number[])[0]!;
        const finalCumulative = (cumulativeCalls.at(-1)!.values[1] as number[])[0]!;
        expect(settledAudio[0]).toBeCloseTo(0.5, 2);
        // 20s at constant 0.5 band * 20/s = 200.0 cumulative gain independent of cadence.
        expect(finalCumulative - initialCumulative).toBeGreaterThan(199);
        expect(finalCumulative - initialCumulative).toBeLessThan(201);
      } finally {
        restoreDomHarness();
      }
    }
  });

  test("advances standby idle time more slowly than active voice states", () => {
    const idleWebgl = new FakeWebGl();
    const idleHarness = installDomHarness({ webgl: idleWebgl });
    const idleOrb = new VoiceOrb();
    idleOrb.setState({ phase: "active", activity: "idle" });
    idleWebgl.calls.length = 0;
    idleHarness.flush(idleHarness.now + 50);
    const idleTime = uniform1fValue(idleWebgl, "u_time");
    restoreDomHarness();

    const speakWebgl = new FakeWebGl();
    const speakHarness = installDomHarness({ webgl: speakWebgl });
    const speakOrb = new VoiceOrb();
    speakOrb.setState({ phase: "active", activity: "speaking" });
    speakWebgl.calls.length = 0;
    speakHarness.flush(speakHarness.now + 50);
    const speakTime = uniform1fValue(speakWebgl, "u_time");

    expect(idleTime).toBeGreaterThan(0.75);
    expect(idleTime - 0.75).toBeLessThan((speakTime - 0.75) * 0.75);
  });

  test("bakes independent seamless Channel B and Channel A fBm fields into the noise texture", () => {
    const pixels = getVoiceOrbNoiseTexturePixels();
    expect(pixels.length).toBe(VOICE_ORB_NOISE_SIZE * VOICE_ORB_NOISE_SIZE * 4);
    let meanB = 0;
    let meanA = 0;
    let absDiff = 0;
    const count = VOICE_ORB_NOISE_SIZE * VOICE_ORB_NOISE_SIZE;
    for (let i = 0; i < pixels.length; i += 4) {
      const b = pixels[i + 2]! / 255;
      const a = pixels[i + 3]! / 255;
      meanB += b;
      meanA += a;
      absDiff += Math.abs(b - a);
    }
    meanB /= count;
    meanA /= count;
    absDiff /= count;
    // Both channels match unbiased E[res^2] (~0.25-0.33) and are not shifted copies of each other.
    expect(meanB).toBeGreaterThan(0.24);
    expect(meanB).toBeLessThan(0.35);
    expect(meanA).toBeGreaterThan(0.24);
    expect(meanA).toBeLessThan(0.35);
    expect(absDiff).toBeGreaterThan(0.1);
    // Reject any cell-aligned periodic translation of Channel B matching Channel A.
    const stride = VOICE_ORB_NOISE_SIZE / 16;
    let minShiftDiff = Infinity;
    for (let sy = 0; sy < 16; sy += 1) {
      for (let sx = 0; sx < 16; sx += 1) {
        let diff = 0;
        for (let ty = 0; ty < 16; ty += 1) {
          const yA = ty * stride;
          const yB = ((ty + sy) % 16) * stride;
          for (let tx = 0; tx < 16; tx += 1) {
            const xA = tx * stride;
            const xB = ((tx + sx) % 16) * stride;
            const a = pixels[(yA * VOICE_ORB_NOISE_SIZE + xA) * 4 + 3]! / 255;
            const b = pixels[(yB * VOICE_ORB_NOISE_SIZE + xB) * 4 + 2]! / 255;
            diff += Math.abs(a - b);
          }
        }
        minShiftDiff = Math.min(minShiftDiff, diff / 256);
      }
    }
    expect(minShiftDiff).toBeGreaterThan(0.1);
  });

  test("guards pow(0, y) safely for fp16 mobile GPUs, wraps texture coords, and avoids sin hashing or discard", () => {
    for (const source of [ORB_CORE_FRAGMENT_SHADER, CORONA_FRAGMENT_SHADER]) {
      const codeOnly = source.replace(/\/\/[^\n]*/g, "");
      expect(codeOnly).toContain("highp float safePow(highp float base, highp float exponent)");
      expect(codeOnly).toContain("pow(max(base, 0.0001), exponent)");
      const nonHelperPowCalls = codeOnly.replace(/pow\(max\(base, 0\.0001\), exponent\)/, "");
      expect(nonHelperPowCalls).not.toMatch(/\bpow\(/);
      expect(codeOnly).toContain("mod(ip.z, 128.0)");
      expect(codeOnly).not.toContain("43758.5453");
      expect(codeOnly).not.toMatch(/\bdiscard\b/);
    }
    // Unbounded time and cumulative audio uniforms must remain highp under mediump shaders.
    expect(CORONA_FRAGMENT_SHADER).toMatch(/uniform\s+highp\s+vec4\s+u_coronaParams\b/);
    expect(CORONA_BLIT_FRAGMENT_SHADER).toMatch(/uniform\s+highp\s+vec2\s+u_topFade\b/);
    expect(ORB_CORE_FRAGMENT_SHADER).toMatch(/uniform\s+highp\s+float\s+u_time\b/);
    expect(ORB_CORE_FRAGMENT_SHADER).toMatch(/uniform\s+highp\s+vec4\s+u_cumulativeAudio\b/);
  });

  test("analysisMode smoothly animates color, scale-down, and corona fade-out, and restores on exit", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();
    const root = orb.element as unknown as FakeElement;

    // Settle normal live orb first.
    orb.setState({ phase: "active", activity: "speaking", analysisMode: false });
    let now = harness.now;
    for (let i = 0; i < 60; i++) {
      now += 32;
      harness.flush(now);
    }
    webgl.calls.length = 0;
    now += 32;
    harness.flush(now);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(root.dataset.analysisMode).toBeUndefined();
    const liveRadius = uniform4fValue(webgl, "u_orbGeom")[0]!;
    const liveMain = webgl.calls
      .find(
        ({ name, values }) =>
          name === "uniform3f" && (values[0] as { name?: string })?.name === "u_mainColor",
      )!
      .values.slice(1) as number[];

    // Entering analysisMode starts a smooth mid-transition frame (smaller than live, color blending, fading corona).
    orb.setState({ phase: "active", activity: "speaking", analysisMode: true });
    expect(root.dataset.analysisMode).toBe("true");
    webgl.calls.length = 0;
    now += 100;
    harness.flush(now);
    const midRadius = uniform4fValue(webgl, "u_orbGeom")[0]!;
    const midCoronaOpacity = uniform1fValue(webgl, "u_coronaOpacity");
    const midMain = webgl.calls
      .find(
        ({ name, values }) =>
          name === "uniform3f" && (values[0] as { name?: string })?.name === "u_mainColor",
      )!
      .values.slice(1) as number[];
    expect(midRadius).toBeLessThan(liveRadius);
    expect(midCoronaOpacity).toBeGreaterThan(0);
    expect(midCoronaOpacity).toBeLessThan(1);
    expect(midMain[0]!).toBeLessThan(liveMain[0]!);
    expect(midMain[0]!).toBeGreaterThan(0.6);

    // Advance past transition settle -> corona passes skipped completely, orb settled smaller & slate-cyan.
    for (let i = 0; i < 90; i++) {
      now += 32;
      harness.flush(now);
    }
    webgl.calls.length = 0;
    now += 32;
    harness.flush(now);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(1);
    expect(uniform4fValue(webgl, "u_orbAnim")[2]).toBeCloseTo(0, 3);
    const settledRadius = uniform4fValue(webgl, "u_orbGeom")[0]!;
    expect(settledRadius / liveRadius).toBeGreaterThan(0.68);
    expect(settledRadius / liveRadius).toBeLessThan(0.86);
    const mainColor = webgl.calls
      .find(
        ({ name, values }) =>
          name === "uniform3f" && (values[0] as { name?: string })?.name === "u_mainColor",
      )!
      .values.slice(1) as number[];
    const highColor = webgl.calls
      .find(
        ({ name, values }) =>
          name === "uniform3f" && (values[0] as { name?: string })?.name === "u_highColor",
      )!
      .values.slice(1) as number[];
    expect(mainColor[2]!).toBeGreaterThan(mainColor[0]!);
    expect(mainColor[1]!).toBeGreaterThan(mainColor[0]!);
    expect(highColor[2]!).toBeGreaterThan(highColor[0]!);

    // Exiting analysis mode smoothly restores corona passes and full live scale.
    orb.setState({ phase: "active", activity: "speaking", analysisMode: false });
    expect(root.dataset.analysisMode).toBeUndefined();
    for (let i = 0; i < 90; i++) {
      now += 32;
      harness.flush(now);
    }
    webgl.calls.length = 0;
    now += 32;
    harness.flush(now);
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform4fValue(webgl, "u_orbGeom")[0]!).toBeCloseTo(liveRadius, 2);
  });

  test("analysisMode suppresses exterior glow immediately under reduceMotion in 2D fallback mode", () => {
    const harness = installDomHarness({ webgl: null, reduceMotion: true });
    const orb = new VoiceOrb();
    const effectCanvas = harness.createdCanvases.find((c) => c.className.includes("effect"));
    const mainCanvas = harness.createdCanvases.find((c) => c.className.includes("canvas"));
    expect(effectCanvas).toBeDefined();
    expect(mainCanvas).toBeDefined();
    effectCanvas!.context2d.calls.length = 0;
    mainCanvas!.context2d.calls.length = 0;
    orb.setState({ phase: "active", activity: "speaking", analysisMode: true, reduceMotion: true });

    // Exterior effect canvas only clears and draws nothing when analysisMode is active.
    expect(effectCanvas!.context2d.calls).toEqual(["clearRect"]);
    // Core fallback still renders.
    expect(mainCanvas!.context2d.calls).toContain("arc");
    expect(mainCanvas!.context2d.calls).toContain("fill");
  });

  test("transitioning from active Analysis Mode to phase inactive snaps cleanly out of slate-cyan without freezing", () => {
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();
    orb.setState({ phase: "active", activity: "listening", analysisMode: true });
    let now = harness.now;
    for (let i = 0; i < 90; i++) {
      now += 32;
      harness.flush(now);
    }

    // Transition to inactive with analysisMode: false (e.g. call ended) -> snaps immediately to full live palette + corona.
    webgl.calls.length = 0;
    orb.setState({ phase: "inactive", activity: "idle", analysisMode: false });
    expect(webgl.calls.filter(({ name }) => name === "drawArrays")).toHaveLength(3);
    expect(uniform1fValue(webgl, "u_coronaOpacity")).toBeCloseTo(1, 3);
    const mainColor = webgl.calls
      .find(
        ({ name, values }) =>
          name === "uniform3f" && (values[0] as { name?: string })?.name === "u_mainColor",
      )!
      .values.slice(1) as number[];
    expect(mainColor[0]!).toBeCloseTo(1, 2);
  });

  test("feathers the corona before it reaches the viewport top edge without clipping the orb core", () => {
    // Unmounted / zero-height canvas disables the fade.
    expect(computeCoronaTopFade(0, 0, 0.71)).toEqual([2, 2.1]);

    // Plenty of headroom below the top edge leaves every corona pixel untouched.
    const [headroomStart, headroomEnd] = computeCoronaTopFade(100, 440, 0.71);
    expect(headroomStart).toBeGreaterThan(1);
    expect(headroomEnd).toBeGreaterThan(headroomStart);

    // Canvas extending past y=0 fades smoothly to zero before y=0 and stays above the orb rim.
    const [clipStart, clipEnd] = computeCoronaTopFade(-37, 434, 0.71);
    const viewportTopV = 1 - 37 / 434;
    expect(clipEnd).toBeLessThan(viewportTopV);
    expect(clipStart).toBeGreaterThanOrEqual(0.71);
    expect(clipStart).toBeLessThan(clipEnd);

    // Even when pushed far above y=0, fadeStart stays strictly below fadeEnd for GLSL smoothstep.
    const [extremeStart, extremeEnd] = computeCoronaTopFade(-160, 434, 0.71);
    expect(extremeStart).toBeLessThan(extremeEnd);

    // Live WebGL render forwards the canvas viewport rect to u_topFade.
    const webgl = new FakeWebGl();
    const harness = installDomHarness({ webgl });
    const orb = new VoiceOrb();
    const glCanvas = harness.createdCanvases[1]! as FakeCanvas & {
      getBoundingClientRect?: () => { top: number; height: number };
    };
    glCanvas.getBoundingClientRect = () => ({ top: -40, height: 440 });

    orb.setState({ phase: "active", activity: "speaking", previewTimeMs: 750 });

    const topFadeCall = webgl.calls.findLast(
      ({ name, values }) =>
        name === "uniform2f" && (values[0] as { name?: string })?.name === "u_topFade",
    );
    expect(topFadeCall).toBeDefined();
    const fadeStart = topFadeCall!.values[1] as number;
    const fadeEnd = topFadeCall!.values[2] as number;
    expect(fadeStart).toBeLessThan(fadeEnd);
    expect(fadeEnd).toBeLessThan(1 - 40 / 440);
  });
});
