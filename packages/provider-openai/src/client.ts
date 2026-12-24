/**
 * What a client of a GPT-Live call needs from its data channel. The call's turn logic and its
 * transcript live in the control daemon; a client shows the assistant's activity
 * and may put a few things into the call. Browser-safe.
 */

import type { VoiceLocale } from "@overseer/protocol";
import { openAiPrompts } from "./prompts/index.ts";

type LiveActivity = "listening" | "speaking" | "standby";

/** Live reports standby explicitly. Infer speaking from the assistant's transcript. */
export class LiveSpeakingState {
  readonly #onChange: (activity: LiveActivity) => void;
  readonly #holdMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #activity: LiveActivity = "listening";

  /** `holdMs` is the quiet after the last word before the assistant counts as listening again. */
  constructor(onChange: (activity: LiveActivity) => void, holdMs = 1_200) {
    this.#onChange = onChange;
    this.#holdMs = holdMs;
  }

  get activity(): LiveActivity {
    return this.#activity;
  }

  #set(next: LiveActivity): void {
    if (this.#activity === next) return;
    this.#activity = next;
    this.#onChange(next);
  }

  handle(event: Record<string, unknown>): void {
    if (event.type === "session.paused") {
      clearTimeout(this.#timer);
      this.#set("standby");
    } else if (this.#activity === "standby") {
      if (event.type === "session.resumed") this.#set("listening");
    } else if (event.type === "session.output_transcript.delta") {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#set("listening"), this.#holdMs);
      this.#set("speaking");
    }
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#activity = "listening";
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
export function liveInterruptInstruction(locale?: VoiceLocale | null): string {
  return openAiPrompts(locale).liveInterruptInstruction;
}

export const LIVE_INTERRUPT_INSTRUCTION = liveInterruptInstruction("en");

/**
 * What to show for a call error, or nothing if it answers something the daemon sent. The provider
 * reports those to every connection, and the daemon records them.
 */
export function liveErrorText(event: Record<string, unknown>): string | undefined {
  const error = event.error as { message?: unknown; client_event_id?: unknown } | undefined;
  if (String(error?.client_event_id ?? "").startsWith("overseer_")) return undefined;
  return typeof error?.message === "string" ? error.message : "The voice call reported an error";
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
