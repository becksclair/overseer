import { Database } from "bun:sqlite";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import {
  OpenCodeOperatorManager,
  stableOperatorTarget,
} from "../packages/opencode-operator/src/index.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function secret() {
  return randomBytes(32).toString("base64url");
}

function retainTail(current: string, chunk: Uint8Array) {
  return `${current}${new TextDecoder().decode(chunk)}`.slice(-4_000);
}

async function drain(stream: ReadableStream<Uint8Array>, append: (chunk: Uint8Array) => void) {
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    append(value);
  }
}

async function run(command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `Disposable route command failed (${JSON.stringify({
        command: command.slice(0, 3),
        code,
        stdout: stdout.slice(-500),
        stderr: stderr.slice(-500),
      })})`,
    );
  return stdout;
}

export async function cleanupDisposableAcceptanceResources(options: {
  removeRoute(): Promise<void>;
  stopDaemon(): Promise<void>;
  readBindings(): Promise<Array<{ opencode_session_id: string; directory: string }>>;
  deleteThread(binding: { opencode_session_id: string; directory: string }): Promise<void>;
  removeTemporary(): Promise<void>;
}) {
  const failures: unknown[] = [];
  for (const operation of [options.removeRoute, options.stopDaemon]) {
    try {
      await operation();
    } catch (error) {
      failures.push(error);
    }
  }
  let bindings: Array<{ opencode_session_id: string; directory: string }> = [];
  try {
    bindings = await options.readBindings();
  } catch (error) {
    failures.push(error);
  }
  for (const binding of bindings) {
    try {
      await options.deleteThread(binding);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) {
    try {
      await options.removeTemporary();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Disposable Android acceptance cleanup failed");
}

export async function startDisposableAndroidAcceptanceDaemon(
  repositoryRoot: string,
  options: {
    displayName?: string;
    acceptanceDelegationInstruction?: string;
  } = {},
): Promise<{
  enrollmentPayload: string;
  diagnostics(): { stdout: string; stderr: string };
  cleanup(): Promise<void>;
}> {
  const normalizedRepositoryRoot = resolve(repositoryRoot);
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const daemonPort = reservation.port;
  reservation.stop(true);
  const status = JSON.parse(
    await new Response(Bun.spawn(["tailscale", "status", "--json"]).stdout).text(),
  ) as { Self?: { DNSName?: string } };
  const hostname = status.Self?.DNSName?.replace(/\.$/, "");
  if (!hostname) throw new Error("Tailnet DNS identity is unavailable");
  const serveStatus = JSON.parse(
    await new Response(Bun.spawn(["tailscale", "serve", "status", "--json"]).stdout).text(),
  ) as { TCP?: Record<string, unknown> };
  const occupied = new Set(Object.keys(serveStatus.TCP ?? {}));
  const httpsPort = Array.from({ length: 1_000 }, (_, index) => String(20_000 + index)).find(
    (port) => !occupied.has(port),
  );
  if (!httpsPort) throw new Error("No disposable Tailnet HTTPS port is available");
  const temporary = await mkdtemp(join(tmpdir(), "overseer-android-physical-"));
  const database = join(temporary, "overseer.sqlite");
  const controlToken = secret();

  const daemon = Bun.spawn(["bun", "run", "--cwd", "apps/control", "start"], {
    cwd: normalizedRepositoryRoot,
    env: {
      ...process.env,
      OVERSEER_HOST: "127.0.0.1",
      OVERSEER_PORT: String(daemonPort),
      OVERSEER_CONTROL_TOKEN: controlToken,
      OVERSEER_DATABASE: database,
      OVERSEER_PROJECT_DIR: normalizedRepositoryRoot,
      OVERSEER_OPERATOR_PROFILE: "development",
      OVERSEER_ACCEPTANCE_TRACE_CONTROL: "1",
      ...(options.acceptanceDelegationInstruction
        ? {
            OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION: options.acceptanceDelegationInstruction,
          }
        : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let daemonStdout = "";
  let daemonStderr = "";
  void drain(daemon.stdout, (chunk) => {
    daemonStdout = retainTail(daemonStdout, chunk);
  });
  void drain(daemon.stderr, (chunk) => {
    daemonStderr = retainTail(daemonStderr, chunk);
  });
  let routeCreated = false;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = cleanupDisposableAcceptanceResources({
      async removeRoute() {
        if (!routeCreated) return;
        await run(["tailscale", "serve", "--yes", `--https=${httpsPort}`, "off"]);
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const routeStatus = JSON.parse(await run(["tailscale", "serve", "status", "--json"])) as {
            TCP?: Record<string, unknown>;
          };
          if (!(String(httpsPort) in (routeStatus.TCP ?? {}))) {
            routeCreated = false;
            return;
          }
          await Bun.sleep(100);
        }
        throw new Error("Disposable Tailnet route remained after cleanup");
      },
      async stopDaemon() {
        if (daemon.exitCode === null) daemon.kill("SIGTERM");
        await daemon.exited;
      },
      async readBindings() {
        const ledger = new Database(database, { readonly: true });
        try {
          return ledger
            .query<{ opencode_session_id: string; directory: string }, []>(
              "SELECT opencode_session_id, directory FROM operator_thread_bindings",
            )
            .all();
        } finally {
          ledger.close();
        }
      },
      async deleteThread(binding) {
        const client = createOpencodeClient({
          baseUrl: process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595",
        });
        const manager = new OpenCodeOperatorManager(client, binding.directory, "development");
        const deleted = await manager.deleteTarget(
          stableOperatorTarget(binding.directory, binding.opencode_session_id, "development"),
        );
        if (deleted.kind !== "verified-absent")
          throw new Error("Disposable OpenCode thread deletion was not verified");
      },
      async removeTemporary() {
        await rm(temporary, { recursive: true, force: true });
      },
    });
    try {
      await cleanupPromise;
    } catch (error) {
      cleanupPromise = undefined;
      throw error;
    }
  };

  try {
    const base = `http://127.0.0.1:${daemonPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if ((await fetch(`${base}/health`).catch(() => undefined))?.ok) break;
      await Bun.sleep(100);
    }
    if (!(await fetch(`${base}/health`).catch(() => undefined))?.ok)
      throw new Error("Disposable Overseer daemon did not become ready");
    await run([
      "tailscale",
      "serve",
      "--bg",
      "--yes",
      `--https=${httpsPort}`,
      `http://127.0.0.1:${daemonPort}`,
    ]);
    routeCreated = true;
    const origin = `https://${hostname}:${httpsPort}/`;
    const routeDeadline = Date.now() + 15_000;
    while (Date.now() < routeDeadline) {
      if ((await fetch(new URL("/health", origin)).catch(() => undefined))?.ok) break;
      await Bun.sleep(100);
    }
    if (!(await fetch(new URL("/health", origin)).catch(() => undefined))?.ok)
      throw new Error("Disposable Tailnet HTTPS route did not become ready");
    const ticket = await fetch(new URL("/v1/android/enrollment-tickets", origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${controlToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        origin,
        displayName: options.displayName ?? "Gemini physical acceptance",
      }),
    });
    if (!ticket.ok) throw new Error("Disposable enrollment artifact issuance failed");
    const envelope = (await ticket.json()) as { payload?: unknown };
    if (typeof envelope.payload !== "string")
      throw new Error("Disposable enrollment artifact is invalid");
    return {
      enrollmentPayload: envelope.payload,
      diagnostics: () => ({ stdout: daemonStdout, stderr: daemonStderr }),
      cleanup,
    };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new Error("Disposable Android acceptance startup and cleanup failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
}
