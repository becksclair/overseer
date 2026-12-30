import type { Database } from "bun:sqlite";
import { VOICE_TROUBLES, type VoiceTrouble } from "@overseer/protocol";
import {
  LiveCreditsExhausted,
  LiveVoiceUnavailable,
  liveSessionRefusal,
} from "@overseer/provider-openai";

/** For how long nothing may have worked before it is more than a hiccup. */
export const OUTAGE_AFTER_MS = 5 * 60_000;
/** Failures further apart than this say nothing of the time between them. */
const FAILURES_APART_MS = 60 * 60_000;

const OUT_OF_CREDITS = "OpenAI background checks unavailable: the account is out of credits.";

type Options = {
  log: (message: string) => void;
  /** Remembers over a restart why there is no voice. */
  database?: Database | undefined;
  /** Sends one small request through `wrap`. */
  ask?: (() => Promise<unknown>) | undefined;
  now?: () => number;
};

/**
 * Whether OpenAI takes requests, going by those that are made anyway. Live sessions and background
 * checks share one account, so whatever stops one of them also stops the voice, and the next success
 * of any ends it. Without credit or with a refused key that is certain at once. Everything else can
 * pass within seconds, so it counts only once nothing at all has worked for a while.
 */
export class OpenAiChecks {
  #trouble: VoiceTrouble | undefined;
  #failing: { since: number; last: number } | undefined;
  #asking: Promise<void> | undefined;
  /** What an earlier run of the daemon knew, and has told the owner. */
  readonly before: VoiceTrouble | undefined;
  readonly #listeners = new Set<(trouble: VoiceTrouble | undefined) => void>();

  constructor(private readonly options: Options) {
    const { database } = options;
    // A table of its own that an older daemon does not know and leaves alone.
    database?.exec(`
      CREATE TABLE IF NOT EXISTS openai_trouble (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        trouble TEXT NOT NULL
      ) STRICT;
    `);
    const saved = database
      ?.query<{ trouble: string }, []>("SELECT trouble FROM openai_trouble")
      .get()?.trouble;
    this.before = VOICE_TROUBLES.find((trouble) => trouble === saved);
    this.#trouble = this.before;
  }

  /** Why no voice can start now, as far as anybody has noticed. */
  get trouble(): VoiceTrouble | undefined {
    return this.#trouble;
  }

  onChange(listener: (trouble: VoiceTrouble | undefined) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Asks once whether a trouble that is known still holds. Whoever asks meanwhile shares the answer. */
  async recheck(): Promise<VoiceTrouble | undefined> {
    if (this.#trouble) await this.ask();
    return this.#trouble;
  }

  /** Sends one small request, which counts like any other. */
  async ask(): Promise<void> {
    this.#asking ??= Promise.resolve(this.options.ask?.())
      // The request has told what became of it.
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => (this.#asking = undefined));
    await this.#asking;
  }

  /** `isSession`: OpenAI can open a session and close it at once because there is no credit. */
  wrap(send: typeof fetch = fetch, { isSession = false } = {}): typeof fetch {
    return Object.assign(async (...request: Parameters<typeof fetch>) => {
      let response: Response;
      try {
        response = await send(...request);
      } catch (error) {
        if (!isCalledOff(request[1]?.signal)) this.failed("outage");
        throw error;
      }
      if (response.ok) {
        if (!isSession || this.#trouble !== "credit") this.recovered();
      } else if (response.status === 429) {
        const refusal = await liveSessionRefusal(response.clone());
        if (refusal instanceof LiveCreditsExhausted) {
          if (this.#trouble !== "credit") this.options.log(OUT_OF_CREDITS);
          this.failed("credit");
          // A session is refused by its own reading of the response.
          if (!isSession) throw refusal;
        }
      } else if (response.status === 401) {
        if (!(await isScopeMissing(response.clone()))) this.failed("key");
      } else if (response.status >= 500) this.failed("outage");
      return response;
    }, send);
  }

  recovered(): void {
    this.#failing = undefined;
    this.#set(undefined);
  }

  failed(trouble: VoiceTrouble): void {
    if (trouble !== "outage") {
      this.#failing = undefined;
      this.#set(trouble);
      return;
    }
    const now = (this.options.now ?? Date.now)();
    const isGoingOn = this.#failing && now - this.#failing.last < FAILURES_APART_MS;
    const since = isGoingOn ? this.#failing!.since : now;
    this.#failing = { since, last: now };
    // Without credit or a key, an answer that is missing says nothing new.
    if (this.#trouble || now - since < OUTAGE_AFTER_MS) return;
    // Some judges wait only a second for their answer. One request with more time decides.
    void this.ask().then(() => {
      if (this.#failing?.since === since) this.#set("outage");
    });
  }

  /** Records an error, but that the credit has run out only once until it is back. */
  report(record: (error: unknown) => void) {
    return (error: unknown) => {
      if (error instanceof LiveCreditsExhausted) {
        if (this.#trouble === "credit") return;
        this.failed("credit");
      }
      record(error);
    };
  }

  #set(trouble: VoiceTrouble | undefined) {
    if (trouble === this.#trouble) return;
    this.#trouble = trouble;
    const { database } = this.options;
    this.#aside(() => {
      if (trouble)
        database
          ?.query("INSERT OR REPLACE INTO openai_trouble (id, trouble) VALUES (1, ?)")
          .run(trouble);
      else database?.run("DELETE FROM openai_trouble");
    });
    for (const listener of this.#listeners) this.#aside(() => listener(trouble));
  }

  /** The request that brought the news goes on whatever comes of telling it. */
  #aside(work: () => void) {
    try {
      work();
    } catch (error) {
      this.options.log(`OpenAI trouble: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** A request that was given up for reasons of its own. One that took too long was not. */
const isCalledOff = (signal: AbortSignal | null | undefined) =>
  !!signal?.aborted &&
  !(signal.reason instanceof LiveVoiceUnavailable) &&
  (signal.reason as Error | undefined)?.name !== "TimeoutError";

/** A key can be good for a voice and still not be allowed another kind of request. */
async function isScopeMissing(response: Response): Promise<boolean> {
  const body = (await response.json().catch(() => undefined)) as
    | { error?: { code?: unknown } }
    | undefined;
  return body?.error?.code === "missing_scope";
}
