import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../apps/control/src/ledger.ts";
import { DaemonToolPolicy } from "../apps/control/src/daemon-tool-policy.ts";
import {
  createSpokenChallenge,
  extractGuestSpeaker,
  spokenAnswerVerdict,
} from "./android-voice-selftest.ts";

test("the read-only voice tool returns the four words omitted from the caller prompt", () => {
  const ledger = new Ledger(":memory:");
  try {
    const { code, prompt } = createSpokenChallenge(ledger.database);
    expect(new Set(code.split(" ")).size).toBe(4);
    const promptWords = prompt.toLowerCase().match(/[a-z]+/g) ?? [];
    for (const word of code.split(" ")) expect(promptWords).not.toContain(word);
    const scope = {
      sessionId: "voice",
      taskId: "task",
      dispatchId: "dispatch",
      threadGeneration: 1,
      contextEpoch: 1,
      connectionEpoch: 1,
      ownerId: "android",
    };
    const tools = new DaemonToolPolicy(ledger).bind("read-only", () => scope);
    expect(tools.invoke("list_watch_rules", {})).toMatchObject({
      kind: "result",
      rules: [{ name: code, active: false }],
    });
  } finally {
    ledger.close();
  }
});

test("both the operator completion and guest speaker must return the whole code in order", () => {
  const expected = "tulip panda coral meadow";
  const exact = "It says tulip, PANDA, coral, meadow.";
  expect(spokenAnswerVerdict(expected, exact, exact).passed).toBe(true);
  expect(spokenAnswerVerdict(expected, "done", exact).passed).toBe(false);
  for (const incorrect of [
    "",
    "Done.",
    "tulip panda coral",
    "tulip coral panda meadow",
    "tulip panda 42 coral meadow",
    "tulip panda coral meadowland",
  ]) {
    expect(spokenAnswerVerdict(expected, exact, incorrect)).toEqual({
      expected,
      operatorMatched: true,
      speakerMatched: false,
      passed: false,
    });
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "the transcription WAV excludes the caller and includes the guest speaker",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "overseer-voice-audio-test-"));
    try {
      for (const [side, expression] of [
        ["caller", "0.3*sin(2*PI*600*t)|0"],
        ["speaker", "0|0.3*sin(2*PI*600*t)"],
      ]) {
        const stereo = join(directory, side + "-stereo.wav");
        const mono = join(directory, side + "-speaker.wav");
        const make = Bun.spawnSync([
          "ffmpeg",
          "-nostdin",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc=${expression}:d=1`,
          stereo,
        ]);
        expect(make.exitCode).toBe(0);
        await extractGuestSpeaker(stereo, mono);
        const raw = Bun.spawnSync([
          "ffmpeg",
          "-nostdin",
          "-loglevel",
          "error",
          "-i",
          mono,
          "-f",
          "s16le",
          "-",
        ]);
        expect(raw.exitCode).toBe(0);
        expect(raw.stdout.length).toBeGreaterThan(0);
        expect(raw.stdout.some((byte) => byte !== 0)).toBe(side === "speaker");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a run that could not transcribe what it records says so before it touches a device", async () => {
  const home = await mkdtemp(join(tmpdir(), "overseer-voice-key-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "scripts/android-voice-selftest.ts",
        "--device",
        "emulator-5554",
        "--driver",
        "none",
      ],
      // No `adb` is reachable, so a check that came late would fail for another reason.
      {
        cwd: join(import.meta.dir, ".."),
        env: { PATH: home, HOME: home },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

    expect(code).not.toBe(0);
    expect(errors).toContain("speaker transcription. No key is opened");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
