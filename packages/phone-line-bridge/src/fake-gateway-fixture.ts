import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, until } from "@overseer/test-support";
import { pinnedHttpsRequest } from "./index.ts";

const SKY_PHONE_REPO = process.env.SKY_PHONE_REPO_DIR || "/Users/rclair/projects/sky-phone";

/** The gateway is built from a sky-phone checkout, so its tests need one and a Go toolchain. */
export const CAN_RUN_FAKE_GATEWAY =
  existsSync(join(SKY_PHONE_REPO, "cmd", "gateway", "main.go")) && Bun.which("go") !== null;

async function run(command: string[], cwd: string) {
  const child = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} failed (${code}): ${stderr}`);
  return stdout;
}

/** Start the real sky-phone gateway with fake cellular audio, TLS and auth, and pair a client. */
export async function startFakeGateway(name: string) {
  const workDir = mkdtempSync(join(tmpdir(), `${name}-`));
  const stateDir = join(workDir, "state");
  const adminSock = join(workDir, "admin.sock");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // `go run` does not pass signals on, so stopping it would leave the gateway running.
  const gateway = join(workDir, "gateway");
  await run(["go", "build", "-o", gateway, "./cmd/gateway"], SKY_PHONE_REPO).catch((error) => {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  });
  const port = freePort();
  let logs = "";

  const child = spawn(
    gateway,
    [
      "serve",
      "-addr",
      `127.0.0.1:${port}`,
      "-fake",
      "-tls",
      "-auth",
      "-state-dir",
      stateDir,
      "-admin-sock",
      adminSock,
      "-mdns=false",
    ],
    { cwd: SKY_PHONE_REPO, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });

  const stop = async () => {
    if (!child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    rmSync(workDir, { recursive: true, force: true });
  };

  try {
    const identity = await until(
      () =>
        existsSync(adminSock) &&
        /Device identity loaded: device_id=([a-zA-Z0-9_-]+) spki_sha256=([0-9a-f]{64})/.exec(logs),
      "the gateway's device identity",
      { timeoutMs: 30_000, intervalMs: 50 },
    );
    const [, deviceId, spkiSha256] = identity as unknown as [string, string, string];

    const paired = await run(
      [gateway, "pair", "-role", "audio", "-admin-sock", adminSock],
      workDir,
    );
    const code = /Pairing Code:\s*(\d{6})/.exec(paired)?.[1];
    if (!code) throw new Error(`Could not parse Pairing Code from output: ${paired}`);

    const redeem = await pinnedHttpsRequest({
      host: "127.0.0.1",
      port,
      pinnedSpkiSha256: spkiSha256,
      sni: "vocalis.local",
      method: "POST",
      path: "/api/pair/redeem",
      body: JSON.stringify({ code, name }),
    });
    if (redeem.status !== 200)
      throw new Error(`POST /api/pair/redeem failed (${redeem.status}): ${redeem.body}`);
    const { token: bearerToken } = JSON.parse(redeem.body) as { token?: string };
    if (!bearerToken) throw new Error(`Redeem response missing bearer token: ${redeem.body}`);

    return { workDir, stateDir, port, deviceId, spkiSha256, bearerToken, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const AUDIO_FILE = /\.(?:wav|pcm|m4a|mp3|ogg|opus|aac|flac)$/iu;

/** Every audio file under a directory. A call must leave none. */
export const findPersistedAudioFiles = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((file) => AUDIO_FILE.test(file))
        .map((file) => join(directory, file))
    : [];
