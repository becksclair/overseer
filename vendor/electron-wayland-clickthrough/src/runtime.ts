export type Backend = "wayland-proxy" | "native-electron" | "none";
export type BootstrapStatus = "ready" | "not-intercepted" | "unavailable" | "unsupported";

export interface NativeRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeBridge {
  setInputRegion?: (surfaceToken: string, rectangles: NativeRectangle[] | null) => boolean;
  bootstrapStatus?: () => {
    intercepted?: boolean;
    reason?: string;
    activeConnections?: number;
  } | null;
}

export interface RuntimeState {
  attempted: boolean;
  backend: Backend;
  native: NativeBridge | null;
  status: BootstrapStatus;
  reason: string | null;
  loadedFrom: string | null;
  attemptedPaths: string[];
}

export const RUNTIME_KEY = Symbol.for("electron-wayland-clickthrough.runtime.v1");

function initialRuntime(): RuntimeState {
  return {
    attempted: false,
    backend: "none",
    native: null,
    status: "not-intercepted",
    reason: "early bootstrap has not executed",
    loadedFrom: null,
    attemptedPaths: [],
  };
}

export function runtime(): RuntimeState {
  const state = globalThis as typeof globalThis & { [RUNTIME_KEY]?: RuntimeState };
  state[RUNTIME_KEY] ??= initialRuntime();
  return state[RUNTIME_KEY];
}

export function replaceRuntime(next: Partial<RuntimeState>): RuntimeState {
  const state = globalThis as typeof globalThis & { [RUNTIME_KEY]?: RuntimeState };
  const value = { ...initialRuntime(), ...next };
  state[RUNTIME_KEY] = value;
  return value;
}
