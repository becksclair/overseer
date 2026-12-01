/**
 * Check that overseerd starts and serves with no T3 Code credential, both compiled the way the
 * Mac app ships it and from source: /health, and a voice session started and resumed over the
 * control socket.
 *
 * Each run uses an empty temporary directory as its working directory and HOME, so it never
 * reads the user's ~/.overseer, a T3 credential or the repository's .env. OpenAI gets a dummy
 * key, and HTTP(S)_PROXY points at a local listener that counts connection attempts. The
 * check fails if anything tried to reach the network through it.
 *
 * Usage: bun run smoke:offline-startup
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBundledDaemon } from "./build-mac-app.ts";

const EXPECTED_HEALTH = {
  ok: true,
  operator: { status: "unavailable", reason: "credential-missing" },
};

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

/** A proxy that accepts nothing: it only counts who tried to connect. */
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

async function within<T>(milliseconds: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} took over ${milliseconds} ms`)),
      milliseconds,
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function operatorHealth(port: number, daemon: Bun.Subprocess) {
  for (const deadline = Date.now() + 30_000; ; await Bun.sleep(50)) {
    if (daemon.exitCode !== null) throw new Error(`overseerd exited with ${daemon.exitCode}`);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("/health did not report the operator in 30 s");
    // The signal also bounds reading the body, so a stalled reply ends at the deadline.
    const body = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(remaining),
    })
      .then((response) => (response.ok ? response.json() : undefined))
      .catch(() => undefined);
    if (body && body.operator?.status !== "connecting") return body;
  }
}

/**
 * Open a desktop voice session over the control socket and return its connection epoch once the
 * daemon has recorded it ready. A resume replays the earlier SessionReady, flagged as a replay.
 */
async function openVoiceSession(
  port: number,
  token: string,
  bootstrap: { type: "start" | "resume"; sessionId: string },
): Promise<number> {
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new BunWebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: { authorization: `Bearer ${token}` },
  });
  try {
    return await new Promise<number>((resolveSession, reject) => {
      socket.addEventListener("open", () =>
        socket.send(JSON.stringify({ ...bootstrap, provider: "openai", owner: "desktop" })),
      );
      let epoch = 0;
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message.type === "session") epoch = message.connectionEpoch;
        if (
          message.type === "event" &&
          !message.replay &&
          message.event.type === "SessionReady" &&
          message.event.connectionEpoch === epoch
        )
          resolveSession(epoch);
        if (message.type === "error")
          reject(new Error(`${bootstrap.type} was refused: ${message.error.message}`));
      });
      socket.addEventListener("error", () => reject(new Error("the control socket failed")));
      socket.addEventListener("close", (event) =>
        reject(new Error(`the control socket closed with ${event.code}`)),
      );
    });
  } finally {
    socket.close();
  }
}

/** The token file is renamed into place whole, so it can be read as soon as it exists. */
async function publishedToken(path: string): Promise<string> {
  for (const deadline = Date.now() + 5_000; ; await Bun.sleep(50)) {
    try {
      return (await readFile(path, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (Date.now() > deadline)
        throw new Error("the control token was not published within 5000 ms", { cause: error });
    }
  }
}

async function smoke(mode: string, command: string[]): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "overseerd-offline-"));
  const port = freePort();
  const trap = connectionTrap();
  const daemon = Bun.spawn(command, {
    cwd: home,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      OPENAI_API_KEY: "offline-smoke-key",
      OVERSEER_PORT: String(port),
      HTTP_PROXY: trap.url,
      HTTPS_PROXY: trap.url,
      http_proxy: trap.url,
      https_proxy: trap.url,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([
    new Response(daemon.stdout).text(),
    new Response(daemon.stderr).text(),
  ]);
  try {
    const health = await operatorHealth(port, daemon);
    if (!Bun.deepEquals(health, EXPECTED_HEALTH))
      throw new Error(`/health returned ${JSON.stringify(health)}`);
    // The daemon publishes its control token under HOME after it starts serving /health.
    const token = await publishedToken(join(home, ".overseer", `control-token-${port}`));
    const sessionId = crypto.randomUUID();
    const started = await within(
      5_000,
      "starting a voice session",
      openVoiceSession(port, token, { type: "start", sessionId }),
    );
    const resumed = await within(
      5_000,
      "resuming the voice session",
      openVoiceSession(port, token, { type: "resume", sessionId }),
    );
    if (resumed !== started + 1)
      throw new Error(`resume returned epoch ${resumed} after start's ${started}`);
    daemon.kill("SIGTERM");
    const exitCode = await within(10_000, "SIGTERM", daemon.exited);
    if (exitCode !== 0) throw new Error(`overseerd exited with ${exitCode} after SIGTERM`);
    if (trap.attempts > 0) throw new Error(`${trap.attempts} outbound connections were attempted`);
    console.log(
      `${mode}: /health ${JSON.stringify(health)}; voice session started and resumed; SIGTERM exit 0; no outbound connections`,
    );
  } catch (error) {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    const [stdout, stderr] = await output;
    console.error(`${mode} failed.\n--- stdout\n${stdout}--- stderr\n${stderr}`);
    throw error;
  } finally {
    trap.stop();
    await rm(home, { recursive: true, force: true });
  }
}

const build = await mkdtemp(join(tmpdir(), "overseerd-offline-build-"));
try {
  await smoke("compiled", [await buildBundledDaemon(join(build, "Contents"))]);
  await smoke("source", [
    process.execPath,
    resolve(import.meta.dir, "../apps/control/src/main.ts"),
  ]);
} finally {
  await rm(build, { recursive: true, force: true });
}
