import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setSharedLimit } from "./voice-spend-fixture.ts";

/** A home, and a checkout in it, with invented keys where the real ones are kept. */
async function inventedKeys() {
  const root = await mkdtemp(join(tmpdir(), "project-env-"));
  await mkdir(join(root, "scripts"));
  await Bun.write(join(root, ".env"), "OPENAI_API_KEY=invented-of-the-checkout\n");
  await Bun.write(join(root, ".overseer/daemon.env"), "OPENAI_API_KEY=invented-of-the-daemon\n");
  await Bun.write(
    join(root, "Projects/overseer/.env"),
    "OPENAI_API_KEY=invented-of-the-projects\n",
  );
  return root;
}

async function run(args: string[], env: Record<string, string>, cwd: string) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: out.trim(), errors };
}

const purpose = { OVERSEER_VOICE_PURPOSE: "an invented purpose", OVERSEER_VOICE_USD: "0.4" };

/** Copies what hands out the key, so that the checkout it belongs to is the invented one. */
async function ownScripts(root: string) {
  for (const name of ["project-env.ts", "voice-spend.ts", "lab-clock.ts"])
    await copyFile(join(import.meta.dir, name), join(root, "scripts", name));
  await symlink(join(import.meta.dir, "../apps"), join(root, "apps"));
  return join(root, "scripts/project-env.ts");
}

test("a key is opened only for a run that says what it is for, and never for a test", async () => {
  const root = await inventedKeys();
  try {
    const script = await ownScripts(root);
    setSharedLimit(join(root, ".overseer/voice-tests.sqlite"));
    // Started as a script is, so that Bun reads the checkout's `.env` by itself.
    const ask = (env: Record<string, string>, said = "projectOpenAiKey()") =>
      run(
        [
          "--eval",
          `const { projectEnv, projectOpenAiKey } = await import(${JSON.stringify(script)});
           console.log(${said} ?? "none");`,
        ],
        { HOME: root, ...env },
        root,
      );

    // The account's own shell reads the checkout's. Nothing here opens a file of its home.
    const home = { HOME: userInfo().homedir };
    const own = await ask({ ...home, ...purpose }, "projectEnv().OPENAI_API_KEY");
    expect(own.out).toBe("invented-of-the-checkout");
    expect((await ask(home, "projectEnv().OPENAI_API_KEY")).out).toBe("none");

    // A run with a home of its own that names no purpose keeps nothing of what Bun loaded.
    const nameless = await ask({});
    expect(nameless.out).toBe("none");
    expect(nameless.errors).toContain("set OVERSEER_VOICE_PURPOSE");
    expect((await ask({}, "process.env.OPENAI_API_KEY")).out).toBe("none");
    const shell = await ask({ OPENAI_API_KEY: "invented-of-the-shell" });
    expect(shell.out).toBe("none");

    // A paid run with a home of its own takes its own daemon's.
    expect((await ask(purpose)).out).toBe("invented-of-the-daemon");

    const refused = await ask({ ...purpose, NODE_ENV: "test" });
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

test("no script gets a key without room under the limit of all runs, and what it takes is held", async () => {
  const root = await inventedKeys();
  try {
    // A home of its own keeps it from this checkout's keys.
    const script = join(import.meta.dir, "project-env.ts");
    const record = join(root, ".overseer/voice-tests.sqlite");
    const ask = async (env: Record<string, string> = purpose, said = "projectOpenAiKey()") => {
      const { code, out, errors } = await run(
        [
          "--no-env-file",
          "--eval",
          `const { projectOpenAiKey } = await import(${JSON.stringify(script)});
           const { loadSelftestBrainEnv } = await import(${JSON.stringify(join(import.meta.dir, "voice-selftest.ts"))});
           console.log(${said});`,
        ],
        { HOME: root, ...env },
        root,
      );
      return { code, out, why: errors.trim() };
    };
    const lab = "(await loadSelftestBrainEnv({ currentEnv: {} })).OPENAI_API_KEY";

    for (const said of ["projectOpenAiKey()", lab]) {
      const { code, out, why } = await ask(purpose, said);
      expect([code, out]).toEqual([2, ""]);
      expect(why).toContain("No paid test run starts without");
      expect(why.split("\n")).toHaveLength(1);
    }

    setSharedLimit(record, 1);
    const { OVERSEER_VOICE_USD: _, ...unpriced } = purpose;
    expect((await ask(unpriced)).why).toContain("set OVERSEER_VOICE_USD");
    // Two take $0.40 each, by either way to a key, and note nothing of their own.
    expect((await ask()).out).toStartWith("invented-of-");
    expect((await ask(purpose, `${lab} && projectOpenAiKey()`)).out).toStartWith("invented-of-");
    const third = await ask();
    expect([third.code, third.out]).toEqual([2, ""]);
    expect(third.why).toContain("$0.800 is spent and held by all test runs");
    expect(third.why.split("\n")).toHaveLength(1);
    expect((await ask({ ...purpose, OVERSEER_VOICE_USD: "0.2" })).code).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("Bun's own reading of `.env` leaves a script with no purpose no key that costs money", async () => {
  const root = await mkdtemp(join(tmpdir(), "no-key-"));
  try {
    const keys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "FIREWORKS_API_KEY"];
    await mkdir(join(root, "scripts"));
    // The checkout's own configuration, so that what it preloads is what is tried.
    await copyFile(join(import.meta.dir, "../bunfig.toml"), join(root, "bunfig.toml"));
    await copyFile(join(import.meta.dir, "no-key.ts"), join(root, "scripts/no-key.ts"));
    await Bun.write(join(root, ".env"), keys.map((name) => `${name}=invented\n`).join(""));
    // How many of them it holds, never what they are.
    const probe = `console.log(${JSON.stringify(keys)}.filter((name) => process.env[name]).length);`;
    await Bun.write(join(root, "scripts/probe.ts"), probe);
    await Bun.write(join(root, "server.ts"), probe);
    const held = async (args: string[], env: Record<string, string> = {}) =>
      (await run(args, { HOME: root, ...env }, root)).out;

    expect(await held(["scripts/probe.ts"])).toBe("0");
    expect(await held(["run", "scripts/probe.ts"], { OPENAI_API_KEY: "of-the-shell" })).toBe("0");
    expect(await held(["scripts/probe.ts"], purpose)).toBe("3");
    // What is not a script keeps them, as the headless server does.
    expect(await held(["server.ts"])).toBe("3");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the scripts that read a key file themselves need a purpose too", async () => {
  const root = await inventedKeys();
  try {
    // Without what Bun loads of this checkout, and with a home that holds only invented keys.
    const ask = async (script: string, said: string) =>
      (
        await run(
          [
            "--no-env-file",
            "--eval",
            `const script = await import(${JSON.stringify(join(import.meta.dir, script))});
             console.log(${said});`,
          ],
          { HOME: root },
          root,
        )
      ).out;

    expect(
      await ask(
        "phone-voice-eval.ts",
        `(await script.loadWave2EvalEnvironment({})).env.OPENAI_API_KEY ?? "none"`,
      ),
    ).toBe("none");
    expect(
      await ask(
        "voice-selftest.ts",
        `Object.keys(await script.loadSelftestBrainEnv({ optional: true, currentEnv: {} })).length`,
      ),
    ).toBe("0");
    // Only whether it opened anything, so that no key can reach a report.
    expect(
      await ask(
        "bex-context-eval.ts",
        `await script.resolveEvalEnv().then(() => "opened", (error) => error.message)`,
      ),
    ).toContain("set OVERSEER_VOICE_PURPOSE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
