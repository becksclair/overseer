import { expect, test } from "bun:test";
import { Glob } from "bun";

/** The device tools written in Python carry their own `unittest` files; run each one here. */
for (const file of [...new Glob("test_*.py").scanSync(import.meta.dir)].toSorted()) {
  test(file, async () => {
    const run = Bun.spawn(["python3", "-m", "unittest", file], {
      cwd: import.meta.dir,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const report = await new Response(run.stderr).text();
    if ((await run.exited) !== 0) throw new Error(report);
    expect(report).toMatch(/^Ran [1-9]\d* tests? in /mu);
  });
}
