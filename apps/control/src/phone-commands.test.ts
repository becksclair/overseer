import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { Refused } from "./closed-places.ts";
import type { PhoneResult } from "./device-tools.ts";
import { phoneResult } from "./phone-actions.ts";
import {
  jobOutput,
  PHONE_COMMAND_SETUP,
  runOnPhone,
  runOnPhoneTool,
  type PhoneCommand,
  type PhoneCommandSetup,
} from "./phone-commands.ts";

const ID = "00000000-0000-4000-8000-00000000000f";
const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

/** Asks a phone that answers like this. */
function phone(answer: (command: PhoneCommand) => PhoneResult | Promise<PhoneResult>) {
  const sent: PhoneCommand[] = [];
  return {
    sent,
    async use(args: object) {
      const input = runOnPhoneTool.inputSchema.parse(args);
      const told = await runOnPhone(input, {
        choose: (wanted) => ({ id: "id" in wanted ? wanted.id : ID, name: "Blue phone" }),
        send: async (_device, command) => {
          sent.push(command);
          // Through the same check as what a real phone says.
          return phoneResult(await answer(command), "run_command");
        },
      });
      return told as Record<string, any>;
    },
  };
}

type TermuxFaults = {
  times?: number;
  /** This file of a job has no room left for anything. */
  full?: "script" | "keeper" | "pid" | "code.new";
  /** What arrives of a script. */
  hears?: (script: string) => string;
};

/** What Termux leaves of an answer. It keeps the end. */
const TERMUX_LIMIT = 100 * 1024;

/** A Termux on this computer, with its own home. It takes each command `times` times. */
function termux({ times = 1, full, hears = (script: string) => script }: TermuxFaults = {}) {
  const home = mkdtempSync(join(tmpdir(), "termux-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of ["termux-wake-lock", "termux-wake-unlock"])
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >>"$HOME/locks"\n`, { mode: 0o755 });
  const keepers: Bun.Subprocess[] = [];
  const env = { ...process.env, HOME: home, PREFIX: home, PATH: `${bin}:${process.env.PATH}` };
  const noRoom = full
    ? `mkdir() { command mkdir "$@" && { [ "$1" = -p ] || ln -s /dev/full "$1/${full}"; }; }\n`
    : "";
  // Android's apps ignore a broken pipe, and so does all that they start.
  const bash = (script: string, stdin?: string) =>
    Bun.spawn(["bash", "-c", `trap '' PIPE\n${noRoom}${script}`], {
      env,
      stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  const answer = async (look: string) => {
    const { stdout, stderr } = bash(look);
    const [out, error] = await Promise.all([
      new Response(stdout).text(),
      new Response(stderr).text(),
    ]);
    return out.slice(-(error ? TERMUX_LIMIT / 2 : TERMUX_LIMIT));
  };
  const on = phone(async ({ start, look }) => {
    if (start)
      for (let time = 0; time < times; time++) keepers.push(bash(start.script, hears(start.stdin)));
    return { status: "ran", stdout: await answer(look), termuxApi: true };
  });
  cleanups.push(async () => {
    for (const keeper of keepers) {
      keeper.kill();
      await keeper.exited;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { ...on, home, keepers };
}

// The shell of a Mac is from before some of what Termux has.
describe.skipIf(process.platform !== "linux")("in a real shell", () => {
  test("a script gives its output as it was, its errors and its exit code", async () => {
    const { use } = termux();
    const told = await use({
      script: "printf 'Día 1\\r\\n\\tñ 😀'; read line || echo no input >&2; exit 3",
    });
    expect(told).toEqual({
      status: "finished",
      phone: "Blue phone",
      job: expect.stringMatching(/^phone-job:/u),
      exitCode: 3,
      seconds: expect.any(Number),
      stdout: "Día 1\r\n\tñ 😀",
      stderr: "no input\n",
    });
  });

  test("one that takes longer goes on, and is seen later from where it is", async () => {
    const { use, home } = termux();
    const args = { script: 'echo begun; until [ -e "$HOME/go" ]; do sleep 0.05; done; echo done' };
    const first = await use({ ...args, wait: 1 });
    expect(first).toMatchObject({ status: "running", stdout: "begun\n" });
    expect(first.note).toContain("kill -- -");
    writeFileSync(join(home, "go"), "");
    const told = await use({ job: first.job, wait: 60 });
    expect(told).toMatchObject({ status: "finished", exitCode: 0, stdout: "begun\ndone\n" });
    // It stays there.
    expect(await use({ job: first.job })).toMatchObject({ stdout: "begun\ndone\n" });
  });

  test("a job that is stopped as its note says takes its children with it", async () => {
    const { use } = termux();
    const first = await use({ script: "sleep 1000 & echo $!; wait", wait: 1 });
    const child = Number(first.stdout);
    const stop = /kill -- -\d+/u.exec(first.note)![0];
    expect(await use({ script: stop })).toMatchObject({ exitCode: 0 });
    expect(await use({ job: first.job, wait: 60 })).toMatchObject({ exitCode: 143 });
    await until(() => !existsSync(`/proc/${child}`));
  });

  test("a job that Android ends is not taken for one that runs or is done", async () => {
    const { use, keepers } = termux();
    const first = await use({ script: "echo begun; sleep 1000", wait: 1 });
    keepers[0]!.kill("SIGKILL");
    await keepers[0]!.exited;
    const told = await use({ job: first.job });
    expect(told).toMatchObject({ status: "stopped", stdout: "begun\n" });
    expect(told).not.toHaveProperty("exitCode");
    const pid = /-(\d+)`/u.exec(first.note)![1];
    process.kill(-Number(pid), "SIGKILL");
  });

  test("more output than an answer holds is shown in part, says so, and can be read whole", async () => {
    const { use, home } = termux();
    // Letters of two bytes from an odd byte on, so that one lies across each border.
    const script = `printf x; printf 'ñ%.0s' $(seq 1 40000); seq 1 60000 >&2`;
    const first = await use({ script });
    expect(first.stderr).toStartWith("1\n2\n");
    expect(first.cut).toHaveLength(2);
    expect(first.cut[0]).toContain("stdoutFrom");
    let all = first.stdout;
    for (let pages = 1; Buffer.byteLength(all) < 80_001; pages++) {
      expect(pages).toBeLessThan(4);
      all += (await use({ job: first.job, stdoutFrom: Buffer.byteLength(all) })).stdout;
    }
    expect(all).toBe(`x${"ñ".repeat(40_000)}`);

    // Later it is the end that counts.
    const end = await use({ job: first.job });
    expect(end.stdout.length).toBeGreaterThan(10_000);
    expect(all).toEndWith(end.stdout);
    expect(end.stderr).toEndWith("\n60000\n");
    const file = /in (~\/\S+)/u.exec(first.cut[0])![1]!.replace("~", home);
    expect(readFileSync(file, "utf8")).toBe(all);
  });

  test("a command that arrives twice runs once", async () => {
    const { use, home, keepers } = termux({ times: 3 });
    const told = await use({ script: 'echo ran >>"$HOME/ran"' });
    expect(told).toMatchObject({ status: "finished", exitCode: 0 });
    await Promise.all(keepers.map(({ exited }) => exited));
    expect(readFileSync(join(home, "ran"), "utf8")).toBe("ran\n");
  });

  test("a job that is not there is said never to have started", async () => {
    const told = await termux().use({ job: `phone-job:${ID}/00000000` });
    expect(told).toEqual({
      status: "unavailable",
      phone: "Blue phone",
      message: expect.stringContaining("never started"),
    });
  });

  test.each([
    { full: "script" as const },
    { full: "keeper" as const },
    { full: "pid" as const },
    { hears: (script: string) => script.slice(0, script.length / 2) },
  ])("a script that could not be written whole never runs: %p", async (fault) => {
    const { use, home, keepers } = termux(fault);
    const told = await use({ script: 'echo ran >>"$HOME/ran"; echo second part' });
    expect(told).toMatchObject({
      status: "unavailable",
      message: expect.stringContaining("storage may be full"),
    });
    await Promise.all(keepers.map(({ exited }) => exited));
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  test("a script that failed while the storage was full is not taken for one that worked", async () => {
    const told = await termux({ full: "code.new" }).use({ script: "echo begun; exit 1" });
    expect(told).toMatchObject({
      status: "stopped",
      stdout: "begun\n",
      note: expect.stringContaining("not known"),
    });
    expect(told).not.toHaveProperty("exitCode");
  });
});

test("each thing that the owner still has to do is said as such", async () => {
  for (const setup of Object.keys(PHONE_COMMAND_SETUP) as PhoneCommandSetup[]) {
    const { use } = phone(() => ({ status: "unavailable", message: "Not yet.", setup }));
    expect(await use({ script: "date" })).toEqual({
      status: "unavailable",
      phone: "Blue phone",
      message: PHONE_COMMAND_SETUP[setup],
    });
  }
  const text = Buffer.from("1\n").toString("base64");
  const ran = { status: "ran", stdout: `finished 0\n9 0\n2 0\n${text}\n0 0\n\n` } as const;
  const without = await phone(() => ({ ...ran, termuxApi: false })).use({ script: "date" });
  expect(without).toMatchObject({ stdout: "1\n", termuxApi: expect.stringContaining("hardware") });
});

test("a script that may have started is never said to have failed", async () => {
  const silent = { status: "unavailable", message: "No answer.", uncertain: true } as const;
  const told = await phone(() => silent).use({ script: "date" });
  expect(told).toMatchObject({ status: "unknown", job: expect.stringMatching(/^phone-job:/u) });
  expect(told.message).toContain("No answer.");
  const offline = { status: "unavailable", message: "The phone is off." } as const;
  expect(await phone(() => offline).use({ script: "date" })).toEqual({
    status: "unavailable",
    phone: "Blue phone",
    message: "The phone is off.",
  });
});

test("it takes either a script or a job", async () => {
  const { use, sent } = phone(() => ({ status: "ran", stdout: "" }));
  const job = `phone-job:${ID}/0a1b2c3d`;
  for (const args of [{}, { script: "date", job }]) {
    expect(use(args)).rejects.toThrow(Refused);
  }
  expect(sent).toEqual([]);
  for (const bad of ["0a1b2c3d", `phone-job:${ID}/../../etc`])
    expect(runOnPhoneTool.inputSchema.safeParse({ job: bad }).success).toBe(false);
  await use({ job });
  expect(sent[0]).toMatchObject({ seconds: 0 });
  expect(sent[0]).not.toHaveProperty("start");
});

test.each(["", " ", " 1x", " -1", " 1 0", " 1000"])("an exit code of %p is unknown", (code) => {
  const shown = jobOutput(`finished${code}\n9 1\n0 0\n\n0 0\n\n`);
  expect(shown).toMatchObject({ status: "stopped" });
  expect(shown).not.toHaveProperty("exitCode");
});

test("bytes that are no text still show", () => {
  const bytes = Buffer.from([0x80, 0x80, 0x80, 0x80, 0xff]);
  const shown = jobOutput(`running\n9 1\n5 0\n${bytes.toString("base64")}\n0 0\n\n`);
  expect(shown).toMatchObject({ stdout: { from: 0, next: 5, size: 5 } });
});
