import type { ReadAloudChunk, ReadAloudRequest } from "@overseer/protocol";
import { fallSilent, isSounding, takeOver, type Sound } from "../sounding.ts";

/** Asks the daemon. A `ReadAloudProblem` is its answer, and any other error is the connection. */
export type RequestReading = (request: ReadAloudRequest) => Promise<ReadAloudChunk>;

export type Spoken = Pick<ReadAloudRequest, "sessionId" | "text" | "verbatim"> & {
  rowId: string;
  /** Files are shown with it that its text may not mention. */
  hasFiles?: boolean;
};

export type ReadingState = {
  message: Spoken;
  phase: "loading" | "playing" | "paused" | "failed";
  /** Some of the message has to be looked at. */
  leftOut: boolean;
  problem?: string;
};

/** Why a message is not read, in words for the owner. */
export class ReadAloudProblem extends Error {
  constructor(
    message: string,
    /** What came before it should not be heard to its end either. */
    readonly endsNow = false,
  ) {
    super(message);
  }
}

/** For an app that hears of the status of a refusal but not of its words. */
export function readAloudProblem(status: number): ReadAloudProblem {
  return new ReadAloudProblem(
    {
      402: "Your OpenAI account is out of credits.",
      404: "This conversation is gone, so its voice is not known.",
      409: "The voice misread this message.",
      410: "The reading was interrupted.",
      413: "This message is too long to read aloud.",
      422: "Nothing in this message can be read aloud.",
      429: "Too much is being read or said at once. Try again shortly.",
      503: "This Overseer cannot read aloud yet.",
    }[status] ?? "Could not read this message aloud.",
    status === 409,
  );
}

/** The audio comes as fast as it is spoken, so a little has to be there before it starts. */
const START_SECONDS = 0.5;
const RETRY_MS = 1_000;
const TRIES = 5;
const MIME = "audio/mpeg";

const heard = (target: EventTarget, name: string) =>
  new Promise<void>((resolve) => target.addEventListener(name, () => resolve(), { once: true }));

/** Plays MP3 from its first bytes, while the rest of it is still being made. */
class Stream {
  readonly audio = new Audio();
  private readonly source = new MediaSource();
  private readonly url = URL.createObjectURL(this.source);
  private buffer: SourceBuffer | undefined;
  private work: Promise<unknown>;
  private closed = false;

  constructor() {
    this.audio.src = this.url;
    this.work = heard(this.source, "sourceopen").then(() => {
      this.buffer = this.source.addSourceBuffer(MIME);
      this.buffer.mode = "sequence";
    });
  }

  private next<T>(step: () => T | Promise<T>): Promise<T | undefined> {
    const done = this.work.then(() => (this.closed ? undefined : step()));
    this.work = done.catch(() => {});
    return done;
  }

  append(bytes: Uint8Array<ArrayBuffer>) {
    return this.next(async () => {
      const buffer = this.buffer!;
      for (;;) {
        const updated = heard(buffer, "updateend");
        try {
          buffer.appendBuffer(bytes);
          return await updated;
        } catch (error) {
          // It is full. What was played goes once there is something to put in its place.
          if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
          await heard(this.audio, "timeupdate");
          if (this.closed) return;
        }
      }
    });
  }

  end() {
    return this.next(() => this.source.endOfStream());
  }

  get seconds() {
    const { buffered } = this.audio;
    return buffered.length ? buffered.end(buffered.length - 1) : 0;
  }

  close() {
    this.closed = true;
    this.audio.pause();
    this.audio.removeAttribute("src");
    URL.revokeObjectURL(this.url);
  }
}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** Reads one message aloud at a time, in the voice of its conversation. */
export class MessageReader {
  #state: ReadingState | undefined;
  #sound: Sound | undefined;
  #resume: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();

  constructor(
    private readonly request: RequestReading,
    private readonly wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  readonly read = () => this.#state;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #set(state: ReadingState | undefined) {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  /** Reads a message from its beginning, instead of whatever plays now. */
  start(message: Spoken) {
    const id = crypto.randomUUID();
    let from = 0;
    let isWhole = false;
    let problem: string | undefined;
    /** While it is paused nothing more is asked for, so nothing more is spoken. */
    let pause: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    const goOn = () => {
      pause?.resolve();
      pause = undefined;
    };
    const sound: Sound = {
      stop: () => {
        fallSilent(sound);
        stream.close();
        goOn();
        this.#set(undefined);
        // Nobody has to pay for what nobody hears.
        if (!isWhole) this.#ask(id, message, { from, stop: true }).catch(() => {});
      },
    };
    takeOver(sound);
    const stream = new Stream();
    const { audio } = stream;
    this.#sound = sound;

    const isCurrent = () => isSounding(sound);
    const update = (change: Partial<ReadingState>) => {
      if (isCurrent()) this.#set({ ...this.#state!, ...change });
    };
    const fail = (why: string) => {
      if (!isCurrent()) return;
      const { leftOut } = this.#state!;
      sound.stop();
      this.#set({ message, phase: "failed", leftOut, problem: why });
    };
    const cannotPlay = () => fail("This device could not play the voice.");
    const startAudio = () =>
      void audio.play().catch((error: unknown) => {
        // Paused meanwhile, which the state says already.
        if (!(error instanceof DOMException && error.name === "AbortError")) cannotPlay();
      });
    this.#resume = startAudio;
    const hasFiles = Boolean(message.hasFiles);
    this.#set({ message, phase: "loading", leftOut: hasFiles });

    // It is to go on, which can need more audio first.
    audio.addEventListener("play", () => {
      goOn();
      if (isCurrent() && this.#state!.phase === "paused") update({ phase: "loading" });
    });
    audio.addEventListener("playing", () => update({ phase: "playing" }));
    // By the system, for example when another app plays something.
    audio.addEventListener("pause", () => {
      if (audio.ended || !isCurrent()) return;
      pause ??= Promise.withResolvers();
      update({ phase: "paused" });
      // Nobody would get to the end, where it is told otherwise.
      if (problem) fail(problem);
    });
    audio.addEventListener("error", cannotPlay);
    audio.addEventListener("ended", () => {
      if (problem) fail(problem);
      else if (isCurrent()) sound.stop();
    });

    let hasBegun = false;
    let started = false;
    const play = () => {
      if (started || !isCurrent()) return;
      started = true;
      startAudio();
    };
    void (async () => {
      let tries = 0;
      while (!isWhole && isCurrent()) {
        if (pause) {
          await pause.promise;
          continue;
        }
        const chunk = await this.#ask(id, message, { from: hasBegun ? from : "start" }).catch(
          async (error: unknown) => {
            // Once it speaks, a phone that changes its network does not end it.
            tries += 1;
            if (error instanceof ReadAloudProblem || !hasBegun || tries === TRIES) throw error;
            await this.wait(RETRY_MS);
          },
        );
        if (!isCurrent()) return;
        if (!chunk) continue;
        tries = 0;
        hasBegun = true;
        from = chunk.next;
        isWhole = chunk.done;
        const leftOut = chunk.leftOut || hasFiles;
        if (leftOut !== this.#state!.leftOut) update({ leftOut });
        if (!chunk.audio) continue;
        stream
          .append(bytesOf(chunk.audio))
          .then(() => stream.seconds >= START_SECONDS && play())
          .catch(cannotPlay);
      }
    })()
      .catch((error: unknown) => {
        problem =
          error instanceof ReadAloudProblem ? error.message : "Could not reach your computer.";
        // What is here already is still played to its end.
        const isHeard = from > 0 && !pause;
        if (!isHeard || (error instanceof ReadAloudProblem && error.endsNow)) fail(problem);
      })
      .then(() => stream.end())
      .then(play)
      .catch(cannotPlay);
  }

  #ask(
    reading: string,
    { sessionId, text, verbatim }: Spoken,
    part: Pick<ReadAloudRequest, "from" | "stop">,
  ) {
    return this.request({ reading, sessionId, text, ...(verbatim && { verbatim }), ...part });
  }

  /** Goes on after the system has paused it. */
  resume() {
    this.#resume?.();
  }

  /** Ends a reading, or puts away why it failed. */
  stop() {
    if (this.#sound && isSounding(this.#sound)) this.#sound.stop();
    else if (this.#state) this.#set(undefined);
  }
}
