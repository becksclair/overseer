import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createSpokenChallenge,
  extractGuestSpeaker,
  spokenAnswerVerdict,
} from "./android-voice-selftest.ts";

test("the caller names the fixture without speaking any of its four words", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overseer-voice-fixture-test-"));
  try {
    const challenge = await createSpokenChallenge(directory);
    expect(await readFile(challenge.file, "utf8")).toBe(challenge.code + "\n");
    expect((await stat(challenge.file)).mode & 0o777).toBe(0o600);
    expect(new Set(challenge.code.split(" ")).size).toBe(4);
    const locator = basename(challenge.file);
    expect(locator).toMatch(/^[a-z]+$/);
    expect(challenge.prompt).toContain(locator);
    const promptWords = challenge.prompt.toLowerCase().match(/[a-z]+/g) ?? [];
    for (const word of challenge.code.split(" ")) expect(promptWords).not.toContain(word);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent challenges own distinct files and preserve their contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overseer-voice-collision-test-"));
  try {
    const challenges = await Promise.all(
      Array.from({ length: 8 }, () => createSpokenChallenge(directory)),
    );
    expect(new Set(challenges.map(({ file }) => file)).size).toBe(8);
    await expect(createSpokenChallenge(directory)).rejects.toThrow("in use");
    for (const { file, code } of challenges) expect(await readFile(file, "utf8")).toBe(code + "\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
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
