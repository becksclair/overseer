import { createBoundedLatestPublisher } from "./bounded-latest-publisher.ts";
import { apparitionFallback, withoutApparition } from "@overseer/protocol";
import type { ChatTimelineRow } from "@overseer/ui/chat";
import type { VoiceOrbActivity, VoiceOrbAudioBands } from "@overseer/ui";

/** What the bubble says for this row: only what the owner, the assistant or an error said. */
export function bubbleCaption({ role, text, verbatim }: ChatTimelineRow): string | undefined {
  if (!text || role === "activity" || verbatim) return undefined;
  return role === "assistant" ? withoutApparition(text) || apparitionFallback : text;
}

interface BubbleApi {
  enter(epoch: number): Promise<{ available: boolean; reason?: string }>;
  exit(): Promise<{ available: boolean; reason?: string }>;
  present(presentation: {
    epoch: number;
    activity: VoiceOrbActivity;
    text: string;
    working?: boolean;
    audio: VoiceOrbAudioBands;
    analysisMode?: boolean;
  }): Promise<{ available: boolean; reason?: string }>;
}

interface BubblePresentation {
  activity: VoiceOrbActivity;
  text: string;
  working?: boolean;
  audio: VoiceOrbAudioBands;
  analysisMode: boolean;
}

export function createVoiceBubbleClient(options: {
  api: BubbleApi;
  now(): number;
  setTimer(callback: () => void, delay: number): number;
  clearTimer(timer: number): void;
  onError(error: unknown): void;
}) {
  let active = false;
  let activity: VoiceOrbActivity = "idle";
  let text = "";
  let work: { text: string; busy: boolean } | undefined;
  let audio: VoiceOrbAudioBands = { low: 0, mid: 0, high: 0, overall: 0 };
  let analysisMode = false;
  const publisher = createBoundedLatestPublisher<BubblePresentation>({
    intervalMs: 66,
    now: options.now,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
    deliver: async (presentation, epoch) => {
      const result = await options.api.present({ ...presentation, epoch });
      if (!result.available) throw new Error(result.reason ?? "Voice bubble presentation failed");
    },
    onScheduledError: options.onError,
  });

  const publish = () =>
    active
      ? publisher.request({
          activity,
          text: work?.text ?? text,
          working: !!work?.busy,
          audio,
          analysisMode,
        })
      : Promise.resolve();

  return {
    async enter() {
      const epoch = publisher.reset();
      const entered = await options.api.enter(epoch);
      if (!entered.available) throw new Error(entered.reason ?? "Voice bubble is unavailable");
      active = true;
      await publish();
    },
    async enterOrDegrade() {
      try {
        await this.enter();
        return { entered: true as const };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Voice bubble is unavailable";
        let restoreError: Error | undefined;
        if (active) {
          try {
            await this.exit();
          } catch (cleanupError) {
            restoreError =
              cleanupError instanceof Error
                ? cleanupError
                : new Error("Voice bubble restore failed");
          }
        }
        return {
          entered: false as const,
          reason,
          ...(restoreError ? { restoreError } : {}),
        };
      }
    },
    async exit() {
      if (!active) return;
      active = false;
      publisher.reset();
      const exited = await options.api.exit();
      if (!exited.available) throw new Error(exited.reason ?? "Voice bubble restore failed");
    },
    setActivity(next: VoiceOrbActivity) {
      activity = next;
      return publish();
    },
    setWork(next: string, busy: boolean) {
      work = next ? { text: next, busy } : undefined;
      return publish();
    },
    setText(next: string) {
      text = next;
      if (!work?.busy) work = undefined;
      return publish();
    },
    setAudio(next: VoiceOrbAudioBands) {
      audio = next;
      return publish();
    },
    resetText(next = "") {
      work = undefined;
      text = next;
      return publish();
    },
    setAnalysisMode(next: boolean) {
      analysisMode = next;
      return publish();
    },
    active: () => active,
  };
}
