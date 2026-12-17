/**
 * Quarantined loader for `@1password/sdk@0.6.0` and its embedded `core_bg.wasm` asset.
 *
 * `@1password/sdk-core/nodejs/core.js` loads `core_bg.wasm` via `fs.readFileSync(path.join(__dirname, "core_bg.wasm"))`.
 * Under `bun build --compile`, `__dirname` resolves to the build host's `node_modules` path and
 * `core_bg.wasm` is not embedded automatically. Importing `core_bg.wasm` with `{ type: "file" }`
 * embeds it inside `/$bunfs/...` so the compiled binary runs in an isolated directory with no
 * `node_modules`, and redirecting the one-time `core_bg.wasm` read during first SDK import keeps
 * both source and compiled runs self-contained.
 */
import "./assets.d.ts";
import fs from "node:fs";
import rawCoreWasmPath from "@1password/sdk-core/nodejs/core_bg.wasm" with { type: "file" };

// `@1password/sdk-core` ships a `core_bg.wasm.d.ts` typing WebAssembly exports, while Bun's
// `with { type: "file" }` import attribute resolves the default export to the embedded file path.
const coreWasmPath = rawCoreWasmPath as unknown as string;

export type OnePasswordSdkModule = typeof import("@1password/sdk");

export type OnePasswordWasmLoadInfo = {
  compiled: boolean;
  coreWasmPath: string;
  loadedFromPath: string | null;
  embeddedWasmBytes: number | null;
};

let sdkPromise: Promise<OnePasswordSdkModule> | undefined;
let loadedFromPath: string | null = null;

function isBunCompiled(): boolean {
  return coreWasmPath.startsWith("/$bunfs/") || import.meta.url.startsWith("file:///$bunfs/");
}

function embeddedWasmBytes(): number | null {
  const files =
    typeof Bun !== "undefined" && Array.isArray(Bun.embeddedFiles) ? Bun.embeddedFiles : [];
  const match = files.find((file) => {
    const name = (file as { name?: string }).name ?? "";
    return name.includes("core_bg") && name.endsWith(".wasm");
  });
  return match ? match.size : null;
}

export function getOnePasswordWasmLoadInfo(): OnePasswordWasmLoadInfo {
  return {
    compiled: isBunCompiled(),
    coreWasmPath,
    loadedFromPath,
    embeddedWasmBytes: embeddedWasmBytes(),
  };
}

/** Lazy-load `@1password/sdk@0.6.0`, redirecting `core_bg.wasm` to the embedded file asset. */
export function loadOnePasswordSdk(): Promise<OnePasswordSdkModule> {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const originalReadFileSync = fs.readFileSync;
      const wrappedReadFileSync = ((
        target: Parameters<typeof originalReadFileSync>[0],
        ...rest: unknown[]
      ) => {
        if (typeof target === "string" && target.endsWith("core_bg.wasm")) {
          loadedFromPath = coreWasmPath;
          return (originalReadFileSync as (...args: unknown[]) => unknown)(coreWasmPath, ...rest);
        }
        return (originalReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof originalReadFileSync;

      fs.readFileSync = wrappedReadFileSync;
      try {
        return await import("@1password/sdk");
      } catch (error) {
        sdkPromise = undefined;
        throw error;
      } finally {
        if (fs.readFileSync === wrappedReadFileSync) {
          fs.readFileSync = originalReadFileSync;
        }
      }
    })();
  }
  return sdkPromise;
}

/**
 * Offline self-test that proves `@1password/sdk@0.6.0` + `core_bg.wasm` boots and executes Rust WASM
 * entrypoints cleanly without touching the network or `node_modules`.
 */
export async function verifyOnePasswordWasmCore(): Promise<{
  ok: true;
  info: OnePasswordWasmLoadInfo;
  hasDesktopAuth: boolean;
  generatedLength: number;
  invalidRefRejected: boolean;
}> {
  const sdk = await loadOnePasswordSdk();
  sdk.Secrets.validateSecretReference("op://Agents/SmokeTest/password");

  let invalidRefRejected = false;
  try {
    sdk.Secrets.validateSecretReference("not-a-secret-reference");
  } catch {
    invalidRefRejected = true;
  }
  if (!invalidRefRejected) {
    throw new Error("Expected invalid op:// reference to be rejected by WASM core");
  }

  const generated = sdk.Secrets.generatePassword({
    type: "Random",
    parameters: { length: 16, includeDigits: true, includeSymbols: false },
  });
  if (typeof generated?.password !== "string" || generated.password.length !== 16) {
    throw new Error("Unexpected password output from 1Password WASM core");
  }

  const hasDesktopAuth = typeof sdk.DesktopAuth === "function";
  if (!hasDesktopAuth) {
    throw new Error("DesktopAuth export missing from @1password/sdk");
  }

  return {
    ok: true,
    info: getOnePasswordWasmLoadInfo(),
    hasDesktopAuth,
    generatedLength: generated.password.length,
    invalidRefRejected,
  };
}
