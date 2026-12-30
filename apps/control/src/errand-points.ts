import type { PhonePointsReader } from "@overseer/provider-openai";

type Read = { brief: string; points?: readonly string[] };

/**
 * What each call that goes out has to learn or settle, as single points. A phone menu can talk from
 * the first second, so they are read when the call is dialed. Nobody waits for them. Until they are
 * there, or if they cannot be read, the keys of a menu are chosen by the errand as a whole.
 */
export class ErrandPoints {
  private readonly reads = new Map<string, Read>();

  constructor(
    private readonly reader: PhonePointsReader | undefined,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Has them read the first time, and again once the owner has changed what the call is for. */
  of(call: string, brief: string | undefined): readonly string[] | undefined {
    if (!this.reader || !brief) return;
    const known = this.reads.get(call);
    if (known?.brief === brief) return known.points;

    const read: Read = { brief };
    this.reads.set(call, read);
    void this.reader(brief).then((points) => {
      read.points = points;
    }, this.onError);
  }

  /** The call is over, or was never answered. */
  forget(call: string): void {
    this.reads.delete(call);
  }
}
