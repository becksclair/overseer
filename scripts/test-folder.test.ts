import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LEAVES_A_FILE = `
  import { test } from "bun:test";
  import { writeFileSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  test("leaves a file", () => {
    writeFileSync(join(tmpdir(), "left"), "");
    if (process.env.IS_KILLED) process.kill(process.pid, "SIGKILL");
  });`;

test.skipIf(process.platform !== "linux")(
  "a run removes its own temporary folders and those of a killed run",
  async () => {
    const place = mkdtempSync(join(tmpdir(), "s-"));
    const files = join(place, "files");
    const shared = join(place, "t");
    mkdirSync(files);
    mkdirSync(shared);
    for (const name of ["a", "b", "c"])
      writeFileSync(join(files, `${name}.test.ts`), LEAVES_A_FILE);
    const run = (options: string[], env: Record<string, string> = {}) => {
      const preload = join(import.meta.dir, "test-folder.ts");
      return Bun.spawn([process.execPath, "test", "--preload", preload, ...options], {
        cwd: files,
        env: { PATH: process.env.PATH, TMPDIR: shared, ...env },
        stdout: "ignore",
        stderr: "ignore",
      });
    };
    try {
      const killed = run([], { IS_KILLED: "1" });
      await killed.exited;
      expect(readdirSync(shared)).toEqual([`ovt-${killed.pid}`]);

      // This process still runs, so its folder stays. The other name is not a run's.
      const kept = [`ovt-${process.pid}`, "ovt-notes"].toSorted();
      for (const name of kept) mkdirSync(join(shared, name));
      expect(await run([]).exited).toBe(0);
      expect(readdirSync(shared).toSorted()).toEqual(kept);
      expect(await run(["--parallel=2"]).exited).toBe(0);
      expect(readdirSync(shared).toSorted()).toEqual(kept);
    } finally {
      rmSync(place, { recursive: true, force: true });
    }
  },
);
