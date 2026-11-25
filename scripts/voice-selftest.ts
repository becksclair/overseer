/**
 * Scripted voice call against the real stack, with no human and no microphone.
 *
 * Starts an isolated overseerd (own port, ledger and token) and the desktop app with a scripted
 * microphone, speaks each `--say` line with macOS `say`, waits for the conversation to settle
 * after each one, hangs up, and writes what happened (timeline, ledger events, T3 thread) to
 * `.overseer/voice-selftest/<timestamp>/report.json`.
 *
 * Usage: bun run voice:selftest --say "First thing to say" [--say "Second"] [options]
 *   --voice <name>         macOS voice for `say` (default: system voice)
 *   --turn-timeout-s <n>   give up on a turn after n seconds (default 120)
 *   --quiet-ms <n>         a turn is over after this long idle (default 4000)
 *   --no-build             reuse apps/desktop/dist instead of rebuilding it
 *
 * Needs T3 Code running and signed in (`bun run t3:sign-in`) and OPENAI_API_KEY (env or .env).
 * The operator runs with full access: keep prompts read-only.
 */
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");

type TimelineEntry = { label: string; text: string; kind: string };
type Snapshot = { activity: string; working: boolean; entries: TimelineEntry[]; errors: string[] };

function options(argv: string[]) {
  const says: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--no-build") flags.add(argument);
    else if (argument === "--say") says.push(argv[++index] ?? "");
    else if (argument.startsWith("--")) values.set(argument, argv[++index] ?? "");
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  if (says.length === 0 || says.some((line) => !line.trim()))
    throw new Error('Give at least one --say "<what to say>"');
  // A NaN timeout would disable every deadline in `until` and hang the run.
  const numeric = (name: string, fallback: number) => {
    const value = Number(values.get(name) ?? fallback);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} needs a number`);
    return value;
  };
  return {
    says,
    voice: values.get("--voice"),
    turnTimeoutMs: numeric("--turn-timeout-s", 120) * 1_000,
    quietMs: numeric("--quiet-ms", 4_000),
    build: !flags.has("--no-build"),
  };
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? done(address.port) : fail(new Error("no port")),
      );
    });
  });
}

async function until<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(300);
  }
}

/** Speak a line with macOS `say` into a WAV file and return it as base64. */
async function synthesize(text: string, path: string, voice?: string): Promise<string> {
  const command = [
    "say",
    ...(voice ? ["-v", voice] : []),
    "--file-format=WAVE",
    "--data-format=LEI16@24000",
    "-o",
    path,
    text,
  ];
  const result = Bun.spawnSync(command, { stderr: "pipe" });
  if (!result.success) throw new Error(`say failed: ${result.stderr.toString().trim()}`);
  return Buffer.from(await readFile(path)).toString("base64");
}

/** A Chrome DevTools session on the desktop app's main page. */
async function attach(debugPort: number) {
  const target = await until("the desktop window", 30_000, async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => undefined);
    const pages = response?.ok
      ? ((await response.json()) as Array<{
          type: string;
          url: string;
          webSocketDebuggerUrl: string;
        }>)
      : [];
    return pages.find((page) => page.type === "page" && page.url.includes("renderer.html"));
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", fail, { once: true });
  });
  let nextId = 0;
  const waiting = new Map<number, { done: (message: any) => void; fail: (error: Error) => void }>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.id)?.done(message);
    waiting.delete(message.id);
  });
  // If the app goes away, fail pending calls instead of waiting on them forever.
  socket.addEventListener("close", () => {
    for (const { fail } of waiting.values()) fail(new Error("The desktop app page closed"));
    waiting.clear();
  });
  return {
    async evaluate<T>(expression: string): Promise<T> {
      if (socket.readyState !== WebSocket.OPEN) throw new Error("The desktop app page closed");
      const id = ++nextId;
      const reply = await new Promise<any>((done, fail) => {
        waiting.set(id, { done, fail });
        socket.send(
          JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
      const details = reply.result?.exceptionDetails;
      if (reply.error || details)
        throw new Error(
          `Page script failed: ${reply.error?.message ?? details.exception?.description ?? details.text}`,
        );
      return reply.result.result.value as T;
    },
    close: () => socket.close(),
  };
}

const SNAPSHOT = `({
  activity: document.querySelector("#activity-label")?.textContent ?? "",
  // The status line stays up showing the outcome after a task ends.
  working:
    document.querySelector("#work-status")?.hidden === false &&
    !["Completed", "Failed", "Cancelled"].includes(document.querySelector("#work-status").textContent),
  entries: [...document.querySelectorAll("#timeline .entry")].map((entry) => ({
    label: entry.querySelector(".entry__label")?.textContent ?? "",
    text: entry.querySelector(".entry__text")?.textContent ?? "",
    kind: entry.dataset.kind ?? "",
  })),
  errors: window.__selftestErrors ?? [],
})`;

/** Voice-provider events with times relative to the first one. */
const TRACE = `(() => {
  const trace = window.overseerSyntheticMic?.trace ?? [];
  return trace.map((event) => ({ ...event, at: event.at - trace[0].at }));
})()`;

async function main() {
  const selected = options(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const evidence = join(projectRoot, ".overseer/voice-selftest", stamp);
  const scratch = await mkdtemp(join(tmpdir(), "overseer-voice-selftest-"));
  const database = join(scratch, "ledger.sqlite");
  await mkdir(evidence, { recursive: true });
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), turns: [] };
  let page: Awaited<ReturnType<typeof attach>> | undefined;
  let failure: unknown;
  const stopChildren = async () => {
    for (const child of children.toReversed()) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(5_000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  };
  // Children outlive this process if it is killed, so stop them on a signal too.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      page?.close();
      void stopChildren()
        .then(() => rm(scratch, { recursive: true, force: true }))
        .finally(() => process.exit(1));
    });
  try {
    if (selected.build) {
      const build = Bun.spawnSync(["bun", "run", "--cwd", "apps/desktop", "build"], {
        cwd: projectRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!build.success) throw new Error(`Desktop build failed: ${build.stderr.toString()}`);
    }
    const revision = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: projectRoot });
    const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: projectRoot });
    report.source = {
      revision: revision.stdout.toString().trim(),
      dirty: dirty.stdout.toString().trim().length > 0,
    };

    const [controlPort, debugPort] = [await freePort(), await freePort()];
    const token = crypto.randomUUID();
    const daemonLog = Bun.file(join(evidence, "daemon.log"));
    children.push(
      Bun.spawn(["bun", "run", "apps/control/src/main.ts"], {
        cwd: projectRoot,
        env: {
          ...process.env,
          OVERSEER_PORT: String(controlPort),
          OVERSEER_DATABASE: database,
          OVERSEER_CONTROL_TOKEN: token,
        },
        stdout: daemonLog,
        stderr: daemonLog,
      }),
    );
    await until("overseerd to listen", 30_000, async () => {
      if (children[0]!.exitCode !== null)
        throw new Error(`overseerd exited: ${await daemonLog.text()}`);
      return (await daemonLog.text().catch(() => "")).includes("overseerd listening")
        ? true
        : undefined;
    });

    const electron = (
      (await import(resolve(projectRoot, "apps/desktop/node_modules/electron/index.js"))) as {
        default: string;
      }
    ).default;
    const desktopLog = Bun.file(join(evidence, "desktop.log"));
    children.push(
      Bun.spawn(
        [
          electron,
          resolve(projectRoot, "apps/desktop"),
          `--user-data-dir=${join(scratch, "electron")}`,
          `--remote-debugging-port=${debugPort}`,
          "--synthetic-mic",
          "--mute-audio",
        ],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            OVERSEER_CONTROL_URL: `ws://127.0.0.1:${controlPort}/v1/control`,
            OVERSEER_CONTROL_TOKEN: token,
          },
          stdout: desktopLog,
          stderr: desktopLog,
        },
      ),
    );
    page = await attach(debugPort);
    const snapshot = () => page!.evaluate<Snapshot>(SNAPSHOT);
    /** Wait until the call has been idle (listening, no work) for the quiet period. */
    const settle = async (minimumEntries: number, timeoutMs: number) => {
      let quietSince: number | undefined;
      return until("the conversation to settle", timeoutMs, async () => {
        const now = await snapshot();
        const idle =
          now.activity === "listening" && !now.working && now.entries.length >= minimumEntries;
        quietSince = idle ? (quietSince ?? Date.now()) : undefined;
        return quietSince !== undefined && Date.now() - quietSince >= selected.quietMs
          ? now
          : undefined;
      });
    };

    await until("the app to load", 30_000, async () =>
      (await page!.evaluate<boolean>(
        `document.readyState === "complete" && document.querySelector("#start-session")?.disabled === false`,
      ))
        ? true
        : undefined,
    );
    await page.evaluate(`(() => {
      window.__selftestErrors = [];
      window.addEventListener("error", (event) => window.__selftestErrors.push(String(event.error ?? event.message)));
      window.addEventListener("unhandledrejection", (event) => window.__selftestErrors.push(String(event.reason)));
      document.querySelector("#start-session").click();
    })()`);
    await until("the call to connect", 30_000, async () =>
      (await snapshot()).activity === "listening" ? true : undefined,
    );
    let seen = (await settle(0, 30_000)).entries;
    report.opening = seen;

    for (const [index, text] of selected.says.entries()) {
      const clip = await synthesize(text, join(scratch, `say-${index}.wav`), selected.voice);
      const startedAt = Date.now();
      await page.evaluate(`window.overseerSyntheticMic.speak(${JSON.stringify(clip)})`);
      const after = await settle(seen.length + 1, selected.turnTimeoutMs);
      (report.turns as unknown[]).push({
        said: text,
        tookMs: Date.now() - startedAt,
        heard: after.entries.slice(seen.length),
      });
      seen = after.entries;
    }

    await page.evaluate(`document.querySelector("#start-session").click()`);
    await until("the call to end", 20_000, async () =>
      (await snapshot()).activity === "Ready" ? true : undefined,
    );
    report.pageErrors = (await snapshot()).errors;
    report.voiceEvents = await page.evaluate(TRACE);
  } catch (error) {
    failure = error;
    report.error = error instanceof Error ? error.message : String(error);
    report.lastSnapshot = await page?.evaluate<Snapshot>(SNAPSHOT).catch(() => undefined);
    report.voiceEvents ??= await page?.evaluate(TRACE).catch(() => undefined);
    // Hang up anyway, so the daemon can settle the operator thread before it is stopped.
    await page
      ?.evaluate(
        `document.querySelector("#activity-label")?.textContent !== "Ready" && document.querySelector("#start-session").click()`,
      )
      .catch(() => undefined);
  }
  // The daemon settles the operator thread on hang-up, polling every few seconds. After a
  // failed turn the operator may still be working, so give it longer to finish.
  await Bun.sleep(failure ? 25_000 : 8_000);
  try {
    const ledger = new Database(database, { readonly: true });
    report.events = ledger
      .query<{ sequence: number; event_type: string; payload: string | null }, []>(
        "SELECT sequence, event_type, json_extract(envelope_json, '$.payload') AS payload FROM session_events ORDER BY created_at, sequence",
      )
      .all()
      .map((row) => ({
        sequence: row.sequence,
        type: row.event_type,
        payload: row.payload ? (JSON.parse(row.payload) as unknown) : null,
      }));
    report.operatorThreads = ledger
      .query<{ thread: string }, []>(
        "SELECT opencode_session_id AS thread FROM operator_thread_bindings",
      )
      .all()
      .map((row) => row.thread);
    ledger.close();
  } catch (error) {
    // No ledger means the daemon never got as far as creating it.
    report.ledgerError = error instanceof Error ? error.message : String(error);
  } finally {
    page?.close();
    await stopChildren();
    await rm(scratch, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    await writeFile(join(evidence, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }

  for (const turn of report.turns as Array<{
    said: string;
    tookMs: number;
    heard: TimelineEntry[];
  }>) {
    console.log(`\nSAID   ${turn.said}   (${(turn.tookMs / 1_000).toFixed(1)} s)`);
    for (const entry of turn.heard)
      console.log(`${entry.label.toUpperCase().padEnd(6)} ${entry.text}`);
  }
  console.log(`\nEvidence: ${evidence}`);
  if (failure) {
    console.error(`FAILED: ${report.error}`);
    process.exit(1);
  }
}

await main();
