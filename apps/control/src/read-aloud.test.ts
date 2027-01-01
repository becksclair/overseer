import { afterEach, expect, jest, mock, test } from "bun:test";
import { readAloudChunkSchema, settingsCapabilitiesSchema } from "@overseer/protocol";
import { LiveCreditsExhausted, LiveSessionRateLimit } from "@overseer/provider-openai";
import { NotReadAsWritten } from "@overseer/provider-openai/read-aloud";
import { TranslationFailed } from "@overseer/provider-openai/translation";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import {
  createReadings,
  NothingToRead,
  ReadingGone,
  type GenerateReadAloud,
  type TranslateMessage,
} from "./read-aloud.ts";
import { createControlService } from "./service.ts";

const KATE_VOICE = "voice_6b268b111f54819186c1060a73ff5165";
const VOICE = { voice: "senda", style: "Warm.", outputGainDb: 0 };
const more = { reading: "one", sessionId: "chat", text: "See you at eight.", from: 0 };
const ask = { ...more, from: "start" as const };
const tone = (ms: number) =>
  new Uint8Array(Int16Array.from({ length: 24 * ms }, (_, i) => Math.sin(i / 10) * 4_000).buffer);

/** A voice that says what the test tells it to. */
function voice() {
  const readings: Array<
    Parameters<GenerateReadAloud>[0] & { end: () => void; fail: (error: Error) => void }
  > = [];
  const generate = mock<GenerateReadAloud>((input) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
    readings.push({ ...input, end: resolve, fail: reject });
    return promise;
  });
  return { generate, readings };
}

const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

test("audio is handed out while it is being said, and all of it adds up to the kept reading", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const first = reader.read(ask, VOICE);
  expect(readings[0]).toMatchObject({ voice: "senda", text: ask.text });
  readings[0]!.onAudio(tone(400));
  const chunks = [await first];
  expect(chunks[0]).toMatchObject({ done: false, leftOut: false });
  expect(Buffer.from(chunks[0]!.audio, "base64").readUInt16BE() & 0xffe0).toBe(0xffe0);

  const second = reader.read({ ...more, from: chunks[0]!.next }, VOICE);
  readings[0]!.onAudio(tone(400));
  readings[0]!.end();
  chunks.push(await second);
  while (!chunks.at(-1)!.done)
    chunks.push(await reader.read({ ...more, from: chunks.at(-1)!.next }, VOICE));

  const whole = await reader.read({ ...ask, reading: "two" }, VOICE);
  expect(whole.done).toBe(true);
  const joined = Buffer.concat(chunks.map(({ audio }) => Buffer.from(audio, "base64")));
  expect(Buffer.from(whole.audio, "base64").equals(joined)).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
  await reader.close();
});

test("another voice, another loudness and other words are other readings", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const read = async (text: string, as = VOICE) => {
    const chunk = reader.read({ ...ask, reading: `${readings.length}`, text }, as);
    const reading = readings.at(-1)!;
    reading.onAudio(tone(400));
    reading.end();
    return Buffer.from((await chunk).audio, "base64");
  };
  const quiet = await read("Yes.");
  const loud = await read("Yes.", { ...VOICE, outputGainDb: 6 });
  expect(loud.equals(quiet)).toBe(false);
  await read("Yes.", { ...VOICE, voice: "marin" });
  await read("Yes.", { ...VOICE, style: "Calm." });
  await read("No.");
  expect(generate).toHaveBeenCalledTimes(5);
  await reader.close();
});

test("stopping ends the voice, and only another reading begins anew", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const waiting = failure(reader.read(ask, VOICE));
  await reader.read({ ...more, stop: true }, VOICE);
  expect(readings[0]!.signal.aborted).toBe(true);
  expect(await waiting).toBeInstanceOf(ReadingGone);
  // Its first request can come after the stop.
  for (const late of [ask, more])
    expect(await failure(reader.read(late, VOICE))).toBeInstanceOf(ReadingGone);
  await reader.read({ ...more, reading: "early", stop: true }, VOICE);
  expect(await failure(reader.read({ ...ask, reading: "early" }, VOICE))).toBeInstanceOf(
    ReadingGone,
  );
  expect(generate).toHaveBeenCalledTimes(1);

  const again = reader.read({ ...ask, reading: "two" }, VOICE);
  readings[1]!.onAudio(tone(400));
  readings[1]!.end();
  expect((await again).audio).not.toBe("");
  // Stopping a finished one keeps it.
  await reader.read({ ...more, reading: "two", stop: true }, VOICE);
  await reader.read({ ...ask, reading: "three" }, VOICE);
  expect(generate).toHaveBeenCalledTimes(2);
  await reader.close();
});

test("a stop ends only its own reading of the same words", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const phone = { ...ask, reading: "phone" };
  const desktop = { ...ask, reading: "desktop" };
  const late = { ...more, reading: "desktop" };
  const waiting = [reader.read(phone, VOICE), reader.read(desktop, VOICE)];
  expect(generate).toHaveBeenCalledTimes(1);

  await reader.read({ ...phone, stop: true }, VOICE);
  // Late, for a reading that is over, and once more.
  await reader.read({ ...ask, reading: "earlier", stop: true }, VOICE);
  await reader.read({ ...phone, stop: true }, VOICE);
  expect(readings[0]!.signal.aborted).toBe(false);
  readings[0]!.onAudio(tone(400));
  const [, heard] = await Promise.all(waiting);
  const { audio, next } = heard!;
  expect(audio).not.toBe("");

  const last = failure(reader.read({ ...late, from: next }, VOICE));
  await reader.read({ ...late, stop: true }, VOICE);
  expect(readings[0]!.signal.aborted).toBe(true);
  expect(await last).toBeInstanceOf(ReadingGone);
  await reader.close();
});

test("what was said before a failure is still handed out, and nothing but a new reading tries again", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const first = reader.read(ask, VOICE);
  readings[0]!.onAudio(tone(400));
  const { next } = await first;
  readings[0]!.onAudio(tone(100));
  readings[0]!.fail(new Error("broken"));
  const rest = await reader.read({ ...more, from: next }, VOICE);
  expect(rest.audio).not.toBe("");
  for (const from of [rest.next, rest.next, rest.next])
    expect(await failure(reader.read({ ...more, from }, VOICE))).toMatchObject({
      message: "broken",
    });
  expect(generate).toHaveBeenCalledTimes(1);

  const again = failure(reader.read({ ...ask, reading: "two" }, VOICE));
  expect(generate).toHaveBeenCalledTimes(2);
  await reader.close();
  expect(await again).toBeInstanceOf(ReadingGone);
});

test("a failure before the first sound does not begin again when the app only goes on", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const first = failure(reader.read(ask, VOICE));
  readings[0]!.fail(new Error("broken"));
  expect(await first).toMatchObject({ message: "broken" });
  for (const late of [more, more, ask])
    expect(await failure(reader.read(late, VOICE))).toMatchObject({ message: "broken" });
  expect(await failure(reader.read({ ...more, reading: "unknown" }, VOICE))).toBeInstanceOf(
    ReadingGone,
  );
  expect(generate).toHaveBeenCalledTimes(1);
  await reader.close();
});

test("a misreading is told at once, before the rest of what was said", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const first = reader.read(ask, VOICE);
  readings[0]!.onAudio(tone(400));
  const { next } = await first;
  readings[0]!.onAudio(tone(400));
  readings[0]!.fail(new NotReadAsWritten());
  expect(await failure(reader.read({ ...more, from: next }, VOICE))).toBeInstanceOf(
    NotReadAsWritten,
  );
  await reader.close();
});

test("a reading is kept for a day from when it was made, however often it is played", async () => {
  using clock = stoppedClock();
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const play = (reading: string) => reader.read({ ...ask, reading }, VOICE);
  const first = play("first");
  readings[0]!.onAudio(tone(400));
  readings[0]!.end();
  const { next } = await first;

  const hour = 60 * 60 * 1_000;
  jest.setSystemTime(Date.now() + 23 * hour);
  expect((await play("later")).done).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
  jest.setSystemTime(Date.now() + hour);
  // What is left of it goes with the next look, for those who heard it as well.
  jest.advanceTimersByTime(10 * 60 * 1_000);
  expect(
    await failure(reader.read({ ...more, reading: "later", from: next }, VOICE)),
  ).toBeInstanceOf(ReadingGone);
  const anew = failure(play("much later"));
  expect(generate).toHaveBeenCalledTimes(2);
  await clock.over(reader.close());
  await anew;
});

test("closing waits until every session of the voice is billed", async () => {
  const { generate, readings } = voice();
  const reader = createReadings(generate);
  const waiting = failure(reader.read(ask, VOICE));
  const bill = Promise.withResolvers<void>();
  readings[0]!.onOpen(bill.promise);
  let isClosed = false;
  const closing = reader.close().then(() => (isClosed = true));
  expect(await waiting).toBeInstanceOf(ReadingGone);
  await Bun.sleep(0);
  expect(isClosed).toBe(false);
  bill.resolve();
  await closing;
});

test("deleting a conversation drops every reading", async () => {
  const { readings, generate } = voice();
  const reader = createReadings(generate);
  const first = reader.read(ask, VOICE);
  readings[0]!.onAudio(tone(400));
  readings[0]!.end();
  const { next } = await first;
  reader.forget();
  expect(await failure(reader.read({ ...more, from: next }, VOICE))).toBeInstanceOf(ReadingGone);
  await reader.close();
});

test("a message with nothing to say reaches no voice", async () => {
  const { generate } = voice();
  const reader = createReadings(generate);
  expect(await failure(reader.read({ ...ask, text: "```\nvoid 0\n```" }, VOICE))).toBeInstanceOf(
    NothingToRead,
  );
  expect(generate).not.toHaveBeenCalled();
  await reader.close();
});

test("a voice that nobody listens to any more stops, and one that is slow does not", async () => {
  using clock = stoppedClock();
  const { readings, generate } = voice();
  const reader = createReadings(generate);
  const slow = await clock.over(reader.read(ask, VOICE));
  expect(slow).toEqual({ audio: "", next: 0, done: false, leftOut: false });
  await clock.over(reader.read(more, VOICE));
  expect(readings[0]!.signal.aborted).toBe(false);
  await clock.pass(30_000);
  expect(readings[0]!.signal.aborted).toBe(true);
  await reader.close();
});

const RENATA = { ...VOICE, voice: "renata", language: "it-IT" } as const;

/** A translator that writes what the test tells it to. */
function translator() {
  const asked: Array<
    Parameters<TranslateMessage>[0] & {
      say: (words: string) => void;
      end: () => void;
      fail: (error: Error) => void;
    }
  > = [];
  const translate = mock<TranslateMessage>((input) => {
    let writer!: ReadableStreamDefaultController<string>;
    const words = new ReadableStream<string>({ start: (controller) => void (writer = controller) });
    asked.push({
      ...input,
      say: (part) => writer.enqueue(part),
      end: () => writer.close(),
      fail: (error) => writer.error(error),
    });
    return words;
  });
  return { translate, asked };
}

/** What a voice was given of a text that still grows. */
function given(text: string | AsyncIterable<string>) {
  const heard = { words: "", isOver: false };
  void (async () => {
    for await (const part of text) heard.words += part;
    heard.isOver = true;
  })().catch(() => {});
  return heard;
}

test("a translation is shown as it is written, and read once its Markdown is settled", async () => {
  const { generate, readings } = voice();
  const { translate, asked } = translator();
  const reader = createReadings(generate, translate);
  const text = "**Plan**\n\n1. [Bar](https://bar.example)\n2. Home";
  const first = reader.read({ ...ask, text }, RENATA);
  expect(asked[0]).toMatchObject({ text, language: "it-IT" });
  const heard = given(readings[0]!.text);

  const opening = "Ecco il piano di stasera. Prima andiamo ";
  asked[0]!.say(opening);
  // No sound is there yet.
  expect(await first).toEqual({
    audio: "",
    next: 0,
    done: false,
    leftOut: false,
    translation: { text: opening, done: false },
  });
  await until(() => heard.words === "Ecco il piano di stasera.", "the first sentence");

  const second = reader.read({ ...more, text, translated: opening.length }, RENATA);
  const rest = "al [bar](https://bar.example), poi **a casa**.\n\n1. Luci\n2. Musica";
  asked[0]!.say(rest);
  asked[0]!.end();
  expect((await second).translation!.text).toBe(rest);
  await until(() => heard.isOver, "the end of the words");
  expect(heard.words).toBe(
    "Ecco il piano di stasera. Prima andiamo al bar, poi a casa.\n\n1. Luci\n\n2. Musica",
  );
  await reader.close();
});

test("a stop while it is being translated ends the voice, and what is shown gets its end", async () => {
  const { generate, readings } = voice();
  const { translate, asked } = translator();
  const reader = createReadings(generate, translate);
  const waiting = failure(reader.read(ask, RENATA));
  // Nothing is shown yet, so nothing is waited for.
  expect(await reader.read({ ...more, translated: 0, stop: true }, RENATA)).not.toHaveProperty(
    "translation",
  );
  expect(readings[0]!.signal.aborted).toBe(true);
  expect(await waiting).toBeInstanceOf(ReadingGone);

  const opening = "Ci vediamo alle otto, davanti al cinema, ";
  const again = reader.read({ ...ask, reading: "two" }, RENATA);
  asked[0]!.say(opening);
  expect((await again).translation!.text).toBe(opening);
  const stop = { ...more, reading: "two", translated: opening.length, stop: true };
  const stopped = reader.read(stop, RENATA);
  expect(readings[1]!.signal.aborted).toBe(true);
  // It goes on growing, for as long as it takes.
  const middle = "e porta le chiavi della casa al mare, ";
  asked[0]!.say(`${middle}mi `);
  expect((await stopped).translation).toEqual({ text: `${middle}mi `, done: false });
  const text = `${opening}${middle}mi `;
  const rest = reader.read({ ...stop, translated: text.length }, RENATA);
  asked[0]!.say("servono.");
  asked[0]!.end();
  expect((await rest).translation).toEqual({ text: "servono.", done: true });

  const third = reader.read({ ...ask, reading: "three" }, RENATA);
  expect((await third).translation).toEqual({ text: `${text}servono.`, done: true });
  expect(translate).toHaveBeenCalledTimes(1);
  await reader.close();
});

test("a voice that fails still hands out the whole translation, and trying again keeps it", async () => {
  const { generate, readings } = voice();
  const { translate, asked } = translator();
  const reader = createReadings(generate, translate);
  const first = reader.read(ask, RENATA);
  readings[0]!.fail(new NotReadAsWritten());
  asked[0]!.say("Ci vediamo ");
  asked[0]!.say("alle otto.");
  asked[0]!.end();
  const { translation } = await first;
  expect(translation).toEqual({ text: "Ci vediamo alle otto.", done: true });
  const translated = translation!.text.length;
  expect(await failure(reader.read({ ...more, translated }, RENATA))).toBeInstanceOf(
    NotReadAsWritten,
  );

  await reader.read({ ...ask, reading: "two" }, RENATA);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(translate).toHaveBeenCalledTimes(1);
  await reader.close();
});

test("a table is translated to be looked at, and has nothing to say", async () => {
  const { translate, asked } = translator();
  const said: string[] = [];
  const reader = createReadings(async ({ text }) => {
    for await (const part of text) said.push(part);
  }, translate);
  const text = "| Monday | 9:20 |\n| --- | --- |";
  const italian = "| Lunedì | 9:20 |\n| --- | --- |";
  expect(await failure(reader.read({ ...ask, text }, VOICE))).toBeInstanceOf(NothingToRead);

  const request = { ...ask, reading: "two", text };
  const first = reader.read(request, RENATA);
  asked[0]!.say(italian);
  asked[0]!.end();
  const translated = (await first).translation!.text.length;
  expect(translated).toBe(italian.length);
  expect(await reader.read({ ...request, from: 0, translated }, RENATA)).toMatchObject({
    audio: "",
    done: true,
    leftOut: true,
  });
  expect(said).toEqual([]);
  await reader.close();
});

test("a failed translation is told and never replaced by the original", async () => {
  const { translate, asked } = translator();
  const said: string[] = [];
  const reader = createReadings(async ({ text }) => {
    for await (const part of text) said.push(part);
  }, translate);
  const first = failure(reader.read(ask, RENATA));
  asked[0]!.say("Ci");
  asked[0]!.fail(new TranslationFailed("it broke off"));
  expect(await first).toBeInstanceOf(TranslationFailed);
  expect(said).toEqual([]);

  const again = reader.read({ ...ask, reading: "two" }, RENATA);
  asked[1]!.say("Ci vediamo alle otto.");
  asked[1]!.end();
  expect((await again).translation!.done).toBe(true);
  await reader.close();
});

const services: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
});

function api(generateReadAloud?: GenerateReadAloud, translateMessage?: TranslateMessage) {
  const ledger = new Ledger(":memory:");
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.get("authorization") === "desktop" ? { kind: "admin" } : false,
    generateReadAloud,
    translateMessage,
  });
  services.push({
    async close() {
      await service.close();
      ledger.close();
    },
  });
  const open = (sessionId: string, personaId: string, voiceId: string) => {
    const { settings } = ledger.defaultSettings();
    ledger.startSessionConnection(sessionId, "openai", "desktop", {
      ...settings,
      persona_id: personaId,
      realtime: { ...settings.realtime, voice: voiceId },
    });
  };
  const read = (input: unknown, authorization = "desktop") =>
    fetch(`http://127.0.0.1:${service.port}/v1/read-aloud`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  const capabilities = async (query = "") =>
    settingsCapabilitiesSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${service.port}/v1/settings/capabilities${query}`, {
          headers: { authorization: "desktop" },
        })
      ).json(),
    );
  return { ledger, open, read, capabilities };
}

test("a message is read in the voice that its own conversation has on calls", async () => {
  const { generate, readings } = voice();
  const { ledger, open, read } = api(generate);
  open("kate", "sky", KATE_VOICE);
  open("coral", "sky", "coral");
  open("marta", "marta", "senda");
  open("halo", "sky", "halo");
  open("stale", "sky", "senda");
  open("accent", "sky", "marin");
  // An installed chat still has the old snapshot, including its original playback gain.
  ledger.database
    .query(`UPDATE session_persona_snapshots SET snapshot_json =
    json_remove(snapshot_json, '$.readingStyle', '$.readingAccent') WHERE session_id IN ('kate','halo')`)
    .run();
  ledger.database
    .query(`UPDATE session_persona_snapshots SET snapshot_json =
    json_set(json_remove(snapshot_json, '$.readingStyle'), '$.readingAccent', 'Stored accent')
    WHERE session_id = 'accent'`)
    .run();
  const written = () => ledger.database.query("SELECT total_changes() AS n").get();
  const before = written();

  for (const [index, [sessionId, expected, accent]] of (
    [
      ["kate", KATE_VOICE, "American"],
      ["coral", "coral", "American"],
      ["marta", "senda", ""],
      ["halo", "halo", "British"],
      ["stale", KATE_VOICE, "American"],
      ["accent", "marin", "American"],
    ] as const
  ).entries()) {
    const response = read({
      ...ask,
      reading: sessionId,
      sessionId,
      text: `**Hola**, \`see\` you ${index}.`,
    });
    await until(() => readings[index], "the voice to be asked");
    expect(readings[index]).toMatchObject({
      voice: expected,
      style: accent ? expect.stringContaining(accent) : "",
      text: `Hola, see you ${index}.`,
    });
    readings[index]!.onAudio(tone(400));
    readings[index]!.end();
    const chunk = readAloudChunkSchema.parse(await (await response).json());
    expect(chunk).toMatchObject({ leftOut: false });
    expect(chunk.audio).not.toBe("");
  }
  expect(written()).toEqual(before);
});

test("the daemon uses each bundled voice and its call gain, including public sessions", async () => {
  const { generate, readings } = voice();
  const { ledger, open, read } = api(generate);
  // A short tone stays in one chunk through the encoder flush.
  const expected = createReadings(async ({ onAudio }) => onAudio(tone(150)));
  try {
    for (const { id } of ledger.personaCatalog()) {
      const persona = ledger.personaPackage(id);
      const selected = persona.voices.openai;
      const gain =
        persona.voiceOptions?.openai?.find((option) => option.id === selected)?.outputGainDb ?? 0;
      open(id, id, selected);
      const request = { ...ask, reading: id, sessionId: id, text: `A message for ${id}.` };
      const index = readings.length;
      const response = read(request);
      await until(() => readings[index], "the voice to be asked");
      const reading = readings[index]!;
      expect(reading.voice).toBe(selected);
      if (persona.readingStyle) expect(reading.style).toContain(persona.readingStyle);
      else expect(reading.style).toBe("");
      reading.onAudio(tone(150));
      reading.end();
      const chunk = readAloudChunkSchema.parse(await (await response).json());
      const reference = await expected.read(request, {
        voice: selected,
        style: reading.style,
        outputGainDb: gain,
      });
      expect(
        Buffer.from(chunk.audio, "base64").equals(Buffer.from(reference.audio, "base64")),
      ).toBe(true);
    }
  } finally {
    await expected.close();
  }
});

test("another persona reads a translation, as the owner has set that one, and once a day", async () => {
  const { generate, readings } = voice();
  const { translate, asked } = translator();
  const { ledger, open, read } = api(generate, translate);
  open("chat", "sky", "coral");
  const hear = async (personaId: string) => {
    const [count, translations] = [readings.length, asked.length];
    const response = read({ ...ask, reading: crypto.randomUUID(), personaId });
    await Promise.race([response, until(() => readings[count], "the voice to be asked")]);
    asked[translations]?.say("Ci vediamo alle otto.");
    asked[translations]?.end();
    readings[count]?.onAudio(tone(400));
    readings[count]?.end();
    return readAloudChunkSchema.parse(await (await response).json());
  };

  const renata = ledger.personaPackage("renata");
  await hear("renata");
  expect(asked[0]).toMatchObject({ text: ask.text, language: "it-IT" });
  expect(readings[0]).toMatchObject({
    voice: renata.voices.openai,
    style: expect.stringContaining(renata.readingStyle!),
  });
  // Played again, nothing is translated or said anew.
  expect(await hear("renata")).toMatchObject({
    done: true,
    translation: { text: "Ci vediamo alle otto.", done: true },
  });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(translate).toHaveBeenCalledTimes(1);

  await hear("marta");
  expect(asked[1]).toMatchObject({ language: "es-ES" });
  expect(readings[1]).toMatchObject({ voice: "senda" });
  const { revision, settings } = ledger.defaultSettings();
  const madrid = "voice_6b2495e7072081918a470e776700814c";
  const realtime = { ...settings.realtime, voice: madrid };
  ledger.updateDefaultSettings(revision, { ...settings, persona_id: "marta", realtime });
  await hear("marta");
  expect(readings[2]).toMatchObject({ voice: madrid });
  expect(translate).toHaveBeenCalledTimes(2);
  await hear("sky");
  expect(asked[2]).toMatchObject({ language: "en" });
  expect(readings[3]).toMatchObject({ voice: KATE_VOICE });
});

test("translations are offered only to apps that ask, by a daemon that can read", async () => {
  const { generate } = voice();
  const { capabilities } = api(generate, translator().translate);
  expect(await capabilities()).not.toHaveProperty("translated_reading");
  const query = "?translatedReading=1";
  expect(await capabilities(query)).toHaveProperty("translated_reading", true);
  expect(await api().capabilities(query)).not.toHaveProperty("translated_reading");
});

test("only a paired app and a known conversation reach the voice", async () => {
  const { generate } = voice();
  const { open, read } = api(generate);
  open("chat", "sky", KATE_VOICE);
  expect((await read(ask, "stranger")).status).toBe(401);
  expect((await read({ ...ask, sessionId: "nobody" })).status).toBe(404);
  for (const from of [-1, "1", undefined]) expect((await read({ ...ask, from })).status).toBe(400);
  // A start has no other place.
  expect((await read({ ...ask, start: true, from: 1 })).status).toBe(400);
  expect((await read({ ...ask, from: 1 })).status).toBe(410);
  expect((await read({ ...ask, voice: "marin" })).status).toBe(400);
  expect((await read({ ...ask, text: "a".repeat(1_100_000) })).status).toBe(413);
  expect((await read({ ...ask, text: "![a](a.png)" })).status).toBe(422);
  expect(generate).not.toHaveBeenCalled();
  expect((await api().read(ask)).status).toBe(503);
});

test.each([
  [402, new LiveCreditsExhausted()],
  [409, new NotReadAsWritten()],
  [424, new TranslationFailed("sensitive provider message")],
  [429, new LiveSessionRateLimit(null)],
  [502, new Error("sensitive provider message")],
])("a failure of the voice is a %i without its details", async (status, error) => {
  const { open, read } = api(() => Promise.reject(error));
  open("chat", "sky", KATE_VOICE);
  const response = await read(ask);
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("sensitive");
});
