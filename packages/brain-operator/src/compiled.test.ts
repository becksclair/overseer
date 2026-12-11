import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";

// The flags scripts/build-mac-app.ts compiles overseerd with.
const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];
const EXIT_DEADLINE_MS = 3_000;

const work = await mkdtemp(join(tmpdir(), "brain-compiled-"));
afterAll(() => rm(work, { recursive: true, force: true }));

test(
  "the compiled brain runs a turn, a steer and an abort, then exits on its own",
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
          BRAIN_CREDENTIALS: await fixtureCredentials(),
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
    } finally {
      fixture.stop();
    }
  },
  { timeout: 60_000 },
);
