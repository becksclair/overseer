import { type VoiceLocale, voiceTroubleOfStatus, voiceTroubleText } from "@overseer/protocol";
import { VoiceStartupFence } from "./control.ts";

/** The only thing the native bridge passes on. */
const statusOf = (error: unknown) =>
  Number(/^HTTP_(\d{3})$/.exec(String((error as { code?: unknown } | null)?.code))?.[1]);

/** Why OpenAI refused a call for now, in the owner's language. */
export function voiceRefusal(error: unknown, language?: VoiceLocale | null): Error | undefined {
  const status = statusOf(error);
  const trouble = voiceTroubleOfStatus(status);
  if (trouble) return new Error(voiceTroubleText(trouble, language));
  if (status === 429) return new Error("Voice rate limit reached. Try again later.");
}

/** A user-started call can end independently while its thread remains open. */
export class AndroidVoiceLifecycle extends VoiceStartupFence {
  phase: "idle" | "permission" | "connecting" | "active" | "ending" = "idle";
  ending?: Promise<void>;

  constructor(private readonly changed: () => void) {
    super();
  }

  async start(
    requestPermission: () => Promise<void>,
    connectMedia: (generation: number) => Promise<void>,
    releaseMedia: () => Promise<void>,
  ) {
    if (this.phase !== "idle") return;
    const generation = this.begin();
    this.phase = "permission";
    this.changed();
    try {
      await requestPermission();
      this.assertCurrent(generation);
      this.phase = "connecting";
      this.changed();
      await connectMedia(generation);
      this.assertCurrent(generation);
      this.phase = "active";
      this.changed();
    } catch (error) {
      if (this.isCurrent(generation)) {
        if (this.phase === "connecting") await this.end(releaseMedia).catch(() => undefined);
        else {
          this.phase = "idle";
          this.changed();
        }
      }
      throw error;
    }
  }

  async signalReplacement<T>(
    generation: number,
    post: () => Promise<T>,
    stop: (reason: Error) => void,
    isCurrent: () => boolean = () => this.isCurrent(generation),
    language?: VoiceLocale | null,
  ): Promise<T> {
    if (!isCurrent()) throw new Error("Voice replacement was cancelled");
    try {
      return await post();
    } catch (error) {
      const reason = voiceRefusal(error, language);
      // OpenAI can answer again on the next try.
      if (!reason || voiceTroubleOfStatus(statusOf(error)) === "outage") throw error;
      if (isCurrent()) stop(reason);
      throw reason;
    }
  }

  end(releaseMedia: () => Promise<void>): Promise<void> {
    if (this.ending) return this.ending;
    this.invalidate();
    this.phase = "ending";
    this.ending = Promise.resolve()
      .then(releaseMedia)
      .finally(() => {
        this.ending = undefined;
        this.phase = "idle";
        this.changed();
      });
    this.changed();
    return this.ending;
  }
}
