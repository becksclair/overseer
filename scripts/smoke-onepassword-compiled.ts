/**
 * Compiled-binary WASM gate for `@1password/sdk@0.6.0` + `@1password/sdk-core@0.6.0`.
 *
 * Compiles `apps/control/src/main.ts` using `scripts/build-mac-app.ts`'s exact flags into a fresh
 * temporary directory, then executes `overseerd onepassword check-wasm` from an isolated temp
 * working directory and HOME with NO `node_modules` and an outbound proxy trap.
 *
 * Proves:
 *  1. `core_bg.wasm` is embedded inside `/$bunfs/...` in the compiled binary.
 *  2. Loading `@1password/sdk@0.6.0` reads `core_bg.wasm` from `/$bunfs/...` (not host `node_modules`).
 *  3. Rust WASM entrypoints (`validateSecretReference`, `generatePassword`) and `DesktopAuth` work.
 *  4. Zero outbound network connections occur.
 *
 * Usage: bun run scripts/smoke-onepassword-compiled.ts
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");

type CheckWasmResult = {
  ok: true;
  info: {
    compiled: boolean;
    coreWasmPath: string;
    loadedFromPath: string | null;
    embeddedWasmBytes: number | null;
  };
  hasDesktopAuth: boolean;
  generatedLength: number;
  invalidRefRejected: boolean;
};

function connectionTrap() {
  let attempts = 0;
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        attempts += 1;
        socket.end();
      },
      data() {},
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}`,
    get attempts() {
      return attempts;
    },
    stop: () => listener.stop(true),
  };
}

export async function runOnePasswordCompiledSmoke(): Promise<CheckWasmResult> {
  const buildDir = await mkdtemp(join(tmpdir(), "overseerd-op-wasm-build-"));
  const runDir = await mkdtemp(join(tmpdir(), "overseerd-op-wasm-run-"));
  const trap = connectionTrap();
  try {
    const executable = join(buildDir, "overseerd");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "build",
        "--compile",
        "--env=disable",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--root",
        ".",
        "--outfile",
        executable,
        "apps/control/src/main.ts",
        "packages/brain-operator/src/codemode-worker.ts",
      ],
      {
        cwd: projectRoot,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (!build.success) {
      throw new Error(
        `bun build --compile failed (${build.exitCode}):\n${build.stderr.toString().trim()}`,
      );
    }

    const tempSubdir = join(runDir, "tmp");
    await mkdir(tempSubdir, { recursive: true });
    const run = Bun.spawnSync([executable, "onepassword", "check-wasm"], {
      cwd: runDir,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: runDir,
        TMPDIR: tempSubdir,
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        http_proxy: trap.url,
        https_proxy: trap.url,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!run.success) {
      throw new Error(
        `compiled overseerd onepassword check-wasm failed (${run.exitCode}):\nstdout: ${run.stdout.toString().trim()}\nstderr: ${run.stderr.toString().trim()}`,
      );
    }
    if (trap.attempts > 0) {
      throw new Error(`Expected 0 outbound connections, saw ${trap.attempts}`);
    }

    const stdout = run.stdout.toString().trim();
    const parsed = JSON.parse(stdout) as CheckWasmResult;
    if (!parsed.ok) throw new Error(`check-wasm did not return ok=true: ${stdout}`);
    if (!parsed.info.compiled) throw new Error(`Expected compiled=true, got: ${stdout}`);
    if (!parsed.info.coreWasmPath.startsWith("/$bunfs/")) {
      throw new Error(`Expected embedded /$bunfs/ coreWasmPath, got: ${parsed.info.coreWasmPath}`);
    }
    if (parsed.info.loadedFromPath !== parsed.info.coreWasmPath) {
      throw new Error(
        `Expected loadedFromPath (${parsed.info.loadedFromPath}) to match embedded coreWasmPath (${parsed.info.coreWasmPath})`,
      );
    }
    if (!parsed.info.embeddedWasmBytes || parsed.info.embeddedWasmBytes < 1_000_000) {
      throw new Error(
        `Expected embedded core_bg.wasm (>1MB), got: ${String(parsed.info.embeddedWasmBytes)}`,
      );
    }
    if (!parsed.hasDesktopAuth || !parsed.invalidRefRejected || parsed.generatedLength !== 16) {
      throw new Error(`WASM verification assertions failed: ${stdout}`);
    }

    console.log(
      `compiled 1Password WASM gate PASSED: embedded ${parsed.info.coreWasmPath} (${parsed.info.embeddedWasmBytes} bytes), DesktopAuth exported, validateSecretReference + generatePassword verified, 0 outbound connections`,
    );
    return parsed;
  } finally {
    trap.stop();
    await rm(buildDir, { recursive: true, force: true });
    await rm(runDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runOnePasswordCompiledSmoke();
}
