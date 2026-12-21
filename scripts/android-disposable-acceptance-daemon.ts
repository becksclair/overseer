import { Database } from "bun:sqlite";
import { createT3OperatorManager } from "../apps/control/src/t3-operator-manager.ts";
import type { OperatorTarget } from "../packages/operator-contract/src/index.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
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

export async function cleanupDisposableAcceptanceResources<Binding>(options: {
  removeRoute(): Promise<void>;
  stopDaemon(): Promise<void>;
  readBindings(): Promise<Binding[]>;
  deleteThread(binding: Binding): Promise<void>;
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
  let bindings: Binding[] = [];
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

async function disposableTailnetRoute() {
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
  return { hostname, httpsPort };
}

export async function startDisposableAndroidAcceptanceDaemon(
  repositoryRoot: string,
  options: {
    displayName?: string;
    emulatorLoopback?: boolean;
    acceptanceDelegationInstruction?: string;
    apparitionLab?: string;
    spanishLab?: boolean;
  } = {},
): Promise<{
  enrollmentPayload: string;
  daemonPort: number;
  database: string;
  diagnostics(): { stdout: string; stderr: string };
  cleanup(): Promise<void>;
}> {
  if (options.apparitionLab && !options.emulatorLoopback)
    throw new Error("Scene lab requires an emulator");
  const normalizedRepositoryRoot = resolve(repositoryRoot);
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const daemonPort = reservation.port;
  reservation.stop(true);
  const route = options.emulatorLoopback ? undefined : await disposableTailnetRoute();
  const temporary = await mkdtemp(join(tmpdir(), "overseer-android-acceptance-"));
  const database = join(temporary, "overseer.sqlite");
  const controlToken = secret();

  const labEnv: Record<string, string> = {};
  if (options.apparitionLab) {
    try {
      const { loadSelftestBrainEnv } = await import("./voice-selftest.ts");
      const { setupApparitionLab } = await import("./apparition-lab.ts");
      Object.assign(labEnv, await loadSelftestBrainEnv({ currentEnv: {} }), {
        HOME: temporary,
        OVERSEER_LIVE_CONTEXT_BRIEFING: "0",
      });
      if (
        labEnv.OVERSEER_OPERATOR_DRIVER !== "brain" ||
        !labEnv.OVERSEER_BRAIN_MODEL?.includes("deepseek-v4p1-flash")
      )
        throw new Error("Lab requires a metered Brain");
      await setupApparitionLab(temporary, options.apparitionLab);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }
  const daemon = Bun.spawn(
    [
      process.execPath,
      ...(options.apparitionLab ? ["--no-env-file"] : []),
      "run",
      "apps/control/src/main.ts",
    ],
    {
      cwd: normalizedRepositoryRoot,
      env: {
        ...process.env,
        OVERSEER_OPERATOR_DRIVER: "t3",
        ...labEnv,
        OVERSEER_HOST: "127.0.0.1",
        OVERSEER_PORT: String(daemonPort),
        OVERSEER_CONTROL_TOKEN: controlToken,
        OVERSEER_DATABASE: database,
        OVERSEER_PHONE_MCP_CONFIG: join(temporary, "phone-mcp.json"),
        OVERSEER_PROJECT_DIR: normalizedRepositoryRoot,
        ...(options.emulatorLoopback ? { OVERSEER_BACKGROUND_CHECKS: "0" } : {}),
        OVERSEER_ACCEPTANCE_TRACE_CONTROL: "1",
        ...(options.acceptanceDelegationInstruction
          ? {
              OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION: options.acceptanceDelegationInstruction,
            }
          : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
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
        if (!routeCreated || !route) return;
        const { httpsPort } = route;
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
        if (!(await Bun.file(database).exists())) return [];
        const ledger = new Database(database, { readonly: true });
        try {
          return ledger
            .query<
              {
                projectId: string;
                threadId: string;
                instanceId: string;
                model: string;
                variant: string;
              },
              []
            >(
              "SELECT directory AS projectId, opencode_session_id AS threadId, provider_id AS instanceId, model_id AS model, variant FROM operator_thread_bindings WHERE agent = 't3'",
            )
            .all();
        } finally {
          ledger.close();
        }
      },
      async deleteThread(binding) {
        const manager = await createT3OperatorManager({
          credentialPath: process.env.OVERSEER_T3_CREDENTIAL,
          origin: process.env.OVERSEER_T3_ORIGIN,
          projectId: binding.projectId,
          workspaceRoot:
            process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator"),
        });
        const target: OperatorTarget = {
          projectId: binding.projectId,
          threadId: binding.threadId,
          model: {
            instanceId: binding.instanceId,
            model: binding.model,
            options: JSON.parse(binding.variant),
          },
        };
        const deleted = await manager.deleteTarget(target);
        if (deleted.kind !== "verified-absent") throw new Error(deleted.reason);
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
      if (daemon.exitCode !== null)
        throw new Error(`Disposable daemon exited: ${daemonStderr.trim()}`);
      if ((await fetch(`${base}/health`).catch(() => undefined))?.ok) break;
      await Bun.sleep(100);
    }
    if (!(await fetch(`${base}/health`).catch(() => undefined))?.ok)
      throw new Error("Disposable Overseer daemon did not become ready");
    let origin = `https://127.0.0.1:${daemonPort}/`;
    if (route) {
      const { hostname, httpsPort } = route;
      await run([
        "tailscale",
        "serve",
        "--bg",
        "--yes",
        `--https=${httpsPort}`,
        `http://127.0.0.1:${daemonPort}`,
      ]);
      routeCreated = true;
      origin = `https://${hostname}:${httpsPort}/`;
      const routeDeadline = Date.now() + 15_000;
      while (Date.now() < routeDeadline) {
        if ((await fetch(new URL("/health", origin)).catch(() => undefined))?.ok) break;
        await Bun.sleep(100);
      }
      if (!(await fetch(new URL("/health", origin)).catch(() => undefined))?.ok)
        throw new Error("Disposable Tailnet HTTPS route did not become ready");
    }
    if (options.apparitionLab) {
      if (options.spanishLab) {
        const url = new URL("/v1/settings/defaults", base);
        const headers = {
          authorization: "Bearer " + controlToken,
          "content-type": "application/json",
        };
        const defaults = await fetch(url, { headers, redirect: "error" });
        if (!defaults.ok) throw new Error("Cannot read lab settings");
        const { revision, settings } = (await defaults.json()) as {
          revision: number;
          settings: { realtime: { voice?: string } };
        };
        delete settings.realtime.voice;
        const changed = await fetch(url, {
          method: "PATCH",
          headers,
          redirect: "error",
          body: JSON.stringify({
            expectedRevision: revision,
            settings: { ...settings, persona_id: "marta" },
          }),
        });
        if (!changed.ok) throw new Error("Cannot select Spanish lab persona");
      }
      for (const [operation, fields] of [
        ["enable", { enabled: true }],
        ["permission", { permissionTier: "allow_low_risk" }],
      ] as const) {
        const response = await fetch(new URL("/v1/plugins/" + operation, base), {
          method: "POST",
          headers: { authorization: "Bearer " + controlToken, "content-type": "application/json" },
          body: JSON.stringify({ plugin: "apparition", ...fields }),
        });
        if (!response.ok) throw new Error("Cannot configure the isolated lab");
      }
    }
    const ticket = await fetch(new URL("/v1/android/enrollment-tickets", base), {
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
      database,
      daemonPort,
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
