import { cardTexts } from "../card-texts.ts";
import {
  personaSummaryLanguage,
  resolveVoiceLocale,
  type ReadAloudChunk,
  type ReadAloudRequest,
  type SettingsCapabilities,
  type VoiceLocale,
} from "@overseer/protocol";
import { fallSilent, isSounding, takeOver, type Sound } from "../sounding.ts";

/** Asks the daemon. A `ReadAloudProblem` is its answer, and any other error is the connection. */
export type RequestReading = (request: ReadAloudRequest) => Promise<ReadAloudChunk>;

/** A persona that reads a message in its own language. */
export type Translator = { id: string; name: string; language: VoiceLocale };

/** Who can read a message in another language: the owner's personas except the one it is from. */
export const translatorsFor = (
  capabilities: SettingsCapabilities | undefined,
  personaId: string | undefined,
): Translator[] =>
  capabilities?.translated_reading
    ? capabilities.personas
        .filter(({ id, audience }) => audience !== "public" && id !== personaId)
        .map((persona) => ({
          id: persona.id,
          name: persona.displayName,
          language: resolveVoiceLocale(personaSummaryLanguage(persona)),
        }))
    : [];

export type Spoken = Pick<ReadAloudRequest, "sessionId" | "text" | "verbatim"> & {
  rowId: string;
  /** Files are shown with it that its text may not mention. */
  hasFiles?: boolean;
  /** Who reads a translation of it, instead of the persona of its conversation. */
  translator?: Translator | undefined;
};

export type ReadingState = {
  message: Spoken;
  phase: "loading" | "playing" | "paused" | "failed";
  /** Some of the message has to be looked at. */
  leftOut: boolean;
  problem?: string;
};

/** A message in another language, under the original. It is only here, and not in the conversation. */
export type Translation = {
  /** Stays the same while it grows, and when its voice is tried again. */
  id: string;
  rowId: string;
  translator: Translator;
  /** Markdown, if the message is. */
  text: string;
  /** More of it is still to come. */
  isWhole: boolean;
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
export function readAloudProblem(status: number, language?: VoiceLocale): ReadAloudProblem {
  const messages = cardTexts(language).reading;
  const problems: Partial<Record<number, string>> = messages;
  return new ReadAloudProblem(problems[status] ?? messages.fallback, status === 409);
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

/** Reads one message aloud at a time, in the voice of its conversation or of a translator. */
export class MessageReader {
  #state: ReadingState | undefined;
  #translation: Translation | undefined;
  /** How often a translation was put away. One that is still on its way then is not shown either. */
  #hidden = 0;
  #sound: Sound | undefined;
  #resume: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();

  constructor(
    private readonly request: RequestReading,
    private readonly wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    readonly language?: () => VoiceLocale | undefined,
  ) {}

  readonly read = () => this.#state;
  readonly translation = () => this.#translation;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  #set(state: ReadingState | undefined) {
    this.#state = state;
    this.#changed();
  }

  #show(translation: Translation | undefined) {
    this.#translation = translation;
    this.#changed();
  }

  /** It stays after the reading, until the owner puts it away. */
  hideTranslation() {
    this.#hidden += 1;
    if (this.#translation) this.#show(undefined);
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
    let translated = "";
    let isTranslated = !message.translator;
    if (message.translator) {
      const { rowId, translator, isWhole: isKept } = this.#translation ?? {};
      // The same one again only brings its voice.
      if (!isKept || rowId !== message.rowId || translator?.id !== message.translator.id)
        this.hideTranslation();
    }
    const hidden = this.#hidden;
    const show = ({ translation }: ReadAloudChunk) => {
      const { translator, rowId } = message;
      if (!translation || !translator || isTranslated) return;
      translated += translation.text;
      isTranslated = translation.done;
      if (!translated || this.#hidden !== hidden) return;
      const key = this.#translation?.id ?? crypto.randomUUID();
      this.#show({ id: key, rowId, translator, text: translated, isWhole: isTranslated });
    };
    /** Ends the voice, so that nobody pays for what nobody hears. What is shown still gets its end. */
    const end = async (): Promise<void> => {
      const isCut = Boolean(translated) && !isTranslated;
      const place = { from, translated: translated.length, stop: true };
      const rest = await this.#ask(id, message, place);
      if (!isCut) return;
      if (!rest.translation) throw new Error("The rest of the translation is gone");
      show(rest);
      if (!isTranslated && this.#hidden === hidden) return end();
    };
    const sound: Sound = {
      stop: () => {
        fallSilent(sound);
        stream.close();
        goOn();
        this.#set(undefined);
        if (isWhole) return;
        end().catch(() => {
          if (translated && !isTranslated && this.#hidden === hidden) this.hideTranslation();
        });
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
    const cannotPlay = () => fail(cardTexts(this.language?.()).chat.noAudio);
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
        // What is read along goes on.
        if (pause && isTranslated) {
          await pause.promise;
          continue;
        }
        const place = { from: hasBegun ? from : ("start" as const), translated: translated.length };
        const chunk = await this.#ask(id, message, place).catch(async (error: unknown) => {
          // Once it speaks, a phone that changes its network does not end it.
          tries += 1;
          if (error instanceof ReadAloudProblem || !hasBegun || tries === TRIES) throw error;
          await this.wait(RETRY_MS);
        });
        if (!isCurrent()) return;
        if (!chunk) continue;
        tries = 0;
        hasBegun = true;
        from = chunk.next;
        isWhole = chunk.done;
        show(chunk);
        const leftOut = chunk.leftOut || hasFiles;
        if (leftOut !== this.#state!.leftOut) update({ leftOut });
        if (!chunk.audio) continue;
        stream
          .append(bytesOf(chunk.audio))
          .then(() => stream.seconds >= START_SECONDS && play())
          .catch(cannotPlay);
      }
      // All of a translation can be there to look at, like a table.
      if (isWhole && !from && isCurrent()) sound.stop();
    })()
      .catch((error: unknown) => {
        problem =
          error instanceof ReadAloudProblem
            ? error.message
            : cardTexts(this.language?.()).chat.unreachable;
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
    { sessionId, text, verbatim, translator }: Spoken,
    { translated, ...part }: Pick<ReadAloudRequest, "from" | "translated" | "stop">,
  ) {
    return this.request({
      reading,
      sessionId,
      text,
      ...(verbatim && { verbatim }),
      ...(translator && { personaId: translator.id, translated }),
      ...part,
    });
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
