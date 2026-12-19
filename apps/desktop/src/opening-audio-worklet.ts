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
  #floorLow = Infinity;
  #floorHigh = 0;
  #stableFrames = 0;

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
    const margin = Math.ceil((0.12 * sampleRate) / output.length);
    // A fan can be louder than digital silence for the whole call. Recognize a stable
    // low-level floor only after a full lead-in within 4 dB. A changing or voiced
    // signal must never raise the floor just because the caller keeps talking.
    const rms = Math.sqrt(energy / frame.length);
    if (rms > 0.006 || rms > this.#floorLow * 1.58 || rms * 1.58 < this.#floorHigh) {
      this.#floorLow = Infinity;
      this.#floorHigh = 0;
      this.#stableFrames = 0;
    }
    this.#floorLow = Math.min(this.#floorLow, rms);
    this.#floorHigh = Math.max(this.#floorHigh, rms);
    this.#stableFrames++;
    if (this.#stableFrames >= margin) {
      // If the recording began with just the room, don't replay it on activation.
      if (!this.#open && this.#firstSignal > this.#frames.length - this.#stableFrames) {
        this.#firstSignal = -1;
        this.#lastSignal = -1;
      }
    } else if (rms >= 0.002) {
      this.#lastSignal = this.#frames.length;
      if (this.#firstSignal < 0) this.#firstSignal = this.#lastSignal;
    }
    this.#frames.push(frame);
    if (!this.#open) return true;

    // Keep a lead-in for soft consonants. Play at original speed until the first quiet
    // gap long enough to catch up without cutting across another word.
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
