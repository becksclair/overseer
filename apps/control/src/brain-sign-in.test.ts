import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";

const MAIN = join(import.meta.dir, "main.ts");

let root: string;
afterEach(() => rm(root, { recursive: true, force: true }));

/** A private HOME with a Codex CLI sign-in beside it that must stay untouched. */
async function privateHome() {
  root = await mkdtemp(join(tmpdir(), "brain-sign-in-cli-"));
  const dir = join(root, "home");
  await mkdir(join(dir, ".codex"), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFile(join(dir, ".codex", "auth.json"), '{"sentinel":true}', { mode: 0o600 });
  return dir;
}

async function signIn(dir: string, stdin: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, MAIN, "--brain-sign-in"], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, ...env },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), GIVE_UP_MS);
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(killer);
  return { stdout, stderr, status };
}

const codexUntouched = async (dir: string) => {
  expect(await readdir(join(dir, ".codex"))).toEqual(["auth.json"]);
  expect(await readFile(join(dir, ".codex", "auth.json"), "utf8")).toBe('{"sentinel":true}');
};

describe("overseerd --brain-sign-in", () => {
  test.each([
    ["answering no", "n\n"],
    ["giving no answer", ""],
  ])("%s shows the disclosure, then sends and stores nothing", async (_case, answer) => {
    const dir = await privateHome();
    const { stdout, stderr, status } = await signIn(dir, answer);
    expect({ stderr, status }).toEqual({ stderr: "", status: 0 });
    expect(stdout).toContain("same OAuth client the Codex CLI uses");
    expect(stdout).toContain(join(dir, ".overseer", "brain-credentials.json"));
    // The opt-in steps are shown before the question, not only after a sign-in.
    const asked = stdout.indexOf("Sign in now?");
    expect(stdout.indexOf("New conversations and Reset use Brain automatically.")).toBeGreaterThan(
      0,
    );
    expect(stdout.indexOf("New conversations and Reset use Brain automatically.")).toBeLessThan(
      asked,
    );
    expect(stdout).not.toContain("Save driver");
    expect(stdout).toContain("Not signed in. Nothing was sent or stored.");
    // Not even the destination's directory is created.
    expect(await readdir(dir)).not.toContain(".overseer");
    await codexUntouched(dir);
  });

  test("Ctrl-C at the question cancels at once, with the input still open", async () => {
    const dir = await privateHome();
    const child = Bun.spawn([process.execPath, MAIN, "--brain-sign-in"], {
      cwd: root,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), GIVE_UP_MS);
    try {
      const stderr = new Response(child.stderr).text();
      let stdout = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        stdout += decoder.decode(chunk);
        if (stdout.includes("Sign in now?")) break;
      }
      child.kill("SIGINT");
      expect(await child.exited).toBe(1);
      expect(await stderr).toBe("Brain sign-in failed: Sign-in cancelled\n");
      expect(await readdir(dir)).not.toContain(".overseer");
      await codexUntouched(dir);
    } finally {
      clearTimeout(killer);
    }
  });

  test("an existing credential file is refused before any question, unread and unchanged", async () => {
    const dir = await privateHome();
    const existing = join(dir, ".overseer", "brain-credentials.json");
    await mkdir(join(dir, ".overseer"), { mode: 0o700 });
    await writeFile(existing, "existing", { mode: 0o600 });
    await chmod(existing, 0o000);
    const { stdout, stderr, status } = await signIn(dir, "y\n");
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`Brain sign-in failed: ${existing} already exists; choose a new file\n`);
    await chmod(existing, 0o600);
    expect(await readFile(existing, "utf8")).toBe("existing");
  });

  test("the destination comes from daemon.env, and is never inside the Codex CLI's directory", async () => {
    const dir = await privateHome();
    await mkdir(join(dir, ".overseer"), { mode: 0o700 });
    await writeFile(
      join(dir, ".overseer", "daemon.env"),
      `OVERSEER_BRAIN_CREDENTIALS=${join(dir, ".codex", "brain.json")}\n`,
      { mode: 0o600 },
    );
    const { stdout, stderr, status } = await signIn(dir, "y\n");
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("never stored with the Codex CLI's");
    await codexUntouched(dir);
  });

  test("after consent, a request that cannot complete stores nothing and quotes no response", async () => {
    const dir = await privateHome();
    // Every request goes to a loopback trap that answers with text no message may repeat.
    let trapped = 0;
    const trap = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => (trapped++, new Response('{"access_token":"leaked-secret"}', { status: 500 })),
    });
    try {
      const proxy = `http://127.0.0.1:${trap.port}`;
      const { stdout, stderr, status } = await signIn(dir, "y\n", {
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        NO_PROXY: "",
      });
      expect(status).toBe(1);
      expect(stdout).toContain("Sign in now? [y/N]");
      expect(stderr).toBe("Brain sign-in failed: Sign-in did not complete\n");
      expect(`${stdout}${stderr}`).not.toContain("leaked-secret");
      expect(trapped).toBeGreaterThanOrEqual(1);
      expect(await readdir(join(dir, ".overseer"))).toEqual([]);
      await codexUntouched(dir);
    } finally {
      trap.stop(true);
    }
  });
});
