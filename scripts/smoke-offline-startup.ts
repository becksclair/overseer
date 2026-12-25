/**
 * Check that overseerd starts and serves with no T3 Code credential, both compiled the way the
 * Mac app ships it and from source: /health, and a voice session started and resumed over the
 * control socket. A second isolated start uses the default Brain driver and checks a Hindsight
 * recall over loopback, cancelling the task after the result reaches the model fixture.
 *
 * Each run uses an empty temporary directory as its working directory and HOME, so it never
 * reads the user's ~/.overseer, a T3 credential or the repository's .env. OpenAI gets a dummy
 * key, and HTTP(S)_PROXY points at a local listener that counts connection attempts. The
 * check fails if anything tried to reach the network through it.
 *
 * `--helper <path>` checks one already built helper instead, such as
 * `dist/mac/Overseer.app/Contents/Helpers/overseerd`; a relative path is resolved from the working
 * directory. `release:mac` runs the same check on the helper
 * it extracts from the ZIP it just built.
 *
 * Usage: bun run smoke:offline-startup [--helper <path to Contents/Helpers/overseerd>]
 */
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { verifyOnePasswordWasmCore } from "../apps/control/src/onepassword-sdk-loader.ts";
import { startBrainRecall } from "./smoke-brain-recall.ts";
import { freePort, GIVE_UP_MS } from "../packages/test-support/src/index.ts";

const EXPECTED_HEALTH = {
  ok: true,
  operator: { status: "unavailable", reason: "credential-missing" },
};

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

export async function within<T>(milliseconds: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} took over ${milliseconds} ms`)),
      milliseconds,
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * GETs a loopback URL and returns its JSON body, or undefined. Uses node:http, not fetch: Bun's fetch
 * sends even loopback requests through an inherited HTTP(S)_PROXY, and this check's own traffic must
 * reach the daemon directly whatever proxy the caller has.
 */
export function loopbackJson(url: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolveBody) => {
    let settled = false;
    const settle = (body: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolveBody(body);
    };
    // No agent: with NODE_USE_ENV_PROXY set, Bun's default agent would honour the proxy too.
    const request = get(url, { agent: false }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        settle(undefined);
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("error", () => settle(undefined));
      response.on("end", () => {
        try {
          settle(JSON.parse(body));
        } catch {
          settle(undefined);
        }
      });
    });
    // An absolute deadline through the end of the body: node:http's own timeout counts only idle
    // time, so a reply that keeps trickling would outlast it.
    const deadline = setTimeout(() => {
      request.destroy();
      settle(undefined);
    }, timeoutMs);
    request.on("error", () => settle(undefined));
  });
}

export async function operatorHealth(port: number, daemon: Bun.Subprocess) {
  for (const deadline = Date.now() + GIVE_UP_MS; ; await Bun.sleep(50)) {
    if (daemon.exitCode !== null) throw new Error(`overseerd exited with ${daemon.exitCode}`);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("/health did not report the operator");
    // The deadline also bounds reading the body, so a stalled reply ends at the deadline.
    const body = (await within(
      remaining,
      "/health",
      loopbackJson(`http://127.0.0.1:${port}/health`, remaining),
    ).catch(() => undefined)) as { operator?: { status?: string } } | undefined;
    if (body && body.operator?.status !== "connecting") return body;
  }
}

/**
 * Open a desktop voice session over the control socket and return its connection epoch once the
 * daemon has recorded it ready. A resume replays the earlier SessionReady, flagged as a replay.
 */
export async function openVoiceSession(
  port: number,
  token: string,
  bootstrap: { type: "start" | "resume"; sessionId: string },
  brain?: Pick<Awaited<ReturnType<typeof startBrainRecall>>, "recall">,
  timeoutMs = GIVE_UP_MS,
): Promise<number> {
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new BunWebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: { authorization: `Bearer ${token}` },
  });
  try {
    const ready = new Promise<number>((resolveSession, reject) => {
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
    const epoch = await within(GIVE_UP_MS, `session ${bootstrap.type}`, ready);
    if (brain)
      await within(
        timeoutMs,
        "Brain recall and cancellation",
        brain.recall(socket, bootstrap.sessionId, epoch),
      );
    return epoch;
  } finally {
    socket.close();
  }
}

/** The token file is renamed into place whole, so it can be read as soon as it exists. */
export async function publishedToken(path: string, daemon?: Bun.Subprocess): Promise<string> {
  for (const deadline = Date.now() + GIVE_UP_MS; ; await Bun.sleep(50)) {
    try {
      return (await readFile(path, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const missing = "the control token was not published";
      if (daemon && daemon.exitCode !== null)
        throw new Error(`${missing}: overseerd exited with ${daemon.exitCode}`, { cause: error });
      if (Date.now() > deadline) throw new Error(missing, { cause: error });
    }
  }
}

/**
 * Start `command` as overseerd from an empty temporary HOME, working directory and TMPDIR, and
 * check it serves /health and a voice session, exits cleanly on SIGTERM, and makes no outbound
 * connection. The temporary directory is removed whether or not the check passes.
 */
export async function smoke(mode: string, command: string[]): Promise<void> {
  await startAndResume(mode, command, false);
  await startAndResume(`${mode} (Brain)`, command, true);
  await checkOnePasswordWasm(mode, command);
}

type OnePasswordCheck = Awaited<ReturnType<typeof verifyOnePasswordWasmCore>>;

async function checkOnePasswordWasm(mode: string, command: string[]): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "overseerd-op-wasm-"));
  let trap: ReturnType<typeof connectionTrap> | undefined;
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const temporary = join(home, "tmp");
    await mkdir(temporary);
    trap = connectionTrap();
    child = Bun.spawn([...command, "onepassword", "check-wasm"], {
      cwd: home,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        TMPDIR: temporary,
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        http_proxy: trap.url,
        https_proxy: trap.url,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await within(
      GIVE_UP_MS,
      `${mode} 1Password WASM check`,
      Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]),
    );
    if (exitCode !== 0) {
      throw new Error(`onepassword check-wasm exited with ${exitCode}: ${stderr.trim()}`);
    }
    const { ok, hasDesktopAuth, generatedLength, invalidRefRejected, info } = JSON.parse(
      stdout.trim(),
    ) as OnePasswordCheck;
    if (!ok || !hasDesktopAuth || !invalidRefRejected || generatedLength !== 16) {
      throw new Error(`unexpected onepassword check-wasm output: ${stdout.trim()}`);
    }
    // A compiled daemon must load the core it embeds, never one found in a node_modules nearby.
    const embedded =
      info.compiled &&
      info.coreWasmPath.startsWith("/$bunfs/") &&
      info.loadedFromPath === info.coreWasmPath &&
      (info.embeddedWasmBytes ?? 0) >= 1_000_000;
    if (mode !== "source" && !embedded) {
      throw new Error(`compiled helper did not load embedded core_bg.wasm: ${stdout.trim()}`);
    }
    if (trap.attempts > 0) {
      throw new Error(
        `${trap.attempts} outbound connections attempted during 1Password WASM check`,
      );
    }
    console.log(
      `${mode}: 1Password WASM core verified offline (${info.loadedFromPath ?? "source"})`,
    );
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    trap?.stop();
    await rm(home, { recursive: true, force: true });
  }
}

async function startAndResume(mode: string, command: string[], checkBrain: boolean) {
  const home = await mkdtemp(join(tmpdir(), "overseerd-offline-"));
  // Everything after the directory exists is undone below, even a spawn that throws.
  let trap: ReturnType<typeof connectionTrap> | undefined;
  let daemon: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let output: Promise<[string, string]> | undefined;
  try {
    using cleanup = new DisposableStack();
    const temporary = join(home, "tmp");
    await mkdir(temporary);
    const brain = checkBrain ? await startBrainRecall(home, cleanup) : undefined;
    const port = freePort();
    trap = connectionTrap();
    daemon = Bun.spawn(command, {
      cwd: home,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        TMPDIR: temporary,
        OPENAI_API_KEY: "offline-smoke-key",
        OVERSEER_OPERATOR_DRIVER: "t3",
        OVERSEER_BACKGROUND_INSTANCE: "codexo",
        OVERSEER_PORT: String(port),
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        http_proxy: trap.url,
        https_proxy: trap.url,
        ...brain?.environment,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    output = Promise.all([new Response(daemon.stdout).text(), new Response(daemon.stderr).text()]);
    const health = await operatorHealth(port, daemon);
    if (!Bun.deepEquals(health, EXPECTED_HEALTH))
      throw new Error(`/health returned ${JSON.stringify(health)}`);
    // The daemon publishes its control token under HOME after it starts serving /health.
    const token = await publishedToken(join(home, ".overseer", `control-token-${port}`), daemon);
    const sessionId = crypto.randomUUID();
    const started = await openVoiceSession(port, token, { type: "start", sessionId });
    const resumed = await openVoiceSession(port, token, { type: "resume", sessionId }, brain);
    if (resumed !== started + 1)
      throw new Error(`resume returned epoch ${resumed} after start's ${started}`);
    daemon.kill("SIGTERM");
    const exitCode = await within(GIVE_UP_MS, "SIGTERM", daemon.exited);
    if (exitCode !== 0) throw new Error(`overseerd exited with ${exitCode} after SIGTERM`);
    if (trap.attempts > 0) throw new Error(`${trap.attempts} outbound connections were attempted`);
    brain?.verify();
    console.log(
      `${mode}: /health ${JSON.stringify(health)}; voice session started and resumed; ${brain ? "Hindsight recall returned and task cancelled; " : ""}SIGTERM exit 0; no outbound connections`,
    );
  } catch (error) {
    if (daemon && daemon.exitCode === null) daemon.kill("SIGKILL");
    // A descendant still holding the pipes must not keep the failure from being reported.
    const [stdout, stderr] = output
      ? await within(5_000, "reading overseerd's output", output).catch(() => ["", ""])
      : ["", ""];
    console.error(`${mode} failed.\n--- stdout\n${stdout}--- stderr\n${stderr}`);
    throw error;
  } finally {
    trap?.stop();
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The real path of a built helper given to `--helper`: an existing executable regular file named
 * overseerd in an app bundle's Contents/Helpers (macOS) or Overseer/Helpers beside
 * Resources/overseerd (Linux).
 */
export async function builtHelper(path: string): Promise<string> {
  const helper = await realpath(resolve(path)).catch(() => {
    throw new Error(`--helper ${path} does not exist`);
  });
  if (!(await stat(helper)).isFile() || basename(helper) !== "overseerd")
    throw new Error("--helper must name a built overseerd file");
  await access(helper, constants.X_OK).catch(() => {
    throw new Error("--helper must be executable");
  });
  const helpersDir = dirname(helper);
  const bundleRoot = dirname(helpersDir);
  const isMacBundle = basename(helpersDir) === "Helpers" && basename(bundleRoot) === "Contents";
  const isLinuxBundle =
    basename(helpersDir) === "Helpers" &&
    (basename(bundleRoot) === "Overseer" || basename(bundleRoot) === "overseer") &&
    Boolean(
      (await stat(join(bundleRoot, "Resources/overseerd")).catch(() => undefined))?.isDirectory(),
    );
  if (!isMacBundle && !isLinuxBundle) {
    throw new Error(
      "--helper must be the overseerd in an app bundle's Contents/Helpers or Overseer/Helpers beside Resources/overseerd",
    );
  }
  return helper;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === "--helper") {
    await smoke("helper", [await builtHelper(args[1]!)]);
  } else if (args.length === 0) {
    // Loaded here only, so build-mac-app can import this file without a cycle.
    const { buildBundledDaemon } = await import("./build-mac-app.ts");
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
  } else {
    throw new Error("Usage: bun run smoke:offline-startup [--helper <path>]");
  }
}
