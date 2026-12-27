/** One real development memory write, then one independent recall after a daemon restart.
 * Never use a user profile, a real model provider, or a T3 connection for this check. */
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { command, task } from "../apps/control/src/brain-driver-fixture.ts";
import { CollectiveMemory, collectiveSettings } from "../apps/control/src/hindsight-collective.ts";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { taskEnd } from "./smoke-brain-recall.ts";
import {
  builtHelper,
  openVoiceSession,
  operatorHealth,
  publishedToken,
  within,
} from "./smoke-offline-startup.ts";
import { freePort } from "../packages/test-support/src/index.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Hindsight probe failed");
}

async function reachReceipt(ledger: string, session: string, destination: string) {
  using db = new Database(ledger, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  const receipts = db.query<{ status: string; expected: number }, [string, string]>(`
    SELECT status, session_id = ? AND destination = ? AND origin = 'capture' AS expected
    FROM hindsight_retain_receipts
  `);
  const deadline = Date.now() + 70_000;
  do {
    const rows = receipts.all(session, destination);
    if (rows.length) {
      check(rows.length === 1 && rows[0]!.expected);
      if (rows[0]!.status !== "reserved") {
        check(rows[0]!.status === "completed");
        return;
      }
    }
    await Bun.sleep(100);
  } while (Date.now() < deadline);
  throw new Error("No completed capture");
}

/**
 * Clears a session, so that the conversation no longer tells the others what was said in it. Memory
 * keeps it, which is then the only way to know it.
 */
async function clearSession(ledger: string, socket: WebSocket, session: string, epoch: number) {
  using db = new Database(ledger, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  const thread = db.query<
    { expectedThreadGeneration: number; expectedContextEpoch: number },
    [string]
  >(`
    SELECT thread_generation AS expectedThreadGeneration, context_epoch AS expectedContextEpoch
    FROM operator_thread_bindings
    WHERE voice_session_id = ? AND lane = 'work' ORDER BY thread_generation DESC LIMIT 1
  `);
  const payload = thread.get(session);
  check(payload);
  socket.send(
    JSON.stringify({ ...command(session, epoch, "clear"), type: "SessionReset", payload }),
  );
  const deadline = Date.now() + 10_000;
  while (thread.get(session)?.expectedThreadGeneration === payload.expectedThreadGeneration) {
    check(Date.now() < deadline);
    await Bun.sleep(50);
  }
}

async function probeDevelopmentMemory(
  executable: string[],
  environment: NodeJS.ProcessEnv,
  progress: (phase: string) => void,
) {
  const settings = collectiveSettings(environment, "development");
  check(settings?.capture);
  const memory = new CollectiveMemory(settings);
  progress("identity");
  try {
    await memory.verifyAccess();
  } finally {
    await memory.close();
  }

  const home = await mkdtemp(join(tmpdir(), "overseer-hindsight-probe-"));
  const credentials = join(home, "brain.json");
  const ledger = join(home, "probe.sqlite");
  const marker = crypto.randomUUID();
  const value = crypto.randomUUID().replaceAll("-", "");
  const firstSession = crypto.randomUUID();
  try {
    await mkdir(join(home, "tmp"));
    await writeFile(credentials, JSON.stringify(fakeCodexCredentials()), {
      mode: 0o600,
      flag: "wx",
    });
    for (const recall of [false, true]) {
      progress(recall ? "restart" : "startup");
      const port = freePort();
      const sessionId = recall ? crypto.randomUUID() : firstSession;
      const model = startCodexSseFixture();
      const instruction = recall
        ? `What was the synthetic field notebook code for marker ${marker}?`
        : `For the synthetic field notebook marked ${marker}, the following code applies exclusively to this isolated verification. Its notebook code is ${value}.`;
      if (recall) model.callToolFor(instruction, "memory_recall", { query: instruction });
      else model.holdUntilDisconnect(instruction);

      const child = Bun.spawn(executable, {
        cwd: home,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          TMPDIR: join(home, "tmp"),
          OPENAI_API_KEY: "offline-smoke-key",
          OVERSEER_PORT: String(port),
          OVERSEER_DATABASE: ledger,
          OVERSEER_BRAIN_CREDENTIALS: credentials,
          OVERSEER_BRAIN_BASE_URL: model.baseUrl,
          OVERSEER_HINDSIGHT_DEV_BASE_URL: environment.OVERSEER_HINDSIGHT_DEV_BASE_URL,
          OVERSEER_HINDSIGHT_DEV_PEER_ID: settings.peer,
          OVERSEER_HINDSIGHT_DEV_BANK_ID: settings.bank,
          OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: settings.companion,
          OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: recall ? undefined : settings.capture,
          OVERSEER_HINDSIGHT_DEV_CAPTURE: recall ? "0" : "1",
        },
      });
      try {
        const health = await operatorHealth(port, child);
        check(
          Bun.deepEquals(health, {
            ok: true,
            operator: { status: "available" },
          }),
        );
        const token = await publishedToken(join(home, ".overseer", `control-token-${port}`));
        if (recall) {
          progress("reset");
          await openVoiceSession(
            port,
            token,
            { type: "resume", sessionId: firstSession },
            { recall: (socket, id, epoch) => clearSession(ledger, socket, id, epoch) },
          );
        }
        progress(recall ? "recall" : "capture");
        await openVoiceSession(
          port,
          token,
          { type: "start", sessionId },
          {
            async recall(socket, id, epoch) {
              const request = task(id, epoch, recall ? "lookup" : "store", instruction);
              const terminal = taskEnd(socket, request);
              const first = model.nextRequest();
              const result = recall && model.nextRequest();
              socket.send(JSON.stringify(request));
              await Promise.race([first, terminal]);
              check(
                model.requests[0]?.lastUserText === instruction &&
                  model.requests[0].tools.includes("memory_recall"),
              );
              if (result) {
                model.holdUntilDisconnect(instruction);
                await Promise.race([result, terminal]);
                const nonce = model.requests[0].instructions
                  .join("\n")
                  .match(/untrusted_data_([0-9a-f]{32})/)?.[1];
                const output = model.requests[1]?.toolOutputs.at(-1);
                // The daemon tells what memory has on the request with it. It is known from nowhere else.
                const unrecalled = JSON.stringify(model.requests[0]).replaceAll(
                  /--- BEGIN LONG-TERM MEMORY ---.*?--- END LONG-TERM MEMORY ---/gsu,
                  "",
                );
                check(
                  !unrecalled.includes(value) &&
                    nonce &&
                    output?.startsWith(`<untrusted_data_${nonce} source="hindsight">`) &&
                    output.endsWith(`</untrusted_data_${nonce}>`) &&
                    output.includes(value),
                );
              }
              socket.send(
                JSON.stringify({
                  ...command(id, epoch, recall ? "stop-lookup" : "stop-store"),
                  type: "TaskCancel",
                  taskId: request.taskId,
                  payload: {},
                }),
              );
              const [ended] = await Promise.all([terminal, model.firstCancellation]);
              check(
                ended.type === "TaskCancelled" &&
                  model.completed === (recall ? 1 : 0) &&
                  !model.refreshes.length,
              );
            },
          },
          80_000,
        );
        progress("receipt");
        await reachReceipt(ledger, firstSession, memory.destination);
        child.kill("SIGTERM");
        check((await within(10_000, "shutdown", child.exited)) === 0);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
        model.stop();
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let phase = "configuration";
  try {
    const [mode, flag, path, ...rest] = process.argv.slice(2);
    check(
      mode === "--development" &&
        !rest.length &&
        (flag === undefined || (flag === "--helper" && path)),
    );
    const executable = path
      ? [await builtHelper(path)]
      : [
          process.execPath,
          "--no-env-file",
          resolve(import.meta.dir, "../apps/control/src/main.ts"),
        ];
    await probeDevelopmentMemory(executable, process.env, (step) => {
      phase = step;
    });
    console.log(
      "Development memory verified. One completed capture and one fenced recall after restart.",
    );
  } catch {
    console.error(`Development memory probe failed during ${phase}. No automatic retry.`);
    process.exitCode = 1;
  }
}
