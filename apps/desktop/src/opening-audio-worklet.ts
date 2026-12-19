declare const sampleRate: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

/** Tap-scoped mono capture. PCM stays on the audio thread, never in IPC or the renderer. */
class OpeningAudio extends AudioWorkletProcessor {
  #open = false;
  #closed = false;
  #live = false;
  #frames: (Float32Array | undefined)[] = [];
  #read = 0;
  #firstSignal = -1;
  #lastSignal = -1;

  constructor() {
    super();
    this.port.addEventListener("message", ({ data }) => {
      if (data === "open") this.#open = true;
      if (data === "close") {
        this.#closed = true;
        this.#frames = [];
      }
    });
    this.port.start();
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.#closed) return false;
    const output = outputs[0]![0]!;
    const input = inputs[0]?.[0];
    if (this.#live) {
      if (input) output.set(input);
      return true;
    }

    // A stuck transport must fail visibly rather than overwrite the opening words or retain
    // an unbounded recording. Warm negotiation and activation time out at 10 + 15 s.
    if (!this.#open && this.#frames.length * output.length >= 60 * sampleRate) {
      this.#frames = [];
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- MessagePort
      this.port.postMessage("overflow");
      return false;
    }
    const frame = input?.slice() ?? new Float32Array(output.length);
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    if (energy >= frame.length * 0.002 ** 2) {
      this.#lastSignal = this.#frames.length;
      if (this.#firstSignal < 0) this.#firstSignal = this.#lastSignal;
    }
    this.#frames.push(frame);
    if (!this.#open) return true;

    // Keep a lead-in for soft consonants. Play at original speed until the first quiet
    // gap long enough to catch up without cutting across another word.
    const margin = Math.ceil((0.12 * sampleRate) / output.length);
    if (this.#read === 0) this.#read = Math.max(0, this.#firstSignal - margin);
    if (
      this.#firstSignal < 0 ||
      this.#read > this.#lastSignal + margin ||
      this.#read === this.#frames.length - 1
    ) {
      this.#live = true;
      this.#frames = [];
      output.set(frame);
      return true;
    }
    output.set(this.#frames[this.#read]!);
    this.#frames[this.#read++] = undefined;
    if (this.#read >= 1024) {
      this.#frames = this.#frames.slice(this.#read);
      this.#lastSignal -= this.#read;
      this.#firstSignal = 0;
      this.#read = 0;
    }
    return true;
  }
}

registerProcessor("overseer-opening-audio", OpeningAudio);
