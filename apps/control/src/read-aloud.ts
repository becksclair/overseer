import { Mp3Encoder } from "@breezystack/lamejs";
import { readAloudText } from "@overseer/operator-contract/display";
import type { ReadAloudChunk, ReadAloudRequest } from "@overseer/protocol";
import { amplified } from "./voice-preview.ts";

export type GenerateReadAloud = (input: {
  voice: string;
  text: string;
  signal: AbortSignal;
  /** Mono PCM16LE at 24 kHz, as soon as it is spoken. */
  onAudio: (pcm: Uint8Array) => void;
}) => Promise<void>;

export type ReadAloudVoice = { voice: string; outputGainDb: number };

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
  private readonly ended = new AbortController();
  private readonly waiting = new Set<() => void>();
  private lease: ReturnType<typeof setTimeout> | undefined;

  constructor(generate: GenerateReadAloud, { voice, outputGainDb }: ReadAloudVoice, text: string) {
    const encoder = new Mp3Encoder(1, RATE, KBPS);
    const add = (mp3: ArrayLike<number>) => {
      this.audio = Buffer.concat([this.audio, new Uint8Array(mp3)]);
      this.wake();
    };
    const { signal } = this.ended;
    void generate({
      voice,
      text,
      signal,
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

    const audio = this.audio.subarray(from, from + MOST_BYTES);
    if (!audio.length && this.error !== undefined) throw this.error;
    const next = from + audio.length;
    return { audio, next, done: this.done && next === this.audio.length };
  }

  stop(reason: Error) {
    clearTimeout(this.lease);
    if (!this.isOver) this.ended.abort(reason);
  }
}

/**
 * Reads messages aloud, and keeps each reading to play it again. They hold private words, so they
 * are only in memory: they go when a conversation is deleted, after a day, and with the daemon.
 */
export function createReadings(generate: GenerateReadAloud) {
  const clips = new Map<string, Clip>();

  function tidy() {
    let bytes = 0;
    const latestFirst = Array.from(clips).toSorted(([, a], [, b]) => b.usedAt - a.usedAt);
    for (const [key, clip] of latestFirst) {
      bytes += clip.audio.length;
      const isOld = Date.now() - clip.usedAt > KEEP_MS || bytes > KEEP_BYTES;
      if (clip.error !== undefined || (clip.done && isOld)) clips.delete(key);
    }
  }
  const tidying = setInterval(tidy, 60 * 60 * 1_000);
  tidying.unref?.();

  function forget() {
    for (const clip of clips.values()) clip.stop(new ReadingGone());
    clips.clear();
  }

  return {
    async read(
      { text, verbatim, from, stop }: ReadAloudRequest,
      voice: ReadAloudVoice,
    ): Promise<ReadAloudChunk> {
      const spoken = readAloudText(text, { verbatim });
      if (!spoken.text) throw new NothingToRead();
      const key = JSON.stringify([voice.voice, voice.outputGainDb, spoken.text]);
      let clip = clips.get(key);
      if (stop) {
        if (clip && !clip.done) {
          clips.delete(key);
          clip.stop(new ReadingGone());
        }
        return { audio: "", next: from, done: true, leftOut: spoken.leftOut };
      }

      if (from === 0 && (!clip || clip.error !== undefined)) {
        tidy();
        clip = new Clip(generate, voice, spoken.text);
        clips.set(key, clip);
      }
      if (!clip || from > clip.audio.length) throw new ReadingGone();
      const { audio, next, done } = await clip.after(from);
      return { audio: audio.toString("base64"), next, done, leftOut: spoken.leftOut };
    },
    /** Drops every reading, also those that are being made. */
    forget,
    close() {
      clearInterval(tidying);
      forget();
    },
  };
}
