import { Mp3Encoder } from "@breezystack/lamejs";
import { readAloudText } from "@overseer/operator-contract/display";
import type { ReadAloudChunk, ReadAloudRequest } from "@overseer/protocol";
import { NotReadAsWritten } from "@overseer/provider-openai/read-aloud";
import { amplified } from "./voice-preview.ts";

export type GenerateReadAloud = (input: {
  voice: string;
  style: string;
  text: string;
  signal: AbortSignal;
  /** Mono PCM16LE at 24 kHz, as soon as it is spoken. */
  onAudio: (pcm: Uint8Array) => void;
  /** Settles once a session of the voice is closed and billed, which can be after the reading. */
  onOpen: (closed: Promise<void>) => void;
}) => Promise<void>;

export type ReadAloudVoice = { voice: string; style: string; outputGainDb: number };

const RATE = 24_000;
const KBPS = 96;
/** A fifth of a second. Less at a time would only mean more requests. */
const LEAST_BYTES = (KBPS * 1_000) / 8 / 5;
const MOST_BYTES = 256 * 1_024;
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

class Clip {
  audio = Buffer.alloc(0);
  done = false;
  error: unknown;
  usedAt = Date.now();
  private readonly madeAt = Date.now();
  /** The readings that hear it. */
  readonly listeners = new Set<string>();
  private readonly ended = new AbortController();
  private readonly waiting = new Set<() => void>();
  private lease: ReturnType<typeof setTimeout> | undefined;

  constructor(
    generate: GenerateReadAloud,
    { voice, style, outputGainDb }: ReadAloudVoice,
    text: string,
    onOpen: (closed: Promise<void>) => void,
  ) {
    const encoder = new Mp3Encoder(1, RATE, KBPS);
    const add = (mp3: ArrayLike<number>) => {
      this.audio = Buffer.concat([this.audio, new Uint8Array(mp3)]);
      this.wake();
    };
    const { signal } = this.ended;
    void generate({
      voice,
      style,
      text,
      signal,
      onOpen,
      onAudio: (pcm) => {
        if (!signal.aborted) add(encoder.encodeBuffer(amplified(pcm, outputGainDb)));
      },
    })
      .then(
        () => {
          add(encoder.flush());
          this.done = true;
        },
        (error: unknown) => {
          this.error = error ?? new Error("Reading aloud failed");
        },
      )
      .finally(() => {
        clearTimeout(this.lease);
        this.wake();
      });
  }

  get isOver() {
    return this.done || this.error !== undefined;
  }

  /** It holds private words, so it goes a day after it was made, however often it is played. */
  get isExpired() {
    return Date.now() - this.madeAt >= KEEP_MS;
  }

  private wake() {
    for (const look of this.waiting) look();
  }

  /** Waits for some audio after `from`, for the end, or for as long as a request may take. */
  async after(from: number) {
    this.usedAt = Date.now();
    clearTimeout(this.lease);
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => {
      if (this.isOver || this.audio.length - from >= LEAST_BYTES) resolve();
    };
    const timer = setTimeout(resolve, WAIT_MS);
    this.waiting.add(look);
    look();
    await promise;
    clearTimeout(timer);
    this.waiting.delete(look);
    if (!this.isOver && !this.waiting.size)
      this.lease = setTimeout(() => this.stop(new ReadingGone()), LEASE_MS);

    // Nobody should hear more of something else than what is written.
    if (this.error instanceof NotReadAsWritten) throw this.error;
    const audio = this.audio.subarray(from, from + MOST_BYTES);
    if (!audio.length && this.error !== undefined) throw this.error;
    const next = from + audio.length;
    return { audio, next, done: this.done && next === this.audio.length };
  }

  stop(reason: Error) {
    clearTimeout(this.lease);
    if (this.isOver) return;
    // At once, so that nobody else begins to listen to it.
    this.error = reason;
    this.ended.abort(reason);
    this.wake();
  }
}

/** One time that somebody listens to a message. It has no clip once it was stopped. */
type Reading = { clip?: Clip; usedAt: number };

/**
 * Reads messages aloud, and keeps each reading to play it again. They hold private words, so they
 * are only in memory: they go when a conversation is deleted, after a day, and with the daemon.
 */
export function createReadings(generate: GenerateReadAloud) {
  /** What can be played again, by its voice and its words. */
  const clips = new Map<string, Clip>();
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
    readings.clear();
    clips.clear();
  }

  /** Begins to listen, to a clip that is here already if it is good. */
  function begin(voice: ReadAloudVoice, text: string): Clip {
    const key = JSON.stringify([voice.voice, voice.style, voice.outputGainDb, text]);
    const kept = clips.get(key);
    if (kept && kept.error === undefined && !kept.isExpired) return kept;
    tidy();
    const clip = new Clip(generate, voice, text, track);
    clips.set(key, clip);
    return clip;
  }

  function end(id: string) {
    const clip = readings.get(id)?.clip;
    // Also one that is not known yet: its first request may still be on the way.
    readings.set(id, { usedAt: Date.now() });
    // Others may still listen to the same words.
    if (clip?.listeners.delete(id) && !clip.listeners.size) clip.stop(new ReadingGone());
  }

  return {
    async read(
      { reading: id, text, verbatim, from: place, stop }: ReadAloudRequest,
      voice: ReadAloudVoice,
    ): Promise<ReadAloudChunk> {
      const from = place === "start" ? 0 : place;
      const spoken = readAloudText(text, { verbatim });
      if (!spoken.text) throw new NothingToRead();
      if (stop) {
        end(id);
        return { audio: "", next: from, done: true, leftOut: spoken.leftOut };
      }

      if (place === "start" && !readings.has(id))
        readings.set(id, { clip: begin(voice, spoken.text), usedAt: Date.now() });
      const reading = readings.get(id);
      if (!reading?.clip || from > reading.clip.audio.length) throw new ReadingGone();
      reading.usedAt = Date.now();
      reading.clip.listeners.add(id);
      const { audio, next, done } = await reading.clip.after(from);
      return { audio: audio.toString("base64"), next, done, leftOut: spoken.leftOut };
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
