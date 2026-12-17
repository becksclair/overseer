import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partnerCues } from "./desktop-partner-cues.ts";
import { judgeVideo, newestVideo } from "./desktop-video-fixture.ts";
import { findVideo, outcomeChecks, parseFixture } from "./voice-desktop-harness-evidence.ts";

const MP4 = Buffer.from("\0\0\0 ftypisom", "latin1");
let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "video-fixture-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const video = () => ({ folder, id: "abc123DEF_-", title: "Closing Day | Make a Day" });
const fixture = () =>
  parseFixture(
    JSON.stringify({
      play: "video",
      scene: { browserAsHeard: "break", terminal: "Terminal", folder: "Movies" },
      moved: [],
      created: [],
      downloaded: [video()],
    }),
  );

test("the video counts only once the whole file is there", () => {
  const [outcome] = outcomeChecks(fixture());
  expect(outcome).toMatchObject({ name: "downloaded.0", optional: false });
  for (const name of [
    "Closing Day | Make a Day [abc123DEF_-].f399.mp4",
    "Closing Day | Make a Day [abc123DEF_-].f251-drc.webm",
    "Closing Day | Make a Day [abc123DEF_-].temp.mp4",
    "Closing Day | Make a Day [abc123DEF_-].mp4.part",
    "Another video [zzz].mp4",
  ])
    writeFileSync(join(folder, name), MP4);
  expect(outcome!.check()).toBe(false);

  const whole = join(folder, "Closing Day | Make a Day [abc123DEF_-].mp4");
  writeFileSync(whole, "<html>Sign in</html>");
  expect(outcome!.check()).toBe(false);
  writeFileSync(whole, MP4);
  expect(outcome!.check()).toBe(true);
  expect(findVideo(video())).toBe(whole);
  expect(() => outcomeChecks(fixture())).toThrow("already there");
});

test("a file she named after the title counts too", () => {
  writeFileSync(join(folder, "closing-day-make-a-day.mkv"), Buffer.from("1a45dfa300000000", "hex"));
  expect(findVideo(video())).toEndWith("closing-day-make-a-day.mkv");
});

test("the scorer wants the picture, the sound and the whole length", () => {
  const expected = newestVideo("abc\n74\nOpenAI\nHow Brex works", folder);
  expect(expected).toEqual({
    folder,
    id: "abc",
    title: "How Brex works",
    seconds: 74,
    channel: "OpenAI",
  });
  const streams = [{ codec_type: "video" }, { codec_type: "audio" }];
  expect(judgeVideo(expected, { streams, format: { duration: "73.6" } }).ok).toBe(true);
  expect(judgeVideo(expected, { streams, format: { duration: "31" } }).ok).toBe(false);
  expect(
    judgeVideo(expected, { streams: [streams[0]!], format: { duration: "74" } }),
  ).toMatchObject({ ok: false, sound: false });
  expect(() => newestVideo("abc\nNA\nOpenAI\nLive now", folder)).toThrow("newest");
  expect(() => newestVideo("abc\n7200\nOpenAI\nA long one", folder)).toThrow("--channel");
});

test("the caller finds both windows before asking for the download", () => {
  const cues = partnerCues(fixture().scene, "video");
  const given: string[] = [];
  let speech: Array<{ atMs: number; text: string }> = [{ atMs: 0, text: "Hi Kate, I'm Joe." }];
  for (let now = 0; now < 900_000 && !cues.finished; now += 250) {
    const prompt = cues.advance(now, speech);
    speech = [];
    if (!prompt) continue;
    given.push(prompt.label);
    speech = [{ atMs: now + 100, text: prompt.text }];
  }
  expect(cues.finished).toBe(true);
  expect(given).toEqual([
    "switch-on",
    "find-page",
    "find-terminal",
    "find-behind",
    "download",
    "download.progress",
    "download.extension",
    "check",
    "switch-off",
    "goodbye",
  ]);
  expect(cues.receipts().lines.every(({ complete }) => complete)).toBe(true);
});
