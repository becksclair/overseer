import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

test("a test opens no key file of this machine", async () => {
  // A checkout and a home with invented keys where the real ones are kept.
  const root = await mkdtemp(join(tmpdir(), "project-env-"));
  try {
    const script = join(root, "scripts/project-env.ts");
    await mkdir(join(root, "scripts"));
    await copyFile(join(import.meta.dir, "project-env.ts"), script);
    await Bun.write(join(root, ".env"), "OPENAI_API_KEY=invented-of-the-checkout\n");
    await Bun.write(join(root, ".overseer/daemon.env"), "OPENAI_API_KEY=invented-of-the-daemon\n");
    const ask = async (env: Record<string, string>, said = "projectOpenAiKey()") => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--eval",
          `const { projectEnv, projectOpenAiKey } = await import(${JSON.stringify(script)});
           console.log(${said});`,
        ],
        { env: { PATH: process.env.PATH, HOME: root, ...env }, stdout: "pipe", stderr: "pipe" },
      );
      const [out, errors] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out: out.trim(), errors };
    };

    // The account's own shell reads the checkout's. Nothing here opens a file of its home.
    const own = await ask({ HOME: userInfo().homedir }, "projectEnv().OPENAI_API_KEY");
    expect(own.out).toBe("invented-of-the-checkout");

    // A smoke run that gives itself a home, and does not say it is a test.
    expect((await ask({})).out).toBe("invented-of-the-daemon");

    const refused = await ask({ NODE_ENV: "test" });
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain("give it an invented key");
    expect(refused.out + refused.errors).not.toContain("invented-of-");

    const underRunner = { NODE_ENV: "test", OVERSEER_TEST_RUN: "1" };
    const given = await ask({ ...underRunner, OPENAI_API_KEY: "invented-by-the-test" });
    expect(given.out).toBe("invented-by-the-test");

    // A real shell that says `test` for reasons of its own. Its key can be another project's.
    const stray = await ask({ NODE_ENV: "test", OPENAI_API_KEY: "invented-of-another-project" });
    expect(stray.code).toBe(1);
    expect(stray.out + stray.errors).not.toContain("invented-of-");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
