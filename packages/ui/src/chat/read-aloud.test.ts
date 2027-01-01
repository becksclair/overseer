import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  SETTINGS_CAPABILITIES_BASE,
  settingsCapabilitiesSchema,
  type ReadAloudChunk,
  type ReadAloudRequest,
} from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { takeOver } from "../sounding.ts";
import {
  MessageReader,
  ReadAloudProblem,
  readAloudProblem,
  translatorsFor,
  type Spoken,
} from "./read-aloud.ts";

const BYTES_PER_SECOND = 100;

class FakeBuffer extends EventTarget {
  mode = "segments";
  bytes: number[] = [];
  constructor(private readonly source: FakeSource) {
    super();
  }
  appendBuffer(bytes: Uint8Array) {
    if (this.source.isFull) throw new DOMException("Full", "QuotaExceededError");
    this.bytes.push(...bytes);
    queueMicrotask(() => this.dispatchEvent(new Event("updateend")));
  }
}

class FakeSource extends EventTarget {
  static readonly all: FakeSource[] = [];
  buffer: FakeBuffer | undefined;
  hasEnded = false;
  isFull = false;
  constructor() {
    super();
    FakeSource.all.push(this);
    queueMicrotask(() => this.dispatchEvent(new Event("sourceopen")));
  }
  addSourceBuffer(type: string) {
    expect(type).toBe("audio/mpeg");
    return (this.buffer = new FakeBuffer(this));
  }
  endOfStream() {
    this.hasEnded = true;
  }
}

class FakeAudio extends EventTarget {
  static readonly all: FakeAudio[] = [];
  readonly source = FakeSource.all.length;
  src = "";
  ended = false;
  playing = false;
  constructor() {
    super();
    FakeAudio.all.push(this);
  }
  get buffered() {
    const length = FakeSource.all[this.source]!.buffer?.bytes.length ?? 0;
    return { length: length ? 1 : 0, end: () => length / BYTES_PER_SECOND };
  }
  /** Everything that is here was heard, so it needs more before it goes on. */
  isEmpty = false;
  refuses: Error | undefined;
  play() {
    if (this.refuses) return Promise.reject(this.refuses);
    this.playing = true;
    this.dispatchEvent(new Event("play"));
    if (!this.isEmpty) this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }
  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.dispatchEvent(new Event("pause"));
  }
  removeAttribute() {}
  /** Everything that is here has been heard. */
  finish() {
    this.ended = true;
    this.playing = false;
    this.dispatchEvent(new Event("ended"));
  }
}

const real = { Audio: globalThis.Audio, MediaSource: globalThis.MediaSource };
const realUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
beforeEach(() => {
  FakeAudio.all.length = FakeSource.all.length = 0;
  Object.assign(globalThis, { Audio: FakeAudio, MediaSource: FakeSource });
  Object.assign(URL, { createObjectURL: () => "blob:reading", revokeObjectURL() {} });
});
afterEach(() => {
  Object.assign(globalThis, real);
  Object.assign(URL, { createObjectURL: realUrl.create, revokeObjectURL: realUrl.revoke });
});

const message: Spoken = { rowId: "one", sessionId: "chat", text: "See you at eight." };
const other: Spoken = { rowId: "two", sessionId: "chat", text: "Bring the keys.", verbatim: true };
const part = (from: number, length: number, done = false): ReadAloudChunk => ({
  audio: Buffer.from(Array.from({ length }, (_, index) => from + index)).toString("base64"),
  next: from + length,
  done,
  leftOut: false,
});

/** A daemon that answers each request when the test says so. */
function daemon() {
  const asked: Array<
    ReadAloudRequest & { answer: (chunk: ReadAloudChunk) => void; refuse: (error: Error) => void }
  > = [];
  const reader = new MessageReader(
    (request) => {
      const { promise, resolve, reject } = Promise.withResolvers<ReadAloudChunk>();
      asked.push({ ...request, answer: resolve, refuse: reject });
      return promise;
    },
    () => Promise.resolve(),
  );
  const next = async (count: number) => {
    await until(() => asked.length >= count, `request ${count}`);
    return asked[count - 1]!;
  };
  return { reader, asked, next };
}
const phase = (reader: MessageReader) => reader.read()?.phase;

test("plays once enough is there, asks for the rest, and is over with the last word", async () => {
  const { reader, asked, next } = daemon();
  const seen: unknown[] = [];
  reader.subscribe(() => seen.push(phase(reader)));
  reader.start(message);
  expect(reader.read()).toEqual({ message, phase: "loading", leftOut: false });
  expect(asked[0]).toMatchObject({ sessionId: "chat", text: message.text, from: "start" });

  asked[0]!.answer(part(0, 20));
  const second = await next(2);
  expect(second.from).toBe(20);
  expect(phase(reader)).toBe("loading");
  second.answer({ ...part(20, 40), leftOut: true });
  const third = await next(3);
  await until(() => phase(reader) === "playing", "the voice");
  expect(reader.read()!.leftOut).toBe(true);
  third.answer(part(60, 10, true));
  const [source] = FakeSource.all;
  await until(() => source!.hasEnded, "the end of the audio");

  expect(source!.buffer!.bytes).toEqual(Array.from({ length: 70 }, (_, index) => index));
  expect(phase(reader)).toBe("playing");
  FakeAudio.all[0]!.finish();
  expect(reader.read()).toBeUndefined();
  expect(new Set(seen)).toEqual(new Set(["loading", "playing", undefined]));
  expect(asked).toHaveLength(3);
});

test("a message that takes less than a moment is played as well", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 5, true));
  await until(() => phase(reader) === "playing", "the voice");
});

test("another message, another sound and stopping each end the reading, also at the daemon", async () => {
  const { reader, asked, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  await next(2);

  reader.start(other);
  expect(FakeAudio.all[0]!.playing).toBe(false);
  expect(asked[2]).toMatchObject({ text: message.text, from: 60, stop: true });
  expect(asked[3]).toMatchObject({ text: other.text, verbatim: true, from: "start" });
  expect(reader.read()).toMatchObject({ message: other, phase: "loading" });

  // What still comes for the first one is dropped.
  asked[1]!.answer(part(60, 60, true));
  asked[2]!.refuse(new Error("gone"));
  takeOver({ stop() {} });
  expect(reader.read()).toBeUndefined();
  expect(asked[4]).toMatchObject({ text: other.text, stop: true });
  // Each stop names the reading that it ends.
  expect(asked[1]!.reading).toBe(asked[0]!.reading);
  expect(asked[2]!.reading).toBe(asked[0]!.reading);
  expect(asked[3]!.reading).not.toBe(asked[0]!.reading);
  expect(asked[4]!.reading).toBe(asked[3]!.reading);

  reader.start(message);
  reader.stop();
  expect(reader.read()).toBeUndefined();
  expect(asked.at(-1)).toMatchObject({ stop: true });
  asked[3]!.answer(part(0, 60));
  await Bun.sleep(0);
  expect(reader.read()).toBeUndefined();
  expect(FakeAudio.all.some(({ playing }) => playing)).toBe(false);
});

test("a refusal says why, and can be put away", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).refuse(readAloudProblem(402));
  await until(() => phase(reader) === "failed", "the reason");
  expect(reader.read()!.problem).toBe("Your OpenAI account is out of credits.");
  reader.stop();
  expect(reader.read()).toBeUndefined();
});

test("without a connection it says so at once", async () => {
  const { reader, asked, next } = daemon();
  reader.start(message);
  (await next(1)).refuse(new Error("fetch failed"));
  await until(() => phase(reader) === "failed", "the reason");
  expect(reader.read()!.problem).toBe("Could not reach your computer.");
  expect(asked.filter(({ stop }) => !stop)).toHaveLength(1);
});

test("a connection that breaks for a moment is tried again from the same place", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  (await next(2)).refuse(new Error("fetch failed"));
  const again = await next(3);
  expect(again).toMatchObject({ from: 60 });
  expect(again.stop).toBeUndefined();
  again.answer(part(60, 5, true));
  await until(() => FakeSource.all[0]!.hasEnded, "the end of the audio");
  expect(phase(reader)).toBe("playing");
});

test("what is here is played before it says that the rest is missing", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  (await next(2)).refuse(new ReadAloudProblem("Could not read this message aloud."));
  await until(() => FakeSource.all[0]!.hasEnded, "the end of the audio");
  expect(phase(reader)).toBe("playing");
  FakeAudio.all[0]!.finish();
  expect(reader.read()).toMatchObject({
    phase: "failed",
    problem: "Could not read this message aloud.",
  });
});

test("goes on after the system paused it", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60, true));
  await until(() => phase(reader) === "playing", "the voice");
  FakeAudio.all[0]!.pause();
  expect(phase(reader)).toBe("paused");
  reader.resume();
  expect(phase(reader)).toBe("playing");
});

test("while it is paused nothing more is asked for", async () => {
  const { reader, asked, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  const second = await next(2);
  FakeAudio.all[0]!.pause();
  second.answer(part(60, 20));
  await until(() => FakeSource.all[0]!.buffer!.bytes.length === 80, "what was still on its way");
  await Bun.sleep(0);
  expect(asked).toHaveLength(2);

  reader.resume();
  expect(await next(3)).toMatchObject({ from: 80 });
  // Also when nothing was said for a while. And a paused one can be ended.
  FakeAudio.all[0]!.pause();
  asked[2]!.answer(part(80, 0));
  await Bun.sleep(0);
  expect(asked).toHaveLength(3);
  reader.resume();
  await next(4);
  FakeAudio.all[0]!.pause();
  asked[3]!.answer(part(80, 20));
  await until(() => FakeSource.all[0]!.buffer!.bytes.length === 100, "the last part");
  reader.stop();
  await Bun.sleep(0);
  expect(asked.slice(4)).toEqual([expect.objectContaining({ from: 100, stop: true })]);
});

test("going on asks for more at once, also when there is nothing left to play", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  const [audio] = FakeAudio.all;
  audio!.pause();
  (await next(2)).answer(part(60, 20));
  await until(() => FakeSource.all[0]!.buffer!.bytes.length === 80, "what was still on its way");
  audio!.isEmpty = true;
  reader.resume();
  expect(phase(reader)).toBe("loading");
  expect(await next(3)).toMatchObject({ from: 80 });

  // The system paused it again, and then does not let it play at all.
  audio!.pause();
  audio!.refuses = new DOMException("Interrupted", "AbortError");
  reader.resume();
  await Bun.sleep(0);
  expect(phase(reader)).toBe("paused");
  audio!.refuses = new DOMException("No", "NotAllowedError");
  reader.resume();
  await until(() => phase(reader) === "failed", "the reason");
  expect(reader.read()!.problem).toBe("This device could not play the voice.");
});

test("a voice that the system pauses as it begins can go on", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  const [audio] = FakeAudio.all;
  audio!.refuses = new DOMException("Interrupted", "AbortError");
  (await next(1)).answer(part(0, 60));
  await next(2);
  audio!.dispatchEvent(new Event("pause"));
  await Bun.sleep(0);
  expect(phase(reader)).toBe("paused");
  audio!.refuses = undefined;
  reader.resume();
  expect(phase(reader)).toBe("playing");
});

test("a connection that breaks while it is paused is tried again only once it goes on", async () => {
  const { reader, asked, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  FakeAudio.all[0]!.pause();
  (await next(2)).refuse(new Error("fetch failed"));
  await Bun.sleep(0);
  expect(asked).toHaveLength(2);
  expect(phase(reader)).toBe("paused");
  reader.resume();
  expect(await next(3)).toMatchObject({ from: 60 });
});

test("what goes wrong while it is paused is told at once", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  FakeAudio.all[0]!.pause();
  (await next(2)).refuse(readAloudProblem(402));
  await until(() => phase(reader) === "failed", "the reason");
  expect(reader.read()!.problem).toBe("Your OpenAI account is out of credits.");

  // And what went wrong before, once it is paused.
  reader.start(other);
  (await next(4)).answer(part(0, 60));
  (await next(5)).refuse(readAloudProblem(502));
  await until(() => FakeSource.all[1]!.hasEnded, "the end of the audio");
  expect(phase(reader)).toBe("playing");
  FakeAudio.all[1]!.pause();
  expect(phase(reader)).toBe("failed");
});

test("a misreading ends the voice at once, and trying again is another reading", async () => {
  const { reader, asked, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  (await next(2)).refuse(readAloudProblem(409));
  await until(() => phase(reader) === "failed", "the reason");
  expect(FakeAudio.all[0]!.playing).toBe(false);
  expect(reader.read()!.problem).toBe("The voice misread this message.");

  reader.start(message);
  const again = asked.at(-1)!;
  expect(again).toMatchObject({ from: "start" });
  expect(again.reading).not.toBe(asked[0]!.reading);
});

test("files that are shown with a message are not read", async () => {
  const { reader, asked, next } = daemon();
  reader.start({ ...message, hasFiles: true });
  expect(reader.read()!.leftOut).toBe(true);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  expect(reader.read()!.leftOut).toBe(true);
  expect(asked[0]).not.toHaveProperty("hasFiles");
});

test("nothing of a very long message is lost when the player is full", async () => {
  const { reader, next } = daemon();
  reader.start(message);
  (await next(1)).answer(part(0, 60));
  await until(() => phase(reader) === "playing", "the voice");
  const [source] = FakeSource.all;
  source!.isFull = true;
  (await next(2)).answer(part(60, 60, true));
  await Bun.sleep(0);
  expect(source!.buffer!.bytes).toHaveLength(60);
  source!.isFull = false;
  FakeAudio.all[0]!.dispatchEvent(new Event("timeupdate"));
  await until(() => source!.hasEnded, "the end of the audio");
  expect(source!.buffer!.bytes).toHaveLength(120);
});

const renata = { id: "renata", name: "Renata", language: "it-IT" } as const;
const marta = { id: "marta", name: "Marta", language: "es-ES" } as const;
const kate = { id: "sky", name: "Kate", language: "en" } as const;

const persona = (id: string, displayName: string, more = {}) => ({
  id,
  displayName,
  revision: 1,
  description: displayName,
  ...more,
});

test("the owner's other personas read a message in their language, if the daemon can", () => {
  const older = settingsCapabilitiesSchema.parse({
    ...SETTINGS_CAPABILITIES_BASE,
    personas: [
      persona("sky", "Kate"),
      persona("marta", "Marta", { language: "es-ES" }),
      // The daemon leaves her language out, as installed apps do not know it.
      persona("renata", "Renata"),
      persona("renata-public", "Renata (Public)", { audience: "public" }),
    ],
    operator: {
      available: false,
      providers: [],
      runtime_modes: ["full-access", "auto-accept-edits"],
    },
  });
  const now = { ...older, translated_reading: true } as const;
  expect(translatorsFor(now, "sky")).toEqual([marta, renata]);
  expect(translatorsFor(now, "renata")).toEqual([kate, marta]);
  expect(translatorsFor(older, "sky")).toEqual([]);
  expect(translatorsFor(undefined, "sky")).toEqual([]);
});

test("a translation names its reader in every request, and trying again asks for it anew", async () => {
  const { reader, asked } = daemon();
  reader.start({ ...message, translator: renata });
  asked[0]!.refuse(readAloudProblem(424, "en"));
  await until(() => phase(reader) === "failed", "the failure");
  expect(reader.read()!.problem).toBe("Could not translate this message.");

  reader.start(reader.read()!.message);
  const again = asked.at(-1)!;
  expect(again).toMatchObject({ personaId: "renata", text: message.text, from: "start" });
  // Stopped while it is still being translated.
  reader.stop();
  expect(asked.at(-1)).toMatchObject({
    personaId: "renata",
    reading: again.reading,
    stop: true,
  });
  expect(reader.read()).toBeUndefined();
});

/** More of a translation, before or with some audio. */
const words = (text: string, done = false, chunk = part(0, 0)): ReadAloudChunk => ({
  ...chunk,
  translation: { text, done },
});
const inItalian = { ...message, translator: renata };

test("a translation is shown before it is heard, grows, and stays after the reading", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  expect(reader.translation()).toBeUndefined();
  asked[0]!.answer(words("Ci vediamo "));
  expect(await next(2)).toMatchObject({ from: 0, translated: 11 });
  expect(phase(reader)).toBe("loading");
  const opening = reader.translation()!;
  expect(opening).toMatchObject({ rowId: "one", translator: renata, text: "Ci vediamo " });
  expect(opening.isWhole).toBe(false);

  asked[1]!.answer(words("alle otto.", true, part(0, 60, true)));
  await until(() => phase(reader) === "playing", "the voice");
  const whole = { ...opening, text: "Ci vediamo alle otto.", isWhole: true };
  expect(reader.translation()).toEqual(whole);
  FakeAudio.all[0]!.finish();
  expect(reader.read()).toBeUndefined();
  expect(reader.translation()).toEqual(whole);

  // Another message read as it is leaves it, and another translation takes its place.
  reader.start(other);
  expect(reader.translation()).toEqual(whole);
  reader.start({ ...inItalian, translator: marta });
  expect(reader.translation()).toBeUndefined();
});

test("stopping the voice keeps the translation, and gets what is missing of it", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  asked[0]!.answer(words("Ci vediamo "));
  await next(2);
  reader.stop();
  const stop = await next(3);
  expect(stop).toMatchObject({ stop: true, translated: 11 });
  expect(reader.translation()!.isWhole).toBe(false);
  // A long one takes more than one answer.
  stop.answer(words("alle "));
  const more = await next(4);
  expect(more).toMatchObject({ stop: true, translated: 16 });
  more.answer(words("otto.", true));
  await until(() => reader.translation()!.isWhole, "the rest");
  expect(reader.translation()!.text).toBe("Ci vediamo alle otto.");

  // One that the owner put away does not come back.
  reader.hideTranslation();
  reader.start(inItalian);
  asked[4]!.answer(words("Ci vediamo "));
  await next(6);
  reader.hideTranslation();
  asked[5]!.answer(words("alle otto.", true, part(0, 60)));
  await next(7);
  expect(reader.translation()).toBeUndefined();
  expect(phase(reader)).toBe("playing");
});

test("a translation that is still on its way when the chat is left does not appear", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  reader.hideTranslation();
  asked[0]!.answer(words("Ci vediamo alle otto.", true, part(0, 60)));
  await next(2);
  expect(reader.translation()).toBeUndefined();
  expect(phase(reader)).not.toBe("failed");
});

test("a translation with nothing to say ends by itself and stays on the screen", async () => {
  const { reader, asked } = daemon();
  reader.start(inItalian);
  asked[0]!.answer(words("| Lunedì | 9:20 |\n| --- | --- |", true, part(0, 0, true)));
  await until(() => !reader.read(), "the end");
  expect(reader.translation()!.isWhole).toBe(true);
  expect(asked).toHaveLength(1);
});

test("a voice that fails leaves the whole translation, and is tried again under the same one", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  asked[0]!.answer(words("Ci vediamo alle otto.", true));
  (await next(2)).refuse(readAloudProblem(502));
  await until(() => phase(reader) === "failed", "the failure");
  const shown = reader.translation()!;
  expect(shown.isWhole).toBe(true);

  reader.start(reader.read()!.message);
  expect(reader.translation()).toBe(shown);
  const again = asked.at(-1)!;
  again.answer(words("Ci vediamo alle otto.", true, part(0, 60, true)));
  await until(() => phase(reader) === "playing", "the voice");
  expect(reader.translation()).toEqual(shown);
});

test("a translation that breaks off is not left on the screen", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  asked[0]!.answer(words("Ci vediamo "));
  (await next(2)).refuse(readAloudProblem(424));
  await until(() => phase(reader) === "failed", "the failure");
  (await next(3)).refuse(readAloudProblem(424));
  await until(() => !reader.translation(), "the end of the part");
});

test("a translation goes on while its voice is paused", async () => {
  const { reader, asked, next } = daemon();
  reader.start(inItalian);
  asked[0]!.answer(words("Ci vediamo ", false, part(0, 60)));
  await until(() => phase(reader) === "playing", "the voice");
  FakeAudio.all[0]!.pause();
  (await next(2)).answer(words("alle ", false, part(60, 0)));
  (await next(3)).answer(words("otto.", true, part(60, 0)));
  await until(() => reader.translation()!.isWhole, "the rest");
  await Bun.sleep(0);
  expect(asked).toHaveLength(3);
});
