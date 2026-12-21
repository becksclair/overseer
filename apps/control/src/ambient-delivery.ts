/** Only ordinals, timings and source names. Never retain prompts, IDs or note/event text here. */
export type AmbientSource =
  | "card"
  | "reference"
  | "now"
  | "errands"
  | "recall"
  | "calendar"
  | "deviceCalendar"
  | "threads"
  | "whatsapp";
type Delivery = {
  readyMs?: number;
  sentMs?: number;
  path?: "startup" | "late";
  outcome?:
    | "fresh"
    | "unchanged"
    | "offline"
    | "unavailable"
    | "cleared"
    | "overflow"
    | "empty"
    | "ready";
};
export class AmbientDelivery {
  constructor(private readonly totals?: { spokenCalls: number; cardBeforeFirstSpeech: number }) {}
  readonly #started = performance.now();
  readonly #sources: Partial<Record<AmbientSource, Delivery>> = {};
  #firstSpeechMs?: number;
  #cardBeforeSpeech?: boolean;
  #elapsed() {
    return Math.round(performance.now() - this.#started);
  }
  ready(source: AmbientSource, outcome?: Delivery["outcome"]) {
    this.#sources[source] ??= { readyMs: this.#elapsed(), outcome };
  }
  sent(source: AmbientSource, path: Delivery["path"]) {
    const item = (this.#sources[source] ??= {});
    if (item.sentMs !== undefined) return;
    item.sentMs = this.#elapsed();
    item.path = path;
  }
  firstSpeech() {
    if (this.#firstSpeechMs !== undefined) return;
    this.#firstSpeechMs = this.#elapsed();
    this.#cardBeforeSpeech = this.#sources.card?.sentMs !== undefined;
    if (this.totals) {
      this.totals.spokenCalls++;
      if (this.#cardBeforeSpeech) this.totals.cardBeforeFirstSpeech++;
    }
  }
  snapshot() {
    return {
      sinceDaemonStart: this.totals && { ...this.totals },
      firstSpeechMs: this.#firstSpeechMs,
      cardBeforeFirstSpeech: this.#cardBeforeSpeech,
      sources: structuredClone(this.#sources),
    };
  }
}
