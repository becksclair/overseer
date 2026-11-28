/**
 * What a client of a GPT-Live call needs from its data channel. The call's turn logic and its
 * transcript live in the control daemon; a client only shows whether the assistant is speaking
 * and may put a few things into the call. Browser-safe.
 */

/**
 * Tracks whether the assistant is speaking. A Live session has no speech start or stop events,
 * so speaking is inferred from the assistant's transcript arriving. Feed it every parsed event.
 */
export class LiveSpeakingState {
  readonly #onChange: (speaking: boolean) => void;
  readonly #holdMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #speaking = false;

  /** `holdMs` is the quiet after the last word before the assistant counts as listening again. */
  constructor(onChange: (speaking: boolean) => void, holdMs = 1_200) {
    this.#onChange = onChange;
    this.#holdMs = holdMs;
  }

  handle(event: Record<string, unknown>): void {
    if (event.type !== "session.output_transcript.delta") return;
    if (!this.#speaking) {
      this.#speaking = true;
      this.#onChange(true);
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#speaking = false;
      this.#onChange(false);
    }, this.#holdMs);
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#speaking = false;
  }
}

/**
 * Watches `session.usage.updated` for a context compaction. Live starts a replacement voice
 * engine once usage passes 90%; no event announces it, and the usage ratio "can decrease after
 * compaction and may lag", so a compaction is a large drop from a peak near that limit.
 */
export class LiveContextMeter {
  static readonly PEAK = 0.85;
  static readonly DROP = 0.25;
  #peak = 0;
  #ratio: number | undefined;

  /** The latest usage ratio, when Live has reported one. */
  get ratio(): number | undefined {
    return this.#ratio;
  }

  /** Feed it every parsed event; returns the ratios around a compaction when one just happened. */
  observe(event: Record<string, unknown>): { before: number; after: number } | undefined {
    if (event.type !== "session.usage.updated") return;
    const ratio = (event.context_window as { usage_ratio?: unknown } | undefined)?.usage_ratio;
    if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0) return;
    this.#ratio = ratio;
    if (this.#peak >= LiveContextMeter.PEAK && ratio <= this.#peak - LiveContextMeter.DROP) {
      const before = this.#peak;
      this.#peak = ratio;
      return { before, after: ratio };
    }
    this.#peak = Math.max(this.#peak, ratio);
  }
}

/**
 * Sent as an instruction when she presses Interrupt: a Live call has no stop command, and an
 * appended instruction cuts the speech short. Instructions stay in the session for good, so it
 * says it applies only to that moment.
 */
export const LIVE_INTERRUPT_INSTRUCTION =
  "She just pressed interrupt. Stop the reply you are giving now and listen. This applies only to that reply, not to anything you say later.";

/**
 * An event that puts text into the call from the client side: `commentary` is spoken in the
 * assistant's own words, `instructions` steers what it does next (and can cut speech short).
 */
export function liveAppendEvent(kind: "commentary" | "instructions", content: string) {
  const text = content.trim();
  if (!text) throw new Error("Live append is empty");
  return { type: `session.${kind}.append`, delegation_id: null, content: text.slice(0, 1_600) };
}
