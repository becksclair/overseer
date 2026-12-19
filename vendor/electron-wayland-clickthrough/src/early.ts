import { createRequire } from "node:module";
import path from "node:path";
import { evaluateRuntimeCompatibility, loadCompatibility } from "./compatibility.ts";
import {
  replaceRuntime,
  runtime,
  type CompatibilityTier,
  type NativeBridge,
  type RuntimeState,
} from "./runtime.ts";

// Every native candidate is absolute. Anchor createRequire in the installed
// resources directory so bundling cannot bake a source-checkout URL into the
// packaged artifact; process.cwd() is only the non-Electron test fallback.
const require = createRequire(
  path.join(
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? process.cwd(),
    "__electron_wayland_clickthrough_bootstrap.cjs",
  ),
);
const compatibility = loadCompatibility();
const NATIVE_NAME = "electron-wayland-clickthrough.linux-x64-gnu.node";

function unsupported(reason: string, extra: Partial<RuntimeState> = {}): RuntimeState {
  return replaceRuntime({ attempted: true, status: "unsupported", reason, ...extra });
}

function candidates(): string[] {
  const paths: string[] = [];
  if (process.env.EWC_NATIVE_PATH) paths.push(process.env.EWC_NATIVE_PATH);
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) paths.push(path.join(resourcesPath, NATIVE_NAME));
  // In unpackaged dev/QA builds bundled to CJS, __dirname resolves at runtime to the bundle directory.
  if (typeof __dirname === "string" && __dirname) paths.push(path.join(__dirname, NATIVE_NAME));
  return [...new Set(paths)];
}

function probeNativeExports(loaded: unknown): NativeBridge | null {
  if (!loaded || typeof loaded !== "object") return null;
  const candidate = loaded as NativeBridge;
  if (
    typeof candidate.bootstrapStatus !== "function" ||
    typeof candidate.setInputRegion !== "function"
  ) {
    return null;
  }
  return candidate;
}

function isValidBootstrapStatus(
  value: unknown,
): value is { intercepted: boolean; reason?: string; activeConnections?: number } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as {
    intercepted?: unknown;
    reason?: unknown;
    activeConnections?: unknown;
  };
  if (typeof candidate.intercepted !== "boolean") return false;
  if (candidate.reason !== undefined && typeof candidate.reason !== "string") return false;
  if (
    candidate.activeConnections !== undefined &&
    (typeof candidate.activeConnections !== "number" ||
      !Number.isFinite(candidate.activeConnections))
  ) {
    return false;
  }
  return true;
}

export function installEarlyBootstrap(): RuntimeState {
  const existing = runtime();
  if (existing.attempted) return existing;

  const check = evaluateRuntimeCompatibility(compatibility);
  if (!check.supported) return unsupported(check.reason);

  const compatibilityTier: CompatibilityTier = check.compatibilityTier;
  const attemptedPaths: string[] = [];
  const errors: string[] = [];

  for (const candidate of candidates()) {
    attemptedPaths.push(candidate);
    let loaded: unknown;
    try {
      loaded = require(candidate);
    } catch (error) {
      errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const native = probeNativeExports(loaded);
    if (!native) {
      return unsupported(
        `native bridge at ${candidate} is missing required exports (bootstrapStatus, setInputRegion)`,
        { attemptedPaths },
      );
    }

    let status: unknown;
    try {
      status = native.bootstrapStatus!();
    } catch (error) {
      return unsupported(
        `native bridge bootstrapStatus() failed at ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
        { attemptedPaths },
      );
    }

    if (!isValidBootstrapStatus(status)) {
      return unsupported(
        `native bridge bootstrapStatus() at ${candidate} returned an invalid status object`,
        { attemptedPaths },
      );
    }

    if (status.intercepted !== true) {
      return replaceRuntime({
        attempted: true,
        attemptedPaths,
        backend: "wayland-proxy",
        compatibilityTier,
        native,
        loadedFrom: candidate,
        status: "not-intercepted",
        reason: status.reason || "native bridge loaded without confirmed early interception",
      });
    }

    return replaceRuntime({
      attempted: true,
      attemptedPaths,
      backend: "wayland-proxy",
      compatibilityTier,
      native,
      loadedFrom: candidate,
      status: "ready",
      reason:
        compatibilityTier === "verified"
          ? "verified proxy intercepted before Electron startup"
          : "ABI-probed proxy intercepted before Electron startup",
    });
  }

  return unsupported(
    errors.length > 0
      ? `failed to load native bridge: ${errors.join("; ")}`.slice(0, 2048)
      : "native artifact path is unavailable",
    { attemptedPaths },
  );
}

export default installEarlyBootstrap();
