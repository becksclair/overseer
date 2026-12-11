/**
 * Gate 0.5: Pi `openai-codex` WebSocket transport preflight, compiled, against a local mock.
 *
 *   bun spikes/minimal-harness/src/gate-05-transport.ts          # deterministic, local mock only
 *   bun spikes/minimal-harness/src/gate-05-transport.ts --live   # opt-in real Codex WebSocket turn
 *
 * Compiles src/transport-client.ts with the flags scripts/build-mac-app.ts uses for overseerd,
 * runs it from an empty directory against src/codex-ws-mock.ts, and times how long each process
 * stays alive after its work is done. `raw` and `unref` record what pinned Pi does on its own;
 * they are reported, not asserted, so a Pi bump that changes them shows up in the output. The
 * `wrapper` run is the gate.
 *
 * `--live` runs only the compiled `live` client against chatgpt.com with the spike credential,
 * read-only. It fails with LIVE_AUTH_EXPIRED, before any request, when that credential has expired.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCodexMock } from "./codex-ws-mock.ts";
import { check } from "./harness.ts";

const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];
const EXPECTED_BETA = "responses_websockets=2026-02-06";
const EXIT_DEADLINE_MS = 3_000;

type Run = {
  status: number | null;
  result?: Record<string, any>;
  /** Milliseconds from SETTLED to natural exit, or null if killed at the deadline. */
  exitAfterSettledMs: number | null;
  openSocketsAtSettled?: number;
  stderr: string;
};

function runClient(
  binary: string,
  cwd: string,
  mode: string,
  mock?: ReturnType<typeof startCodexMock>,
) {
  return new Promise<Run>((resolve) => {
    const child = spawn(binary, [mode], {
      cwd,
      env: mock
        ? { PATH: "/usr/bin:/bin", HOME: cwd, CODEX_MOCK_URL: mock.url }
        : {
            PATH: "/usr/bin:/bin",
            HOME: process.env.HOME ?? "",
            ...(process.env.SPIKE_CODEX_MODEL && {
              SPIKE_CODEX_MODEL: process.env.SPIKE_CODEX_MODEL,
            }),
          },
    });
    let stdout = "";
    let stderr = "";
    let settledAt: number | undefined;
    let exitedAt: number | undefined;
    let socketCheck: Promise<number | undefined> = Promise.resolve(undefined);
    let killed = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const overall = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      stdout += d;
      if (settledAt === undefined && stdout.includes("SETTLED")) {
        settledAt = performance.now();
        deadline = setTimeout(() => {
          killed = true;
          child.kill("SIGKILL");
        }, EXIT_DEADLINE_MS);
        // Close frames are asynchronous; give them a moment to land on the server.
        if (mock) {
          socketCheck = (async () => {
            for (let i = 0; i < 20 && mock.openSockets() > 0; i++) await Bun.sleep(25);
            return mock.openSockets();
          })();
        }
      }
    });
    child.on("exit", () => (exitedAt = performance.now()));
    // "close" fires after the process exited and its stdio drained.
    child.on("close", async (status) => {
      clearTimeout(overall);
      clearTimeout(deadline);
      const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
      resolve({
        status,
        result: line ? JSON.parse(line.slice(7)) : undefined,
        exitAfterSettledMs:
          settledAt === undefined || exitedAt === undefined || killed
            ? null
            : Math.round(exitedAt - settledAt),
        openSocketsAtSettled: await socketCheck,
        stderr: stderr.trim().slice(0, 600),
      });
    });
  });
}

type GateResult = Promise<string[]>;

const sameList = (actual: unknown, expected: string[]) =>
  JSON.stringify(actual) === JSON.stringify(expected);

/** Real Codex, opt-in. Returns the names of failed assertions. */
async function liveGate(binary: string, work: string, compileMs: number): GateResult {
  const run = await runClient(binary, work, "live");
  if (run.status === 3) {
    // The client refused before any request; the live check stays unverified.
    const code = run.stderr.match(/^LIVE_AUTH_[A-Z]+/)?.[0] ?? "LIVE_AUTH_UNUSABLE";
    console.log(JSON.stringify({ gate: "0.5 transport live", unverified: code }));
    return [`live credential unusable (${code})`];
  }
  const r = run.result ?? {};
  const assertions: Record<string, boolean> = {
    "multi-turn answers": r.turns?.every((t: any) => t.stopReason === "stop" && t.answered),
    "connectionsReused >= 1": r.afterReuse?.connectionsReused >= 1,
    "deltaRequests >= 1": r.afterReuse?.deltaRequests >= 1,
    "stayed on WebSocket": r.afterReuse?.websocketFailures === 0,
    "clean abort then follow-up":
      r.abort?.fired && r.abort.aborted.stopReason === "aborted" && r.abort.followUp.answered,
    "zero held ref timers after shutdown": r.heldTimersAfterShutdown === 0,
    [`natural exit within ${EXIT_DEADLINE_MS} ms`]:
      run.exitAfterSettledMs !== null && run.status === 0,
  };
  const failures = Object.entries(assertions)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  console.log(
    JSON.stringify(
      {
        gate: "0.5 transport live",
        bun: Bun.version,
        compileMs,
        turns: r.turns,
        counters: r.afterReuse,
        abort: r.abort,
        exitAfterSettledMs: run.exitAfterSettledMs,
        assertions,
        // Provider error text stays out of the output; rerun locally to inspect a failure.
        status: run.status,
      },
      null,
      2,
    ),
  );
  return failures;
}

/** Local mock: raw and unref are evidence, wrapper is asserted. */
async function deterministicGate(binary: string, work: string, compileMs: number): GateResult {
  const runs: Record<string, Run & { betaValues: string[]; transports: string[] }> = {};
  for (const mode of ["raw", "unref", "wrapper"]) {
    const mock = startCodexMock();
    try {
      const run = await runClient(binary, work, mode, mock);
      runs[mode] = {
        ...run,
        betaValues: [...new Set(mock.betaHeaders.map(String))],
        transports: mock.requests.map((r) =>
          r.previousResponseId ? `${r.transport}+delta` : r.transport,
        ),
      };
    } finally {
      mock.stop();
    }
  }

  const w = runs.wrapper!;
  const r = w.result ?? {};
  const assertions: Record<string, boolean> = {
    "every run completed": Object.values(runs).every((run) => run.result !== undefined),
    "upgrade header value on the wire": Object.values(runs).every(
      (run) => run.betaValues.length === 1 && run.betaValues[0] === EXPECTED_BETA,
    ),
    "multi-turn answers": r.turns?.every((t: any) => t.stopReason === "stop" && t.answered),
    "connectionsReused >= 1": r.afterReuse?.connectionsReused >= 1,
    "deltaRequests >= 1": r.afterReuse?.deltaRequests >= 1,
    "transient blip falls back to SSE and answers":
      r.recovery?.blip.stopReason === "stop" &&
      r.recovery.blip.answered &&
      r.recovery.pinnedAfterBlip,
    "stays on SSE until backoff elapses": sameList(r.recovery?.beforeBackoffWire, ["sse"]),
    "recovers to WebSocket after backoff":
      r.recovery?.recovered.stopReason === "stop" &&
      sameList(r.recovery.recoveredWire, ["websocket"]) &&
      r.recovery.onSseAfterRecovery === false,
    "recovery resets only its own session": r.recovery?.bystanderStillPinned === true,
    "recovery is bounded":
      r.bounded?.stopReasons.every((s: string) => s === "stop") &&
      r.bounded.counters.recoveries === 3 &&
      r.bounded.counters.recoveryExhausted === 1 &&
      sameList(r.bounded.exhaustedWire, ["sse"]),
    "aborted probe does not refill retries":
      r.probe?.aborted.fired &&
      r.probe.aborted.stopReason === "aborted" &&
      sameList(r.probe.wireAfterFirstBackoff, ["sse"]),
    "completed probe refills retries":
      r.refill?.dropAfterProbe.stopReason === "stop" &&
      r.refill.pinnedAfterDrop === true &&
      sameList(r.refill.wireAfterFirstBackoff, ["websocket"]),
    "close releases only its session":
      r.close?.beforeClose.heldTimers === 2 &&
      r.close.beforeClose.openSockets === 2 &&
      r.close.afterClose.heldTimers === 1 &&
      r.close.afterClose.openSockets === 1 &&
      r.close.afterClose.statsLeft === false &&
      r.close.keeperTurn.answered &&
      r.close.keeperReused,
    "clean abort then follow-up":
      r.abort?.fired && r.abort.aborted.stopReason === "aborted" && r.abort.followUp.answered,
    "zero held ref timers after shutdown": r.heldTimersAfterShutdown === 0,
    "Pi stats dropped on close": r.statsLeftAfterShutdown === 0,
    "no open sockets after shutdown": w.openSocketsAtSettled === 0,
    [`natural exit within ${EXIT_DEADLINE_MS} ms`]: w.exitAfterSettledMs !== null && w.status === 0,
  };
  const failures = Object.entries(assertions)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  const raw = runs.raw!.result ?? {};
  console.log(
    JSON.stringify(
      {
        gate: "0.5 transport",
        bun: Bun.version,
        compileMs,
        observedOnPinnedPi: {
          upgradeHeader: { name: "openai-beta", values: runs.raw!.betaValues },
          rawHeldTimersAtExit: raw.heldTimersAtExit,
          rawExitAfterSettledMs: runs.raw!.exitAfterSettledMs,
          rawPinnedAfterOneBlip: raw.afterBlip?.websocketFallbackActive,
          rawTransports: runs.raw!.transports,
          unrefHeldTimersAtExit: runs.unref!.result?.heldTimersAtExit,
          unrefExitAfterSettledMs: runs.unref!.exitAfterSettledMs,
        },
        wrapper: {
          transports: w.transports,
          exitAfterSettledMs: w.exitAfterSettledMs,
          openSocketsAtSettled: w.openSocketsAtSettled,
          counters: r.bounded?.counters,
          abortCounters: r.abort?.counters,
          heldTimersBeforeShutdown: r.heldTimersBeforeShutdown,
        },
        assertions,
        stderr: Object.fromEntries(
          Object.entries(runs)
            .filter(([, run]) => run.stderr)
            .map(([mode, run]) => [mode, run.stderr]),
        ),
      },
      null,
      2,
    ),
  );
  return failures;
}

const work = await mkdtemp(join(tmpdir(), "spike-transport-"));
let failures: string[];
try {
  const binary = join(work, "transport-client");
  const started = performance.now();
  const compiled = Bun.spawnSync([
    process.execPath,
    ...COMPILE_FLAGS,
    "--outfile",
    binary,
    join(import.meta.dir, "transport-client.ts"),
  ]);
  check(compiled.exitCode === 0, `compile: ${compiled.stderr.toString()}`);
  const compileMs = Math.round(performance.now() - started);
  failures = process.argv.includes("--live")
    ? await liveGate(binary, work, compileMs)
    : await deterministicGate(binary, work, compileMs);
} finally {
  await rm(work, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`gate 0.5 failed: ${failures.join("; ")}`);
  process.exitCode = 1;
}
