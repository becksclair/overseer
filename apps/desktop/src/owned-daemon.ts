import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_CONTROL_URL, resolveDesktopControlRoute } from "./control-routing.ts";

export type OwnedDaemon = {
  ready: Promise<number>;
  /** Shared with this child only. Never sent to a renderer, a remote service or a token file. */
  desktopInstance: string;
  stop(): Promise<void>;
};

export function ownedControlTokenPath(directory: string, port: number): string {
  return join(
    directory,
    port === Number(new URL(DEFAULT_CONTROL_URL).port) ? "control-token" : `control-token-${port}`,
  );
}

/** Only the process we spawned may announce readiness or receive a shutdown signal. */
export function startOwnedDaemon({
  executable,
  directory,
  environment,
  onUnexpectedExit,
}: {
  executable: string;
  directory: string;
  environment: NodeJS.ProcessEnv;
  onUnexpectedExit(message: string): void;
}): OwnedDaemon {
  const desktopInstance = randomUUID();
  const env: NodeJS.ProcessEnv = { ...environment, OVERSEER_DESKTOP_INSTANCE: desktopInstance };
  if (env.OVERSEER_CONTROL_URL) {
    const { url } = resolveDesktopControlRoute(env, () => undefined);
    env.OVERSEER_PORT = new URL(url).port || "80";
  }
  const expectedPort = env.OVERSEER_PORT;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const child = spawn(executable, ["--desktop-owned"], {
    cwd: directory,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const errors = createInterface({ input: child.stderr });
  let diagnostic: string | undefined;
  errors.on("line", (line: string) => {
    console.error(line);
    if (/EADDRINUSE|port .* in use|address already in use/i.test(line))
      diagnostic =
        "The control port is already in use. Stop the standalone overseerd service before opening Overseer.";
    else if (/bun run t3:sign-in|--t3-sign-in/.test(line)) {
      const quotedPath = "'" + executable.replaceAll("'", "'\\''") + "'";
      diagnostic = `Sign in to T3 Code, then reopen Overseer. Run this command in Terminal:\n\n${quotedPath} --t3-sign-in`;
    } else if (line.includes("T3 Code is not reachable")) {
      diagnostic = "Start T3 Code, then reopen Overseer.";
    } else if (line.includes("OPENAI_API_KEY is required")) {
      diagnostic = "Set OPENAI_API_KEY in ~/.overseer/daemon.env, then reopen Overseer.";
    }
  });

  let listening = false;
  let stopping = false;
  const exited = new Promise<void>((resolve) => {
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
  });
  const ready = new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("The bundled overseerd timed out during startup.")),
      60_000,
    );
    lines.on("line", (line: string) => {
      const match = /^overseerd listening on 127\.0\.0\.1:(\d+)$/.exec(line);
      if (!match) {
        console.info(line);
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) return;
      const port = Number(match[1]);
      if (port < 1 || port > 65_535 || (expectedPort && port !== Number(expectedPort))) {
        reject(new Error("The bundled overseerd reported an unexpected control port."));
        return;
      }
      clearTimeout(timeout);
      listening = true;
      resolve(port);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (listening && !stopping)
        onUnexpectedExit(`The bundled overseerd stopped (${signal || `code ${code}`}).`);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      const detail = signal || `code ${code}`;
      const message = diagnostic ?? `The bundled overseerd stopped (${detail}).`;
      reject(new Error(message));
    });
  });
  return {
    ready,
    desktopInstance,
    stop() {
      if (!stopping) {
        stopping = true;
        child.stdin.end();
        // The daemon ends itself well before, also when the last words of a call hold it up.
        const kill = setTimeout(() => child.kill("SIGKILL"), 12_000);
        void exited.then(() => clearTimeout(kill));
      }
      return exited;
    },
  };
}
