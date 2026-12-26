import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
    const ask = async (env: Record<string, string>) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--eval",
          `const { projectOpenAiKey } = await import(${JSON.stringify(script)});
           console.log(projectOpenAiKey());`,
        ],
        { env: { PATH: process.env.PATH, HOME: root, ...env }, stdout: "pipe", stderr: "pipe" },
      );
      const [out, errors] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out: out.trim(), errors };
    };

    expect((await ask({})).out).toBe("invented-of-the-checkout");

    const refused = await ask({ NODE_ENV: "test" });
    expect(refused.code).toBe(1);
    expect(refused.errors).toContain("Give it an invented key");
    expect(refused.out + refused.errors).not.toContain("invented-of-");

    const given = await ask({ NODE_ENV: "test", OPENAI_API_KEY: "invented-by-the-test" });
    expect(given.out).toBe("invented-by-the-test");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
