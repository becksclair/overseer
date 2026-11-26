import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entrypoint = join(import.meta.dir, "main.ts");

function startDaemon(environment: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "overseerd-startup-"));
  // The daemon must reach only the test's T3 settings, never the developer's live ones.
  const inherited: Record<string, string | undefined> = { ...process.env };
  delete inherited.OVERSEER_T3_ORIGIN;
  delete inherited.OVERSEER_T3_PROJECT_ID;
  const env = {
    ...inherited,
    OVERSEER_DATABASE: join(directory, "ledger.sqlite"),
    OVERSEER_T3_WORKSPACE: join(directory, "operator"),
    ...environment,
  };
  try {
    const result = Bun.spawnSync(["bun", entrypoint], {
      // A temporary cwd keeps Bun from loading the repository's .env into the daemon.
      cwd: directory,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("overseerd startup", () => {
  test("explains a missing T3 credential and how to fix it, without a stack trace", () => {
    const { exitCode, stderr } = startDaemon({
      OVERSEER_T3_CREDENTIAL: join(tmpdir(), `missing-${crypto.randomUUID()}.json`),
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("overseerd could not start: No T3 Code credential at");
    expect(stderr).toContain("Run `bun run t3:sign-in`");
    expect(stderr).not.toContain("    at ");
  });

  test("explains a malformed T3 credential, including valid JSON of the wrong shape", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      for (const contents of ["{", "null"]) {
        const credential = join(directory, "t3.json");
        await Bun.write(credential, contents);
        const { exitCode, stderr } = startDaemon({ OVERSEER_T3_CREDENTIAL: credential });
        expect(exitCode).toBe(1);
        expect(stderr).toContain(`The T3 Code credential at ${credential} is malformed.`);
        expect(stderr).not.toContain("    at ");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("explains an unreachable T3 server and how to fix it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      const credential = join(directory, "t3.json");
      await Bun.write(
        credential,
        JSON.stringify({
          origin: "http://127.0.0.1:1",
          clientId: "client",
          accessToken: "token",
          expiresAt: Date.now() + 60_000,
        }),
      );
      const { exitCode, stderr } = startDaemon({ OVERSEER_T3_CREDENTIAL: credential });
      expect(exitCode).toBe(1);
      expect(stderr).toContain("T3 Code is not reachable at http://127.0.0.1:1");
      expect(stderr).toContain("Start T3 Code");
      expect(stderr).not.toContain("    at ");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("checks T3 at startup even with a configured project", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      const credential = join(directory, "t3.json");
      await Bun.write(
        credential,
        JSON.stringify({
          origin: "http://127.0.0.1:1",
          clientId: "client",
          accessToken: "token",
          expiresAt: Date.now() + 60_000,
        }),
      );
      const { exitCode, stderr } = startDaemon({
        OVERSEER_T3_CREDENTIAL: credential,
        OVERSEER_T3_PROJECT_ID: "project-1",
      });
      expect(exitCode).toBe(1);
      expect(stderr).toContain("T3 Code is not reachable at http://127.0.0.1:1");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
