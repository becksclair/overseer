import crypto from "node:crypto";
import {
  evaluateRuntimeCompatibility,
  loadCompatibility,
  type CompatibilityFile,
  type RuntimeCompatibilityCheck,
  type RuntimeEnvironment,
} from "./compatibility.ts";
import {
  runtime,
  type Backend,
  type BootstrapStatus,
  type CompatibilityTier,
  type NativeBridge,
  type RuntimeState,
} from "./runtime.ts";

export {
  evaluateRuntimeCompatibility,
  type Backend,
  type BootstrapStatus,
  type CompatibilityFile,
  type CompatibilityTier,
  type RuntimeCompatibilityCheck,
  type RuntimeEnvironment,
  type RuntimeState,
};

export interface InputRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type InputRegionStatus =
  | "submitted"
  | "restored"
  | "unsupported"
  | "not-intercepted"
  | "unavailable"
  | "invalid"
  | "disposed"
  | "superseded";

export interface InputRegionResult {
  status: InputRegionStatus;
  backend?: "wayland-proxy" | "native-electron" | "none";
  generation?: number;
  rectCount?: number;
  reason?: string;
  disposed?: boolean;
}

export interface InputRegionDiagnostics {
  backend: string;
  bootstrapStatus: string;
  compatibilityTier?: CompatibilityTier | null;
  capabilities: { maxRectangles: number; emptyRegion: true; restore: true; observedRouting: false };
  disposed: boolean;
  generation: number;
  identified: boolean;
  lastError: string | null;
  lastResult: InputRegionResult | null;
}

export interface InputRegionController {
  set(rectangles: readonly InputRectangle[]): Promise<InputRegionResult>;
  restore(): Promise<InputRegionResult>;
  dispose(): Promise<InputRegionResult>;
  diagnostics(): InputRegionDiagnostics;
}

export interface BrowserWindowLike {
  getContentBounds(): { width: number; height: number };
  getTitle(): string;
  isDestroyed(): boolean;
  setTitle(title: string): void;
  on?(event: "show" | "closed", listener: () => void): unknown;
  removeListener?(event: "show" | "closed", listener: () => void): unknown;
  webContents?: {
    invalidate(): void;
    isDestroyed(): boolean;
    on?(event: "destroyed", listener: () => void): unknown;
    removeListener?(event: "destroyed", listener: () => void): unknown;
  };
}

export interface Compatibility extends CompatibilityFile {
  compatibilityTier: CompatibilityTier | null;
}

export interface InputRegionOptions {
  maxRects?: number;
  retriesMs?: readonly number[];
  backendState?: Pick<RuntimeState, "backend" | "status" | "reason"> &
    Partial<Pick<RuntimeState, "native" | "compatibilityTier">>;
  native?: NativeBridge | null;
}

const DEFAULT_MAX_RECTS = 128;
const DEFAULT_RETRIES_MS = Object.freeze([0, 20, 50, 100, 200, 400]);
const WINDOW_OWNERS = new WeakMap<object, InputRegionController>();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function result(
  status: InputRegionStatus,
  fields: Omit<InputRegionResult, "status"> = {},
): InputRegionResult {
  return { status, ...fields };
}

export function normalizeRectangles(
  rectangles: unknown,
  bounds: { width: number; height: number },
  maxRects: number,
): { rectangles?: InputRectangle[]; error?: string } {
  if (!Array.isArray(rectangles)) return { error: "rectangles must be an array" };
  if (rectangles.length > maxRects) return { error: `rectangle count exceeds cap ${maxRects}` };
  const normalized: InputRectangle[] = [];
  for (let index = 0; index < rectangles.length; index += 1) {
    const rectangle = rectangles[index] as InputRectangle;
    if (!rectangle || typeof rectangle !== "object")
      return { error: `rectangle ${index} must be an object` };
    const values: [number, number, number, number] = [
      Number(rectangle.x),
      Number(rectangle.y),
      Number(rectangle.width),
      Number(rectangle.height),
    ];
    if (!values.every(Number.isFinite))
      return { error: `rectangle ${index} contains a non-finite value` };
    if (values[2] <= 0 || values[3] <= 0)
      return { error: `rectangle ${index} must have positive width and height` };
    const left = Math.max(0, Math.floor(values[0]));
    const top = Math.max(0, Math.floor(values[1]));
    const right = Math.min(bounds.width, Math.ceil(values[0] + values[2]));
    const bottom = Math.min(bounds.height, Math.ceil(values[1] + values[3]));
    if (right > left && bottom > top)
      normalized.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  if (rectangles.length > 0 && normalized.length === 0)
    return { error: "all rectangles are outside the BrowserWindow content bounds" };
  return { rectangles: normalized };
}

export function createInputRegionController(
  browserWindow: BrowserWindowLike,
  options: InputRegionOptions = {},
): InputRegionController {
  if (!browserWindow || typeof browserWindow.isDestroyed !== "function")
    throw new TypeError("a BrowserWindow is required");
  if (WINDOW_OWNERS.has(browserWindow))
    throw new Error("BrowserWindow already has an input-region controller");

  const maxRects = options.maxRects ?? DEFAULT_MAX_RECTS;
  const retriesMs = options.retriesMs ?? DEFAULT_RETRIES_MS;
  const backendState = options.backendState ?? runtime();
  const native = options.native ?? backendState.native;
  const surfaceToken = `ewc:${crypto.randomUUID()}`;
  let generation = 0;
  let disposed = false;
  let disposing = false;
  let identified = false;
  let desired: InputRectangle[] | null = null;
  let lastResult: InputRegionResult | null = null;
  let lastError: string | null = backendState.reason;
  let controller: InputRegionController;

  const diagnostics = (): InputRegionDiagnostics => ({
    backend: backendState.backend || "none",
    bootstrapStatus: backendState.status,
    compatibilityTier: backendState.compatibilityTier ?? null,
    capabilities: {
      maxRectangles: maxRects,
      emptyRegion: true,
      restore: true,
      observedRouting: false,
    },
    disposed,
    generation,
    identified,
    lastError,
    lastResult,
  });

  const unavailable = (current: number): InputRegionResult => {
    const status = backendState.status === "ready" ? "unavailable" : backendState.status;
    return result(
      ["unsupported", "not-intercepted", "unavailable"].includes(status)
        ? (status as InputRegionStatus)
        : "unavailable",
      {
        backend: backendState.backend || "none",
        generation: current,
        reason: backendState.reason || "backend is not ready",
      },
    );
  };

  function identifySurface(): boolean {
    if (identified || browserWindow.isDestroyed()) return identified;
    try {
      const title = browserWindow.getTitle();
      browserWindow.setTitle(`\u200B\u200C${surfaceToken}`);
      browserWindow.setTitle(title);
      identified = true;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      identified = false;
    }
    return identified;
  }

  async function submit(
    rectangles: InputRectangle[] | null,
    current: number,
    restoring = false,
  ): Promise<InputRegionResult> {
    if (backendState.status !== "ready" || !native || typeof native.setInputRegion !== "function")
      return unavailable(current);
    const wireRects =
      rectangles === null
        ? null
        : rectangles.map(({ x, y, width, height }) => ({ x, y, width, height }));
    for (const waitMs of retriesMs) {
      if (waitMs) await delay(waitMs);
      if (disposed || browserWindow.isDestroyed())
        return result("disposed", {
          generation: current,
          reason: "BrowserWindow/controller is disposed",
        });
      if (generation !== current)
        return result("superseded", {
          generation: current,
          reason: "a newer generation owns the window",
        });
      if (!identifySurface()) continue;
      try {
        if (native.setInputRegion(surfaceToken, wireRects)) {
          if (browserWindow.webContents && !browserWindow.webContents.isDestroyed())
            browserWindow.webContents.invalidate();
          lastError = null;
          return result(restoring ? "restored" : "submitted", {
            backend: backendState.backend,
            generation: current,
            rectCount: rectangles?.length ?? 0,
          });
        }
        identified = false;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        identified = false;
      }
    }
    const status = native.bootstrapStatus?.();
    return status?.activeConnections === 0
      ? result("not-intercepted", {
          backend: backendState.backend,
          generation: current,
          reason: "no Wayland connection was intercepted after early bootstrap",
        })
      : result("unavailable", {
          backend: backendState.backend,
          generation: current,
          reason: lastError || "surface identification/submission retries exhausted",
        });
  }

  async function set(rectangles: readonly InputRectangle[]): Promise<InputRegionResult> {
    if (disposed || disposing)
      return result("disposed", { reason: "controller is disposed", generation });
    const current = ++generation;
    let bounds;
    try {
      bounds = browserWindow.getContentBounds();
    } catch (error) {
      return result("unavailable", {
        generation: current,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    const normalized = normalizeRectangles(rectangles, bounds, maxRects);
    if (normalized.error)
      return result("invalid", { generation: current, reason: normalized.error });
    desired = normalized.rectangles!;
    const operation = await submit(desired, current);
    if (current === generation) lastResult = operation;
    return operation;
  }

  async function restoreInternal(): Promise<InputRegionResult> {
    const current = ++generation;
    desired = null;
    const operation = await submit(null, current, true);
    if (current === generation) lastResult = operation;
    return operation;
  }

  async function restore(): Promise<InputRegionResult> {
    if (disposed || disposing)
      return result("disposed", { reason: "controller is disposed", generation });
    return restoreInternal();
  }

  async function dispose(): Promise<InputRegionResult> {
    if (disposed || disposing)
      return result("disposed", { reason: "controller is disposed", generation });
    disposing = true;
    const restored = browserWindow.isDestroyed()
      ? result("unavailable", { reason: "BrowserWindow was already destroyed", generation })
      : await restoreInternal();
    disposed = true;
    disposing = false;
    detach();
    return { ...restored, disposed: true };
  }

  function reapply(): void {
    if (disposed || disposing || desired === null) return;
    identified = false;
    const current = ++generation;
    void submit(desired, current).then((operation) => {
      if (current === generation) lastResult = operation;
    });
  }

  const onShow = () => reapply();
  const onClosed = () => {
    disposed = true;
    detach();
  };
  const onDestroyed = () => {
    disposed = true;
    detach();
  };
  browserWindow.on?.("show", onShow);
  browserWindow.on?.("closed", onClosed);
  browserWindow.webContents?.on?.("destroyed", onDestroyed);

  function detach(): void {
    browserWindow.removeListener?.("show", onShow);
    browserWindow.removeListener?.("closed", onClosed);
    browserWindow.webContents?.removeListener?.("destroyed", onDestroyed);
    if (WINDOW_OWNERS.get(browserWindow) === controller) WINDOW_OWNERS.delete(browserWindow);
  }

  controller = { set, restore, dispose, diagnostics };
  WINDOW_OWNERS.set(browserWindow, controller);
  return controller;
}

export function getBootstrapStatus(): RuntimeState {
  const state = runtime();
  return { ...state, attemptedPaths: [...state.attemptedPaths] };
}

export function getCompatibility(): Compatibility {
  const file = loadCompatibility();
  const state = runtime();
  const compatibilityTier = state.attempted
    ? state.compatibilityTier
    : evaluateRuntimeCompatibility(file).compatibilityTier;
  return { ...file, compatibilityTier };
}

export { installEarlyBootstrap } from "./early.ts";
