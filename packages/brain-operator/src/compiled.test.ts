import { afterAll, afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  fixtureCredentials,
  ROTATED_REFRESH,
  ROTATED_TOKEN,
  startCodexSseFixture,
} from "./testing/codex-sse-fixture.ts";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "./testing/completions-fixture.ts";
import {
  FIXTURE_ANTHROPIC_KEY,
  fixtureAnthropicCredentials,
  startAnthropicFixture,
} from "./testing/anthropic-fixture.ts";

// The flags scripts/build-mac-app.ts compiles overseerd with.
const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--aot",
  "--aot-allow-code-from-disk",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];
const EXIT_DEADLINE_MS = 3_000;

const work = await mkdtemp(join(tmpdir(), "brain-compiled-"));
afterAll(() => rm(work, { recursive: true, force: true }));
// Each binary is about 90 MB, and CI runs tests on a small tmpfs: keep only the current test's.
afterEach(async () => {
  for (const name of await readdir(work))
    await rm(join(work, name), { recursive: true, force: true });
});

test(
  "the compiled brain refreshes an expired credential once, runs a turn, a steer and an abort on it, then exits",
  async () => {
    const binary = join(work, "brain-smoke");
    const compiled = Bun.spawnSync([
      process.execPath,
      ...COMPILE_FLAGS,
      "--outfile",
      binary,
      join(import.meta.dir, "testing/compiled-smoke.ts"),
    ]);
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);

    const credentials = await fixtureCredentials(true, { expired: true });
    const fixture = startCodexSseFixture();
    // Paced so the steer lands while a run is streaming; the abort's answer waits for it.
    fixture.pace(20);
    fixture.holdUntilDisconnect("to abort");
    try {
      const child = spawn(binary, [], {
        cwd: work,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: work,
          BRAIN_BASE_URL: fixture.baseUrl,
          BRAIN_TOKEN_URL: fixture.tokenUrl,
          BRAIN_CREDENTIALS: credentials,
        },
      });
      let stdout = "";
      let stderr = "";
      let settledAt: number | undefined;
      let exitedAt: number | undefined;
      child.stdout.on("data", (d) => {
        stdout += d;
        if (settledAt === undefined && stdout.includes("SETTLED")) settledAt = performance.now();
      });
      child.stderr.on("data", (d) => (stderr += d));
      child.on("exit", () => (exitedAt = performance.now()));
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
      clearTimeout(killer);

      expect(stderr).toBe("");
      expect(status).toBe(0);
      const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
      const result = JSON.parse(line!.slice(7));
      expect(result.turn).toEqual({ texts: ["Echo: compiled hello"], terminal: "completed" });
      // The steer may join the first model call or the next one; either way it is answered last.
      expect(result.steer.texts.at(-1)).toBe("Echo: steered");
      expect(result.steer.terminal).toBe("completed");
      expect(result.abort).toEqual({ texts: [], terminal: "cancelled" });
      // The steer reached the model in order, after the prompt it steered.
      const steered = fixture.requests.find((r) => r.lastUserText === "steered");
      expect(steered?.userTexts.slice(-2)).toEqual(["slow", "steered"]);
      expect(fixture.requests.at(-1)?.lastUserText).toBe("to abort");
      // The provider saw the client go away mid-answer. The server can learn of it a little
      // after the child has exited, so the wait is bounded rather than immediate.
      for (const deadline = Date.now() + 2_000; fixture.cancelled === 0 && Date.now() < deadline;)
        await Bun.sleep(10);
      expect(fixture.cancelled).toBe(1);
      expect(exitedAt! - settledAt!).toBeLessThan(EXIT_DEADLINE_MS);

      // One refresh with the stored refresh token, before any model call, and nothing else left
      // the machine. Every later turn reused the rotated token instead of refreshing again.
      expect(result.outbound).toEqual([]);
      expect(fixture.refreshes).toEqual([
        { grantType: "refresh_token", refreshToken: "fixture-refresh" },
      ]);
      expect(fixture.requests.length).toBeGreaterThanOrEqual(3);
      for (const request of fixture.requests)
        expect(request.authorization).toBe(`Bearer ${ROTATED_TOKEN}`);
      const stored = JSON.parse(await Bun.file(credentials).text())["openai-codex"];
      expect(stored).toMatchObject({
        type: "oauth",
        access: ROTATED_TOKEN,
        refresh: ROTATED_REFRESH,
      });
      expect(stored.expires).toBeGreaterThan(Date.now());
    } finally {
      fixture.stop();
      await rm(dirname(credentials), { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "the compiled Ollama Cloud child sends its model, effort and own key, and nothing without it",
  async () => {
    const binary = join(work, "ollama-smoke");
    const compiled = Bun.spawnSync([
      process.execPath,
      ...COMPILE_FLAGS,
      "--outfile",
      binary,
      join(import.meta.dir, "testing/ollama-compiled-smoke.ts"),
    ]);
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);

    const fixture = startCompletionsFixture();
    const runBinary = async (env: Record<string, string>) => {
      const child = Bun.spawn([binary], {
        cwd: work,
        env: { PATH: "/usr/bin:/bin", HOME: work, OLLAMA_BASE_URL: fixture.baseUrl, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      clearTimeout(killer);
      expect(stderr).toBe("");
      expect(status).toBe(0);
      return JSON.parse(
        stdout
          .split("\n")
          .find((l) => l.startsWith("RESULT "))!
          .slice(7),
      );
    };
    const credentials = await fixtureOllamaCredentials();
    try {
      // An ambient key is never used: without its own file the child is refused unsent.
      expect(await runBinary({ OLLAMA_API_KEY: "ambient", OLLAMA_EFFORT: "low" })).toEqual({
        probe: "credential-missing",
        dispatched: "rejected",
        texts: [],
      });
      expect(fixture.requests).toHaveLength(0);

      for (const effort of ["low", "high"]) {
        expect(await runBinary({ OLLAMA_CREDENTIALS: credentials, OLLAMA_EFFORT: effort })).toEqual(
          {
            probe: "available",
            dispatched: "accepted",
            texts: ["Echo: compiled hello"],
            terminal: "completed",
          },
        );
        expect(fixture.requests.at(-1)).toMatchObject({
          model: "gpt-oss:120b",
          reasoningEffort: effort,
          authorization: "Bearer fixture-ollama-key",
          tools: 0,
        });
      }
      expect(fixture.requests).toHaveLength(2);
    } finally {
      fixture.stop();
      await rm(dirname(credentials), { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "the compiled Anthropic child sends its model, effort and own key, and nothing without it",
  async () => {
    const binary = join(work, "anthropic-smoke");
    const compiled = Bun.spawnSync([
      process.execPath,
      ...COMPILE_FLAGS,
      "--outfile",
      binary,
      join(import.meta.dir, "testing/anthropic-compiled-smoke.ts"),
    ]);
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);

    const fixture = startAnthropicFixture();
    const runBinary = async (env: Record<string, string>) => {
      const child = Bun.spawn([binary], {
        cwd: work,
        env: { PATH: "/usr/bin:/bin", HOME: work, ANTHROPIC_FIXTURE_URL: fixture.baseUrl, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      clearTimeout(killer);
      expect(stderr).toBe("");
      expect(status).toBe(0);
      return JSON.parse(
        stdout
          .split("\n")
          .find((l) => l.startsWith("RESULT "))!
          .slice(7),
      );
    };
    const credentials = await fixtureAnthropicCredentials();
    try {
      // Without its own file the child is refused unsent; beside an ambient key or token it is
      // refused even with its own file.
      expect(await runBinary({ ANTHROPIC_EFFORT: "low" })).toEqual({
        probe: "credential-missing",
        dispatched: "rejected",
        texts: [],
      });
      for (const ambient of [
        { ANTHROPIC_API_KEY: "sk-ant-api03-ambient-environment-key-0000" },
        { ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-ambient-subscription-token-0000" },
      ] as Record<string, string>[]) {
        expect(
          await runBinary({
            ...ambient,
            ANTHROPIC_CREDENTIALS: credentials,
            ANTHROPIC_EFFORT: "low",
          }),
        ).toEqual({ probe: "credential-invalid", dispatched: "rejected", texts: [] });
      }
      expect(fixture.requests).toHaveLength(0);

      for (const effort of ["low", "high"]) {
        expect(
          await runBinary({ ANTHROPIC_CREDENTIALS: credentials, ANTHROPIC_EFFORT: effort }),
        ).toEqual({
          probe: "available",
          dispatched: "accepted",
          texts: ["Echo: compiled hello"],
          terminal: "completed",
        });
        expect(fixture.requests.at(-1)).toMatchObject({
          model: "claude-haiku-5-5",
          outputConfig: { effort },
          apiKey: FIXTURE_ANTHROPIC_KEY,
          authorization: null,
          beta: null,
          fields: [
            "max_tokens",
            "messages",
            "model",
            "output_config",
            "stream",
            "system",
            "thinking",
          ],
        });
      }
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.stray).toBe(0);
    } finally {
      fixture.stop();
      await rm(dirname(credentials), { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "the compiled brain sign-in runs Pi's device-code flow, and sends nothing until consent",
  async () => {
    const binary = join(work, "sign-in-smoke");
    const compiled = Bun.spawnSync([
      process.execPath,
      ...COMPILE_FLAGS,
      "--outfile",
      binary,
      join(import.meta.dir, "testing/sign-in-compiled-smoke.ts"),
    ]);
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);

    const home = join(work, "home");
    const codex = join(home, ".codex");
    await mkdir(codex, { recursive: true, mode: 0o700 });
    await chmod(home, 0o700);
    // A Codex CLI sign-in stands beside it and must be left exactly as it was.
    const codexAuth = join(codex, "auth.json");
    await writeFile(codexAuth, '{"sentinel":true}', { mode: 0o600 });
    const destination = join(home, ".overseer", "brain-credentials.json");
    const runBinary = async (env: Record<string, string>) => {
      const child = Bun.spawn([binary], {
        cwd: work,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          SIGN_IN_DESTINATION: destination,
          SIGN_IN_CODEX: codex,
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      clearTimeout(killer);
      expect(stderr).toBe("");
      expect(status).toBe(0);
      return JSON.parse(
        stdout
          .split("\n")
          .find((l) => l.startsWith("RESULT "))!
          .slice(7),
      );
    };

    // Declined: no request at all, and no file.
    expect(await runBinary({ SIGN_IN_ANSWER: "n" })).toMatchObject({
      result: { status: "declined" },
      requests: [],
      outbound: [],
    });
    expect(await Bun.file(destination).exists()).toBe(false);

    // Cancelled while approval is pending: no file.
    expect(await runBinary({ SIGN_IN_ANSWER: "y", SIGN_IN_PENDING: "1" })).toMatchObject({
      result: { status: "failed", error: "Sign-in cancelled" },
      requests: ["/api/accounts/deviceauth/usercode", "/api/accounts/deviceauth/token"],
      outbound: [],
    });
    expect(await Bun.file(destination).exists()).toBe(false);

    // Approved: the device code is shown, the code is exchanged, and only the credential is stored.
    const signedIn = await runBinary({ SIGN_IN_ANSWER: "y" });
    expect(signedIn).toMatchObject({
      result: { status: "signed-in", destination },
      requests: [
        "/api/accounts/deviceauth/usercode",
        "/api/accounts/deviceauth/token",
        "/oauth/token",
      ],
      outbound: [],
      codes: [{ verificationUri: "https://auth.openai.com/codex/device", userCode: "WXYZ-1234" }],
      exchanged: {
        grant_type: "authorization_code",
        code: "code-synthetic",
        code_verifier: "verifier-synthetic",
        redirect_uri: "https://auth.openai.com/deviceauth/callback",
      },
    });
    const stored = JSON.parse(await readFile(destination, "utf8"));
    expect(Object.keys(stored)).toEqual(["openai-codex"]);
    expect(stored["openai-codex"]).toMatchObject({
      type: "oauth",
      refresh: "refresh-synthetic",
      accountId: "acct-synthetic",
    });
    expect((await stat(destination)).mode & 0o777).toBe(0o600);

    // A second run refuses the existing file before asking, and changes nothing.
    expect(await runBinary({ SIGN_IN_ANSWER: "y" })).toMatchObject({
      result: { status: "failed", error: `${destination} already exists; choose a new file` },
      requests: [],
    });
    expect(JSON.parse(await readFile(destination, "utf8"))).toEqual(stored);
    expect(await readFile(codexAuth, "utf8")).toBe('{"sentinel":true}');
  },
  { timeout: 60_000 },
);

test(
  "the compiled codemode sandbox runs QuickJS with embedded wasm and worker, enforces limits, and exits",
  async () => {
    const repoRoot = resolvePath(import.meta.dir, "../../..");
    const binary = join(work, "codemode-smoke");
    const compiled = Bun.spawnSync(
      [
        process.execPath,
        ...COMPILE_FLAGS,
        "--root",
        ".",
        "--outfile",
        binary,
        "packages/brain-operator/src/testing/codemode-compiled-smoke.ts",
        "packages/brain-operator/src/codemode-worker.ts",
      ],
      { cwd: repoRoot },
    );
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);

    const child = spawn(binary, [], {
      cwd: work,
      env: { PATH: "/usr/bin:/bin", HOME: work },
    });
    let stdout = "";
    let stderr = "";
    let settledAt: number | undefined;
    let exitedAt: number | undefined;
    child.stdout.on("data", (d) => {
      stdout += d;
      if (settledAt === undefined && stdout.includes("SETTLED")) settledAt = performance.now();
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", () => (exitedAt = performance.now()));
    const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const status = await new Promise<number | null>((resolveClose) =>
      child.on("close", resolveClose),
    );
    clearTimeout(killer);

    expect(stderr).toBe("");
    expect(status).toBe(0);
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    expect(line).toBeDefined();
    const result = JSON.parse(line!.slice(7));
    expect(result).toEqual({
      chain: {
        ok: true,
        value: { hasDocs: true, items: ["alpha", "beta", "gamma"] },
        output: [{ type: "text", text: "count:3" }],
        calls: 2,
      },
      isolation: {
        fetch: "undefined",
        process: "undefined",
        bun: "undefined",
        require: "undefined",
      },
      timeout: { ok: false, kind: "timeout" },
      oom: { ok: false, kind: "script", message: "out of memory" },
    });
    expect(exitedAt! - settledAt!).toBeLessThan(EXIT_DEADLINE_MS);
  },
  { timeout: 60_000 },
);
