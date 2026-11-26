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
 * An event that puts text into the call from the client side: `commentary` is spoken in the
 * assistant's own words, `instructions` steers what it does next (and can cut speech short).
 */
export function liveAppendEvent(kind: "commentary" | "instructions", content: string) {
  const text = content.trim();
  if (!text) throw new Error("Live append is empty");
  return { type: `session.${kind}.append`, delegation_id: null, content: text.slice(0, 1_600) };
}
