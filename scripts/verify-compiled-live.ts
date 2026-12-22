/**
 * Check a shipped overseerd's Codex sign-in against OpenAI's real OAuth token endpoint, which the
 * offline smoke replaces with a fixture. Run by hand; no release step or CI job calls it.
 *
 * The signed helper is copied to a private temporary directory, where it runs with an empty HOME
 * and no inherited settings, so it has no Hindsight or T3 connection. Its HTTPS traffic goes
 * through a local tunnel that admits auth.openai.com and counts every other attempt. Tokens and
 * the daemon's output are never printed.
 *
 * oauth-sign-in  Creates PROFILE, holding a separate Codex grant for this check only. PROFILE must
 *                not exist, and must be outside ~/.codex and ~/.overseer. Answer "y", then approve
 *                the one-time device code in a browser within 15 minutes. A sign-in that is
 *                declined or fails removes PROFILE.
 * oauth          Marks PROFILE's grant expired and starts the helper, twice. Each start must
 *                refresh at auth.openai.com and use the new token. The second start spends the
 *                refresh token the first one saved. Model requests go to a local fixture, so no
 *                model is called.
 *
 * Keep PROFILE to check later releases without signing in again, and run one check on it at a
 * time. Deleting it removes the tokens from this Mac; the grant itself stays on the account.
 *
 * Usage: bun run verify:compiled-live oauth-sign-in --helper HELPER --profile PROFILE
 *        bun run verify:compiled-live oauth --helper HELPER --profile PROFILE
 */
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { command, task } from "../apps/control/src/brain-driver-fixture.ts";
import { startCodexSseFixture } from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { taskEnd } from "./smoke-brain-recall.ts";
import {
  builtHelper,
  openVoiceSession,
  operatorHealth,
  publishedToken,
  within,
} from "./smoke-offline-startup.ts";
import { freePort } from "../packages/test-support/src/index.ts";

const AUTH_HOST = "auth.openai.com:443";
const RELEASE_AUTHORITY = "Overseer Personal Release";
const PROFILE_MARKER = "overseer-compiled-gate";

/** Tests send the admitted host's traffic to a local TLS fixture the helper is told to trust. */
export type Rehearsal = { port: number; certificate: string };

type Grant = { type: "oauth"; access: string; refresh: string; expires: number };

/** An HTTPS proxy that tunnels to `allowed` (host:port) alone, and counts all other attempts. */
export async function startTunnel(allowed: string, rehearsal?: Rehearsal) {
  let admitted = 0;
  let refused = 0;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };
  const server = createServer((client) => {
    track(client);
    client.on("error", () => client.destroy());
    let head = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0 && head.length < 16_384) return;
      client.off("data", receive);
      if (/^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head.toString("latin1"))?.[1] !== allowed) {
        refused++;
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      admitted++;
      client.pause();
      const at = allowed.lastIndexOf(":");
      const upstream = rehearsal
        ? connect(rehearsal.port, "127.0.0.1")
        : connect(Number(allowed.slice(at + 1)), allowed.slice(0, at));
      track(upstream);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head.subarray(end + 4));
        client.pipe(upstream).pipe(client);
      });
    };
    client.on("data", receive);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    environment: {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
      ...(rehearsal && { NODE_EXTRA_CA_CERTS: rehearsal.certificate }),
    },
    get admitted() {
      return admitted;
    },
    get refused() {
      return refused;
    },
    stop() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** The only variables a helper sees: nothing is inherited from the caller. */
async function cleanEnvironment(home: string) {
  const temporary = join(home, "tmp");
  await mkdir(temporary, { recursive: true });
  return { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: temporary };
}

async function inPrivateDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  // mkdtemp creates it at 0700.
  const directory = await realpath(await mkdtemp(join(tmpdir(), "overseerd-live-")));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const digest = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

function codesign(...args: string[]) {
  const result = Bun.spawnSync(["codesign", ...args], { stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`codesign ${args[0]} refused the helper or its app`);
  return result.stderr.toString();
}

/** Copy a release-signed helper and its resources into `directory`, and confirm what was copied. */
export async function stageHelper(path: string, directory: string) {
  const source = await builtHelper(path);
  const contents = dirname(dirname(source));
  codesign("--verify", "--deep", "--strict", dirname(contents));

  const helper = join(directory, "Contents/Helpers/overseerd");
  await mkdir(dirname(helper), { recursive: true });
  await copyFile(source, helper);
  await cp(join(contents, "Resources/overseerd"), join(directory, "Contents/Resources/overseerd"), {
    recursive: true,
  });
  const sha256 = await digest(helper);
  if (sha256 !== (await digest(source))) throw new Error("The copied helper differs");
  codesign("--verify", "--strict", helper);
  const signature = codesign("-dvvv", helper);
  if (!signature.split("\n").includes(`Authority=${RELEASE_AUTHORITY}`))
    throw new Error(`The helper is not signed by ${RELEASE_AUTHORITY}`);

  const version = Bun.spawnSync([helper, "--version"], {
    cwd: directory,
    env: await cleanEnvironment(join(directory, "version")),
  });
  const cdhash = /^CDHash=(\w+)$/m.exec(signature)?.[1];
  return { helper, identity: { version: version.stdout.toString().trim(), sha256, cdhash } };
}

/** The credential in a profile made by `oauth-sign-in`; any other location is refused unread. */
async function profileCredential(profile: string) {
  const directory = await realpath(resolve(profile));
  const marker = await readFile(join(directory, PROFILE_MARKER), "utf8").catch(() => undefined);
  if (marker === undefined) throw new Error("--profile must come from oauth-sign-in");
  const path = join(directory, "brain-credentials.json");
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error("The profile's credential must be a file of its own");
  return path;
}

async function readGrant(path: string): Promise<Grant> {
  const grant = JSON.parse(await readFile(path, "utf8"))["openai-codex"];
  if (grant?.type !== "oauth" || !grant.access || !grant.refresh)
    throw new Error("The profile holds no Codex grant");
  return grant;
}

/** Only the local expiry changes, so the next use must refresh. No helper is running. */
async function expire(path: string, grant: Grant) {
  const temporary = `${path}.expired`;
  await writeFile(temporary, JSON.stringify({ "openai-codex": { ...grant, expires: 0 } }), {
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** Create a profile and have `helper` sign in to it. The caller's terminal shows the device code. */
export async function signIn(helper: string, profile: string) {
  const directory = resolve(profile);
  const parent = await realpath(dirname(directory));
  for (const name of [".codex", ".overseer"]) {
    const reserved = await realpath(join(homedir(), name)).catch(() => join(homedir(), name));
    if (parent === reserved || parent.startsWith(reserved + sep))
      throw new Error(`--profile must be outside ~/${name}`);
  }
  await mkdir(directory, { mode: 0o700 });
  let signedIn = false;
  const tunnel = await startTunnel(AUTH_HOST);
  try {
    const credentials = join(directory, "brain-credentials.json");
    await inPrivateDirectory(async (home) => {
      const child = Bun.spawn([helper, "--brain-sign-in"], {
        cwd: home,
        env: {
          ...(await cleanEnvironment(home)),
          ...tunnel.environment,
          OVERSEER_BRAIN_CREDENTIALS: credentials,
        },
        stdio: ["inherit", "inherit", "inherit"],
      });
      if ((await child.exited) !== 0) throw new Error("The sign-in did not complete");
    });
    // A declined sign-in exits normally without a file.
    await readGrant(credentials).catch(() => {
      throw new Error("The sign-in stored no grant");
    });
    await writeFile(join(directory, PROFILE_MARKER), "", { flag: "wx" });
    signedIn = true;
  } finally {
    tunnel.stop();
    if (!signedIn) await rm(directory, { recursive: true, force: true });
  }
}

/** Start the helper on an expired grant, run one Brain task to a held answer, and cancel it. */
async function refreshOnce(helper: string, credentials: string, rehearsal?: Rehearsal) {
  const before = await readGrant(credentials);
  await expire(credentials, before);
  using cleanup = new DisposableStack();
  const codex = startCodexSseFixture();
  cleanup.defer(codex.stop);
  const tunnel = await startTunnel(AUTH_HOST, rehearsal);
  cleanup.defer(tunnel.stop);

  const output = await inPrivateDirectory(async (home) => {
    const port = freePort();
    const daemon = Bun.spawn([helper], {
      cwd: home,
      env: {
        ...(await cleanEnvironment(home)),
        ...tunnel.environment,
        OPENAI_API_KEY: "compiled-live-unused-key",
        OVERSEER_PORT: String(port),
        OVERSEER_BRAIN_CREDENTIALS: credentials,
        OVERSEER_BRAIN_BASE_URL: codex.baseUrl,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = Promise.all([
      new Response(daemon.stdout).text(),
      new Response(daemon.stderr).text(),
    ]);
    try {
      await operatorHealth(port, daemon);
      const token = await publishedToken(join(home, ".overseer", `control-token-${port}`));
      const sessionId = crypto.randomUUID();
      await openVoiceSession(
        port,
        token,
        { type: "start", sessionId },
        {
          async recall(socket, session, epoch) {
            // The answer is held, then cancelled, so no reply text reaches the daemon's judges.
            const request = task(session, epoch, "refresh", "Synthetic refresh check");
            codex.holdUntilDisconnect(request.payload.instruction);
            const asked = codex.nextRequest();
            const ended = taskEnd(socket, request);
            socket.send(JSON.stringify(request));
            const early = await Promise.race([ended, asked]);
            if (early) throw new Error(`The task ended before a model request: ${early.type}`);
            socket.send(
              JSON.stringify({
                ...command(session, epoch, "stop"),
                type: "TaskCancel",
                taskId: request.taskId,
                payload: {},
              }),
            );
            if ((await ended).type !== "TaskCancelled")
              throw new Error("The task was not cancelled");
          },
        },
      );
      daemon.kill("SIGTERM");
      if ((await within(10_000, "SIGTERM", daemon.exited)) !== 0)
        throw new Error("overseerd did not exit cleanly");
      return (await within(5_000, "reading overseerd's output", text)).join("\n");
    } finally {
      // A failed check must not leave a daemon that could still write the grant.
      if (daemon.exitCode === null) {
        daemon.kill("SIGKILL");
        await daemon.exited;
      }
    }
  });

  const after = await readGrant(credentials);
  const checks = {
    "the token endpoint was reached": tunnel.admitted > 0,
    "no other host was contacted": tunnel.refused === 0,
    "a new access token was saved": after.access !== before.access,
    "the new token is unexpired": after.expires > Date.now(),
    "the credential is owner-only": ((await lstat(credentials)).mode & 0o777) === 0o600,
    "only the new token was sent":
      codex.requests.length === 1 && codex.requests[0]!.authorization === `Bearer ${after.access}`,
    "no token appeared in the output": ![before, after].some(
      (grant) => output.includes(grant.access) || output.includes(grant.refresh),
    ),
  };
  for (const [what, passed] of Object.entries(checks))
    if (!passed) throw new Error(`OAuth refresh check failed: ${what}`);
  return { refreshTokenRotated: after.refresh !== before.refresh };
}

export async function verifyOAuth(helper: string, profile: string, rehearsal?: Rehearsal) {
  const credentials = await profileCredential(profile);
  const first = await refreshOnce(helper, credentials, rehearsal);
  // A fresh process proves the first one saved a grant that OpenAI still accepts.
  const second = await refreshOnce(helper, credentials, rehearsal);
  return { refreshes: [first, second] };
}

if (import.meta.main) {
  const usage =
    "Usage: bun run verify:compiled-live oauth-sign-in|oauth --helper HELPER --profile PROFILE";
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { helper: { type: "string" }, profile: { type: "string" } },
  });
  const [mode] = positionals;
  const { helper: path, profile } = values;
  if (
    !path ||
    !profile ||
    positionals.length !== 1 ||
    (mode !== "oauth-sign-in" && mode !== "oauth")
  )
    throw new Error(usage);

  await inPrivateDirectory(async (directory) => {
    const { helper, identity } = await stageHelper(path, directory);
    console.log(JSON.stringify({ helper: identity }));
    if (mode === "oauth-sign-in") await signIn(helper, profile);
    else console.log(JSON.stringify({ oauth: await verifyOAuth(helper, profile) }));
  });
}
