import { OPENAI_OUT_OF_CREDITS } from "@overseer/protocol";
import { VoiceStartupFence } from "./control.ts";

/** Why OpenAI refused a call for now, from the only thing the native bridge passes on. */
export function voiceRefusal(error: unknown): Error | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "HTTP_402") return new Error(OPENAI_OUT_OF_CREDITS);
  if (code === "HTTP_429") return new Error("Voice rate limit reached. Try again later.");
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
  ): Promise<T> {
    if (!isCurrent()) throw new Error("Voice replacement was cancelled");
    try {
      return await post();
    } catch (error) {
      const reason = voiceRefusal(error);
      if (!reason) throw error;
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
