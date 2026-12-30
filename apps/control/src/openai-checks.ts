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
  /** Remembers over a restart why there is no voice, and what of it the owner was told. */
  database?: Database | undefined;
  /** Sends one small request through `wrap`. */
  ask: () => Promise<unknown>;
  /** Milliseconds that go on evenly, also when somebody sets the clock. */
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
  #told: VoiceTrouble | undefined;
  /** Failures with no answer of any kind between them. */
  #failing: { since: number; last: number } | undefined;
  #asking: Promise<void> | undefined;
  readonly #listeners = new Set<(trouble: VoiceTrouble | undefined) => void>();

  constructor(private readonly options: Options) {
    const { database } = options;
    // A table of its own that an older daemon does not know and leaves alone.
    database?.exec(`
      CREATE TABLE IF NOT EXISTS openai_trouble (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        trouble TEXT,
        told TEXT
      ) STRICT;
    `);
    const saved = database
      ?.query<{ trouble: string | null; told: string | null }, []>(
        "SELECT trouble, told FROM openai_trouble",
      )
      .get();
    this.#trouble = VOICE_TROUBLES.find((trouble) => trouble === saved?.trouble);
    this.#told = VOICE_TROUBLES.find((trouble) => trouble === saved?.told);
  }

  /** Why no voice can start now, as far as anybody has noticed. */
  get trouble(): VoiceTrouble | undefined {
    return this.#trouble;
  }

  /** The trouble that the owner knows of, also from an earlier run of the daemon. */
  get told(): VoiceTrouble | undefined {
    return this.#told;
  }

  set told(trouble: VoiceTrouble | undefined) {
    this.#told = trouble;
    this.#save();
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
    this.#asking ??= this.options
      .ask()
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
      if (response.status >= 500) this.failed("outage");
      else if (response.ok && !(isSession && this.#trouble === "credit")) this.recovered();
      else if (response.status === 401 && !(await isScopeMissing(response.clone())))
        this.failed("key");
      else {
        const refusal = response.status === 429 && (await liveSessionRefusal(response.clone()));
        if (refusal instanceof LiveCreditsExhausted) {
          if (this.#trouble !== "credit") this.options.log(OUT_OF_CREDITS);
          this.failed("credit");
          // A session is refused by its own reading of the response.
          if (!isSession) throw refusal;
        } else this.#answered();
      }
      return response;
    }, send);
  }

  recovered(): void {
    this.#failing = undefined;
    this.#set(undefined);
  }

  /** Whatever OpenAI says, it is there. That gives nobody credit or a key. */
  #answered() {
    this.#failing = undefined;
    if (this.#trouble === "outage") this.#set(undefined);
  }

  failed(trouble: VoiceTrouble): void {
    if (trouble !== "outage") {
      this.#failing = undefined;
      this.#set(trouble);
      return;
    }
    const now = this.options.now?.() ?? performance.now();
    if (!this.#failing || now - this.#failing.last >= FAILURES_APART_MS)
      this.#failing = { since: now, last: now };
    const failing = this.#failing;
    failing.last = now;
    // Without credit or a key, an answer that is missing says nothing new.
    if (this.#trouble || now - failing.since < OUTAGE_AFTER_MS) return;
    // Some judges wait only a second for their answer. One request with more time decides, and any
    // answer to it ends these failures.
    void this.ask().then(() => {
      if (this.#failing === failing) this.#set("outage");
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
    this.#save();
    for (const listener of this.#listeners) this.#aside(() => listener(trouble));
  }

  #save() {
    this.#aside(() =>
      this.options.database
        ?.query("INSERT OR REPLACE INTO openai_trouble (id, trouble, told) VALUES (1, ?, ?)")
        .run(this.#trouble ?? null, this.#told ?? null),
    );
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
