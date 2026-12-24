import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wav } from "../packages/provider-openai/src/code-ear.ts";
import { assistantChannel, pausesIn, replay, utterances } from "./voice-replay.ts";

const BYTES_PER_MS = 48;
const tone = (ms: number, level = 3_000) => {
  const pcm = Buffer.alloc(ms * BYTES_PER_MS);
  for (let at = 0; at < pcm.length; at += 2) pcm.writeInt16LE(at % 4 ? level : -level, at);
  return pcm;
};
const word = (startMs: number, transcript: string) => ({
  at: 0,
  type: "session.output_transcript.delta",
  transcript,
  startMs,
  endMs: startMs + 200,
});

test("takes her side of the recording", async () => {
  const both = Buffer.alloc(8);
  for (const [index, sample] of [1, 2, 3, 4].entries()) both.writeInt16LE(sample, index * 2);
  const hers = assistantChannel(Buffer.from(await wav(both, 2).arrayBuffer()));
  expect([hers.readInt16LE(0), hers.readInt16LE(2)]).toEqual([2, 4]);
  expect(() => assistantChannel(Buffer.from("no recording at all, just some text here"))).toThrow(
    "Not a WAV",
  );
});

test("a breath inside a code does not split it, and a real pause does", () => {
  const pcm = Buffer.concat([
    tone(1_000),
    tone(400, 0),
    tone(1_000),
    tone(900, 0),
    tone(1_000),
    tone(800, 0),
  ]);
  const pauses = pausesIn(pcm);
  expect(pauses).toEqual([
    [2_400, 3_300],
    [4_300, 5_100],
  ]);
  const said = utterances(
    [word(100, "four zero, "), word(1_500, "six six."), word(3_400, "Anything else?")],
    pauses,
  );
  expect(said).toEqual([
    { said: "four zero, six six.", fromMs: 0, toMs: 3_300 },
    { said: "Anything else?", fromMs: 3_000, toMs: 5_100 },
  ]);
});

test("a call that cannot be checked does not pass for clean", async () => {
  const folder = await mkdtemp(join(tmpdir(), "voice-replay-"));
  try {
    await Bun.write(join(folder, "desktop-1.wav"), wav(Buffer.alloc(8), 2));
    const { startMs: _, ...untimed } = word(0, "four zero zero six six");
    for (const voiceEvents of [undefined, [], [untimed], [word(0, "Hello."), untimed]]) {
      await Bun.write(join(folder, "report.json"), JSON.stringify({ voiceEvents }));
      await expect(replay(folder, join(folder, "out"), "test")).rejects.toThrow("call again");
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
