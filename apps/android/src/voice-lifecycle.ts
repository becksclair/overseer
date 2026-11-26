import { VoiceStartupFence } from "./control.ts";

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
