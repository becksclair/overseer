import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OPENAI_OUT_OF_CREDITS } from "@overseer/protocol";
import { voiceClip, voiceClipUrl, type VoiceClip } from "./voice-clips.ts";
import { VoiceSamplePlayer, waveformPath, type VoiceSampleState } from "./voice-sample.tsx";

const VELVET_ALTO = "voice_6b268b111f54819186c1060a73ff5165";
const RECORDED = [
  VELVET_ALTO,
  "marin",
  "senda",
  "voice_6b2692dbdc8c8191b159fadfaa537ca6",
  "voice_6b2495e7072081918a470e776700814c",
  "voice_6b249545b0e881918315b31f2c7ba90b",
];

class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  static refuse = false;
  paused = true;
  currentTime = 0;
  duration = Number.NaN;

  constructor(readonly src: string) {
    super();
    FakeAudio.all.push(this);
  }

  async play() {
    if (FakeAudio.refuse) throw new Error("blocked");
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }
}

const runtime = globalThis as unknown as Record<string, unknown>;
const originals = {
  Audio: runtime.Audio,
  matchMedia: runtime.matchMedia,
  document: runtime.document,
};

beforeEach(() => {
  FakeAudio.all = [];
  FakeAudio.refuse = false;
  runtime.Audio = FakeAudio;
  runtime.document = { hidden: false };
  runtime.matchMedia = () => ({ matches: true });
});
afterEach(() => {
  Object.assign(runtime, originals);
});

function createPlayer() {
  const states: VoiceSampleState[] = [];
  const progress: number[] = [];
  const player = new VoiceSamplePlayer({
    state: (next) => states.push(next),
    progress: (played) => progress.push(played),
  });
  return { player, progress, latest: () => states.at(-1) };
}
const clip = (id: string) => voiceClip("openai", id) as VoiceClip;

test("matches a recording only by exact provider and voice ID", () => {
  for (const id of RECORDED) {
    expect(existsSync(fileURLToPath(voiceClipUrl(clip(id))))).toBe(true);
    expect(clip(id).levels).toHaveLength(320);
  }
  expect(new Set(RECORDED.map((id) => clip(id).source)).size).toBe(6);

  expect(voiceClip("other", "marin")).toBeUndefined();
  expect(voiceClip("openai", "Marin")).toBeUndefined();
  expect(voiceClip("openai", "Velvet Alto")).toBeUndefined();
  expect(voiceClip("openai", "coral")).toBeUndefined();
});

test("starting a sample in one picker stops the other picker's", () => {
  const defaults = createPlayer();
  const inbound = createPlayer();

  defaults.player.toggle(clip("marin"));
  expect(defaults.latest()).toEqual({ playing: clip("marin") });
  inbound.player.toggle(clip("marin"));

  expect(FakeAudio.all.map((audio) => audio.paused)).toEqual([true, false]);
  expect(defaults.latest()).toEqual({});
  expect(inbound.latest()).toEqual({ playing: clip("marin") });

  defaults.player.stop();
  expect(inbound.latest()).toEqual({ playing: clip("marin") });
  inbound.player.toggle(clip("marin"));
  expect(FakeAudio.all).toHaveLength(2);
  expect(FakeAudio.all[1]!.paused).toBe(true);
  expect(inbound.latest()).toEqual({});
});

test("reports elapsed progress and ignores a sample that was replaced", () => {
  const { player, progress, latest } = createPlayer();
  player.toggle(clip("marin"));
  const marin = FakeAudio.all[0]!;
  marin.currentTime = clip("marin").seconds / 2;
  marin.dispatchEvent(new Event("timeupdate"));
  expect(progress).toEqual([0, 0.5]);

  player.toggle(clip("senda"));
  marin.currentTime = 4;
  marin.dispatchEvent(new Event("timeupdate"));
  marin.dispatchEvent(new Event("ended"));
  marin.dispatchEvent(new Event("error"));
  expect(progress).toEqual([0, 0.5, 0]);
  expect(latest()).toEqual({ playing: clip("senda") });

  FakeAudio.all[1]!.dispatchEvent(new Event("ended"));
  expect(latest()).toEqual({});
});

test("a late preview cannot interrupt another picker or play after stopping", async () => {
  const a = createPlayer();
  const b = createPlayer();
  const late = Promise.withResolvers<VoiceClip>();
  const first = a.player.load("senda", () => late.promise);
  expect(a.latest()).toEqual({ loading: "senda" });
  b.player.toggle(clip("marin"));
  late.resolve(clip("senda"));
  await first;
  expect(a.latest()).toEqual({});
  expect(b.latest()).toEqual({ playing: clip("marin") });
  expect(FakeAudio.all).toHaveLength(1);
  const stopped = a.player.load("senda", () => late.promise);
  a.player.stop();
  await stopped;
  expect(FakeAudio.all).toHaveLength(1);
  expect(FakeAudio.all[0]?.paused).toBe(true);
});

test("a failure allows another play and a backgrounded document stays quiet", async () => {
  const { player, latest } = createPlayer();
  await player.load("marin", async () => {
    throw Error("Unavailable");
  });
  expect(latest()).toEqual({ loadFailed: "marin" });
  runtime.document = { hidden: true };
  await player.load("marin", async () => clip("marin"));
  expect(FakeAudio.all).toHaveLength(0);
  runtime.document = { hidden: false };
  await player.load("marin", async () => clip("marin"));
  expect(latest()).toEqual({ playing: clip("marin") });
  player.stop();
});

test("an account without credits is named instead of asking for another try", async () => {
  const { player, latest } = createPlayer();
  await player.load("marin", async () => {
    throw Error(OPENAI_OUT_OF_CREDITS);
  });
  expect(latest()).toEqual({ loadFailed: "marin", problem: OPENAI_OUT_OF_CREDITS });
});

test("says which sample failed and lets it be retried", async () => {
  const { player, latest } = createPlayer();
  FakeAudio.refuse = true;
  player.toggle(clip("marin"));
  await Promise.resolve();
  expect(latest()).toEqual({ failed: clip("marin") });

  FakeAudio.refuse = false;
  player.toggle(clip("marin"));
  expect(latest()).toEqual({ playing: clip("marin") });
  player.stop();
});

test("draws the requested number of bars from the recording's own levels", () => {
  expect(waveformPath([0, 0, 255, 255], 2)).toBe("M2 8.8v0.4M6 1.3v15.4");
  expect(waveformPath(clip("marin").levels, 42).match(/M/g)).toHaveLength(42);
  expect(waveformPath(clip("marin").levels, 42)).not.toBe(waveformPath(clip("senda").levels, 42));
});

test("pausing a phone recording resumes the same audio at its previous position", () => {
  const { player, latest } = createPlayer();
  const recording = clip("marin");
  player.toggle(recording, true);
  const audio = FakeAudio.all[0]!;
  audio.currentTime = 2;
  player.toggle(recording, true);
  expect(latest()?.paused).toBe(recording);
  expect(audio.paused).toBe(true);
  player.toggle(recording, true);
  expect(latest()?.playing).toBe(recording);
  expect(FakeAudio.all).toHaveLength(1);
  expect(audio.currentTime).toBe(2);
  expect(audio.paused).toBe(false);
  player.stop();
});
