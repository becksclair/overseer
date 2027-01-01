import { Mp3Encoder } from "@breezystack/lamejs";
import { readAloudText } from "@overseer/operator-contract/display";
import {
  withoutApparition,
  type ReadAloudChunk,
  type ReadAloudRequest,
  type VoiceLocale,
} from "@overseer/protocol";
import { NotReadAsWritten } from "@overseer/provider-openai/read-aloud";
import { amplified } from "./voice-preview.ts";

export type GenerateReadAloud = (input: {
  voice: string;
  style: string;
  /** All of it, or its parts as they are translated. */
  text: string | AsyncIterable<string>;
  signal: AbortSignal;
  /** Mono PCM16LE at 24 kHz, as soon as it is spoken. */
  onAudio: (pcm: Uint8Array) => void;
  /** Settles once a session of the voice is closed and billed, which can be after the reading. */
  onOpen: (closed: Promise<void>) => void;
}) => Promise<void>;

/** Translates a message, and hands on its words as they come. */
export type TranslateMessage = (input: {
  text: string;
  language: VoiceLocale;
  signal: AbortSignal;
}) => AsyncIterable<string>;

export type ReadAloudVoice = {
  voice: string;
  style: string;
  outputGainDb: number;
  /** She reads a translation into this language. */
  language?: VoiceLocale;
};

const RATE = 24_000;
const KBPS = 96;
/** A fifth of a second. Less at a time would only mean more requests. */
const LEAST_BYTES = (KBPS * 1_000) / 8 / 5;
const MOST_BYTES = 256 * 1_024;
/** About a line of a translation, which is shown before it is heard. */
const LEAST_CHARACTERS = 40;
const WAIT_MS = 20_000;
/** Nobody asks for more: the app is gone, so she stops reading. */
const LEASE_MS = 30_000;
const KEEP_MS = 24 * 60 * 60 * 1_000;
const KEEP_BYTES = 64 * 1_024 * 1_024;
const TIDY_MS = 10 * 60 * 1_000;
/** For so long a reading that ended is remembered, so that a late request does not begin it. */
const REMEMBER_MS = 60 * 60 * 1_000;

/** There is nothing in the message that can be said. */
export class NothingToRead extends Error {
  constructor() {
    super("Nothing in this message can be read aloud.");
  }
}

/** The app wants to go on with a reading that is not here any more. */
export class ReadingGone extends Error {
  constructor() {
    super("The reading was interrupted.");
  }
}

type Changes = Set<() => void>;
const told = (changes: Changes) => {
  for (const look of changes) look();
};

/** Waits until it is so, with a look at each change, or for as long as a request may take. */
async function until(isSo: () => boolean, ...changes: Changes[]) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const look = () => {
    if (isSo()) resolve();
  };
  const timer = setTimeout(resolve, WAIT_MS);
  for (const each of changes) each.add(look);
  look();
  await promise;
  clearTimeout(timer);
  for (const each of changes) each.delete(look);
}

/** Up to where more words cannot change how the Markdown before them is read. */
function settledLength(text: string): number {
  const paragraph = text.lastIndexOf("\n\n") + 1;
  const rest = text.slice(paragraph);
  // A mark can still turn out to be a link, code or a table.
  if (/[*_`[\]|<$~\\]/u.test(rest)) return paragraph;
  const sentences = /^.*[.!?…]["”»)]*(?=\s)/su.exec(rest);
  return paragraph + (sentences?.[0].length ?? 0);
}

/** A message in another language. It comes faster than it is read, so it is shown before that. */
class Translation {
  text = "";
  done = false;
  error: unknown;
  private readonly madeAt = Date.now();
  private readonly ended = new AbortController();
  readonly changes: Changes = new Set();

  constructor(
    translate: TranslateMessage,
    text: string,
    language: VoiceLocale,
    private readonly verbatim: boolean | undefined,
  ) {
    void this.fill(translate({ text, language, signal: this.ended.signal }));
  }

  private async fill(parts: AsyncIterable<string>) {
    try {
      for await (const part of parts) {
        this.text += part;
        told(this.changes);
      }
      this.done = true;
    } catch (error) {
      this.error = error ?? new Error("Translating failed");
    }
    told(this.changes);
  }

  get isOver() {
    return this.done || this.error !== undefined;
  }

  get isExpired() {
    return Date.now() - this.madeAt >= KEEP_MS;
  }

  /** Nothing of one that failed, as it is not to be shown. */
  after(from: number) {
    if (this.error === undefined) return { text: this.text.slice(from), done: this.done };
  }

  /** The words as they are read aloud, each once nothing can change them any more. */
  async *spoken(): AsyncGenerator<string> {
    let given = 0;
    let seen = 0;
    for (;;) {
      if (this.error !== undefined) throw this.error;
      const { length } = this.text;
      const settled = this.done ? length : settledLength(this.text);
      if (settled === seen) {
        if (this.done) return;
        await until(() => this.isOver || this.text.length > length, this.changes);
        continue;
      }
      seen = settled;
      const { text } = readAloudText(this.text.slice(0, settled), { verbatim: this.verbatim });
      // The space between two blocks can change with what follows, but no word does.
      const letters = Array.from(text.matchAll(/\S/gu));
      const last = letters[given - 1];
      if (letters.length <= given) continue;
      given = letters.length;
      yield text.slice(last ? last.index + last[0].length : 0);
    }
  }

  stop(reason: Error) {
    this.ended.abort(reason);
  }
}

class Clip {
  audio = Buffer.alloc(0);
  done = false;
  error: unknown;
  usedAt = Date.now();
  private readonly madeAt = Date.now();
  /** The readings that hear it. */
  readonly listeners = new Set<string>();
  private readonly ended = new AbortController();
  private readonly changes: Changes = new Set();
  private lease: ReturnType<typeof setTimeout> | undefined;

  constructor(
    generate: GenerateReadAloud,
    { voice, style, outputGainDb }: ReadAloudVoice,
    text: string,
    readonly translation: Translation | undefined,
    onOpen: (closed: Promise<void>) => void,
  ) {
    const encoder = new Mp3Encoder(1, RATE, KBPS);
    const add = (mp3: ArrayLike<number>) => {
      this.audio = Buffer.concat([this.audio, new Uint8Array(mp3)]);
      told(this.changes);
    };
    const { signal } = this.ended;
    void generate({
      voice,
      style,
      text: translation?.spoken() ?? text,
      signal,
      onOpen,
      onAudio: (pcm) => {
        if (!signal.aborted) add(encoder.encodeBuffer(amplified(pcm, outputGainDb)));
      },
    })
      .then(
        () => {
          // A translation can have nothing that is said, like a table.
          if (this.audio.length) add(encoder.flush());
          this.done = true;
        },
        (error: unknown) => {
          this.error = error ?? new Error("Reading aloud failed");
        },
      )
      .finally(() => {
        clearTimeout(this.lease);
        told(this.changes);
      });
  }

  get isOver() {
    return this.done || this.error !== undefined;
  }

  /** It holds private words, so it goes a day after it was made, however often it is played. */
  get isExpired() {
    return Date.now() - this.madeAt >= KEEP_MS;
  }

  /** Waits for some audio after `from`, for more of the translation, or for the end. */
  async after(from: number, translated = 0) {
    this.usedAt = Date.now();
    clearTimeout(this.lease);
    const { translation } = this;
    const isReady = () => {
      if (this.audio.length - from >= LEAST_BYTES) return true;
      const words = translation?.after(translated)?.text.length ?? 0;
      // The voice can fail before all of the translation is here. A stop waits for nothing.
      const isWritten = !translation || translation.isOver || this.error instanceof ReadingGone;
      return words >= (isWritten ? 1 : LEAST_CHARACTERS) || (this.isOver && isWritten);
    };
    await until(isReady, this.changes, ...(translation ? [translation.changes] : []));
    if (!this.isOver && !this.changes.size)
      this.lease = setTimeout(() => this.stop(new ReadingGone()), LEASE_MS);

    if (this.error instanceof ReadingGone) throw this.error;
    const written = translation?.after(translated);
    // Nobody should hear more of something else than what is written.
    const isMisread = this.error instanceof NotReadAsWritten;
    const audio = this.audio.subarray(from, isMisread ? from : from + MOST_BYTES);
    const isMore = audio.length || written?.text || written?.done === false;
    if (!isMore && this.error !== undefined) throw this.error;
    const next = from + audio.length;
    return {
      audio,
      next,
      done: this.done && next === this.audio.length,
      ...(written && { translation: written }),
    };
  }

  stop(reason: Error) {
    clearTimeout(this.lease);
    if (this.isOver) return;
    // At once, so that nobody else begins to listen to it.
    this.error = reason;
    this.ended.abort(reason);
    told(this.changes);
  }
}

/**
 * One time that somebody listens to a message. It has no clip once it was stopped, and the app can
 * still get the rest of the translation.
 */
type Reading = { clip?: Clip; translation?: Translation | undefined; usedAt: number };

/**
 * Reads messages aloud, and keeps each reading to play it again. They hold private words, so they
 * are only in memory: they go when a conversation is deleted, after a day, and with the daemon.
 */
export function createReadings(generate: GenerateReadAloud, translate?: TranslateMessage) {
  /** What can be played again, by its voice and the words in the chat. */
  const clips = new Map<string, Clip>();
  /** Apart from the clips, so that a voice that failed or was stopped can begin again with them. */
  const translations = new Map<string, Translation>();
  const readings = new Map<string, Reading>();
  const open = new Set<Promise<void>>();

  function tidy() {
    let bytes = 0;
    const latestFirst = Array.from(clips).toSorted(([, a], [, b]) => b.usedAt - a.usedAt);
    for (const [key, clip] of latestFirst) {
      bytes += clip.audio.length;
      const isTooMuch = clip.done && bytes > KEEP_BYTES;
      if (clip.error !== undefined || clip.isExpired || isTooMuch) clips.delete(key);
    }
    for (const [key, { error, isExpired }] of translations)
      if (error !== undefined || isExpired) translations.delete(key);

    const kept = new Set(clips.values());
    for (const [id, { clip, usedAt }] of readings) {
      if (clip && kept.has(clip)) continue;
      if (clip?.isExpired || Date.now() - usedAt >= REMEMBER_MS) readings.delete(id);
    }
  }
  const tidying = setInterval(tidy, TIDY_MS);
  tidying.unref?.();

  function track(closed: Promise<void>) {
    open.add(closed);
    void closed.finally(() => open.delete(closed));
  }

  function forget() {
    for (const { clip } of readings.values()) clip?.stop(new ReadingGone());
    for (const translation of translations.values()) translation.stop(new ReadingGone());
    readings.clear();
    clips.clear();
    translations.clear();
  }

  function translationOf(text: string, language: VoiceLocale, verbatim: boolean | undefined) {
    const key = JSON.stringify([language, verbatim, text]);
    const kept = translations.get(key);
    if (kept && kept.error === undefined && !kept.isExpired) return kept;
    const source = verbatim ? text : withoutApparition(text);
    const translation = new Translation(translate!, source, language, verbatim);
    translations.set(key, translation);
    return translation;
  }

  /** Begins to listen, to a clip that is here already if it is good. */
  function begin(voice: ReadAloudVoice, spoken: string, { text, verbatim }: ReadAloudRequest) {
    const { language } = voice;
    const key = JSON.stringify([voice, language ? [text, verbatim] : spoken]);
    const kept = clips.get(key);
    if (kept && kept.error === undefined && !kept.isExpired) return kept;
    tidy();
    const translation = language && translationOf(text, language, verbatim);
    const clip = new Clip(generate, voice, spoken, translation, track);
    clips.set(key, clip);
    return clip;
  }

  function end(id: string) {
    const { clip, translation = clip?.translation } = readings.get(id) ?? {};
    // Also one that is not known yet: its first request may still be on the way.
    readings.set(id, { translation, usedAt: Date.now() });
    // Others may still listen to the same words.
    if (clip?.listeners.delete(id) && !clip.listeners.size) clip.stop(new ReadingGone());
    return translation;
  }

  /** The voice has ended, and what the app shows of the translation goes on growing. */
  async function restOf(translation: Translation, from: number) {
    const isMore = () => translation.text.length - from >= LEAST_CHARACTERS;
    await until(() => translation.isOver || isMore(), translation.changes);
    if (translation.error !== undefined) throw translation.error;
    return translation.after(from);
  }

  return {
    async read(request: ReadAloudRequest, voice: ReadAloudVoice): Promise<ReadAloudChunk> {
      const { reading: id, text, verbatim, from: place, translated, stop } = request;
      const from = place === "start" ? 0 : place;
      const spoken = readAloudText(text, { verbatim });
      // A translation is also there to be looked at, for example a table.
      const isEmpty = voice.language ? !withoutApparition(text) : !spoken.text;
      if (isEmpty) throw new NothingToRead();
      if (stop) {
        const shown = end(id);
        const translation = shown && translated ? await restOf(shown, translated) : undefined;
        const { leftOut } = spoken;
        return { audio: "", next: from, done: true, leftOut, ...(translation && { translation }) };
      }

      if (place === "start" && !readings.has(id))
        readings.set(id, { clip: begin(voice, spoken.text, request), usedAt: Date.now() });
      const reading = readings.get(id);
      if (!reading?.clip || from > reading.clip.audio.length) throw new ReadingGone();
      reading.usedAt = Date.now();
      reading.clip.listeners.add(id);
      const { audio, ...chunk } = await reading.clip.after(from, translated);
      return { ...chunk, audio: audio.toString("base64"), leftOut: spoken.leftOut };
    },
    /** Drops every reading, also those that are being made. */
    forget,
    /** Resolves once every session of the voice is closed and billed. */
    async close() {
      clearInterval(tidying);
      forget();
      await Promise.all(open);
    },
  };
}
