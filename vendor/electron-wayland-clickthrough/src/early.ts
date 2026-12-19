import { createRequire } from "node:module";
import path from "node:path";
import { replaceRuntime, runtime, type NativeBridge } from "./runtime.ts";

// Every native candidate is absolute. Anchor createRequire in the installed
// resources directory so bundling cannot bake a source-checkout URL into the
// packaged artifact; process.cwd() is only the non-Electron test fallback.
const require = createRequire(
  path.join(
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? process.cwd(),
    "__electron_wayland_clickthrough_bootstrap.cjs",
  ),
);
const ELECTRON_VERSIONS = new Set(["45.4.1"]);
const NATIVE_NAME = "electron-wayland-clickthrough.linux-x64-gnu.node";

function unsupported(reason: string) {
  return replaceRuntime({ attempted: true, status: "unsupported", reason });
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

export function installEarlyBootstrap() {
  const existing = runtime();
  if (existing.attempted) return existing;
  if (process.platform !== "linux")
    return unsupported(`platform ${process.platform} is not allowlisted`);
  if (process.arch !== "x64") return unsupported(`architecture ${process.arch} is not allowlisted`);
  if (!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "x11")
    return unsupported("native Wayland session is required");
  const electronVersion = process.versions.electron ?? "";
  if (!ELECTRON_VERSIONS.has(electronVersion))
    return unsupported(`Electron ${electronVersion || "unknown"} is not allowlisted`);

  const attemptedPaths: string[] = [];
  const errors: string[] = [];
  for (const candidate of candidates()) {
    attemptedPaths.push(candidate);
    try {
      const native = require(candidate) as NativeBridge;
      const status = native.bootstrapStatus?.() ?? null;
      if (!status || status.intercepted !== true)
        return replaceRuntime({
          attempted: true,
          attemptedPaths,
          backend: "wayland-proxy",
          native,
          loadedFrom: candidate,
          status: "not-intercepted",
          reason: status?.reason || "native bridge loaded without confirmed early interception",
        });
      return replaceRuntime({
        attempted: true,
        attemptedPaths,
        backend: "wayland-proxy",
        native,
        loadedFrom: candidate,
        status: "ready",
        reason: "allowlisted proxy intercepted before Electron startup",
      });
    } catch (error) {
      errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return replaceRuntime({
    attempted: true,
    attemptedPaths,
    status: "unavailable",
    reason: errors.join("; ").slice(0, 2048) || "native artifact path is unavailable",
  });
}

export default installEarlyBootstrap();
