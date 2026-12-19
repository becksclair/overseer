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
  // 100 ms holds whole cycles of both 50 and 60 Hz mains and their harmonics.
  // Learn only from the opening room tone. Never adapt the floor upwards during speech.
  #room = new Float32Array(Math.round(sampleRate / 10));
  #samples = 0;
  #roomEnergy = 0;
  #residualEnergy = 0;
  #nonMainsEnergy = 0;
  #roomVerified = false;

  constructor() {
    super();
    this.port.addEventListener("message", ({ data }) => {
      if (data === "open") this.#open = true;
      if (data === "close") {
        this.#closed = true;
        this.#room.fill(0);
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
    const margin = Math.ceil((0.12 * sampleRate) / output.length);
    let energy = 0;
    let residual = 0;
    const period = this.#room.length;
    for (const sample of frame) {
      const pos = this.#samples++ % period;
      energy += sample * sample;
      if (this.#samples <= period) {
        this.#room[pos] = sample;
        this.#roomEnergy += sample * sample;
        // Reject periodic voiced audio that merely happens to repeat every 100 ms.
        // Cascaded cycle differences cancel 50/60 Hz and their harmonics, even mixed.
        const a = Math.round(sampleRate / 50);
        const b = Math.round(sampleRate / 60);
        if (pos >= a + b) {
          const d = sample - this.#room[pos - a]! - this.#room[pos - b]! + this.#room[pos - a - b]!;
          this.#nonMainsEnergy += d * d;
        }
      } else {
        const difference = sample - this.#room[pos]!;
        residual += difference * difference;
        if (this.#samples <= 2 * period) this.#residualEnergy += difference * difference;
        if (
          this.#samples === 2 * period &&
          !this.#open &&
          this.#roomEnergy > 0 &&
          this.#nonMainsEnergy < this.#roomEnergy * 0.001 &&
          this.#roomEnergy < period * 0.02 ** 2 &&
          this.#residualEnergy < this.#roomEnergy * 0.001
        ) {
          this.#roomVerified = true;
          this.#firstSignal = -1;
          this.#lastSignal = -1;
        }
      }
    }
    // Anything other than silence or the independently verified repeating floor
    // is retained, including a quiet utterance with no louder syllable after it.
    const roomOnly =
      this.#roomVerified && residual * period <= this.#roomEnergy * frame.length * 0.002;
    if (energy > 0 && !roomOnly) {
      this.#lastSignal = this.#frames.length;
      if (this.#firstSignal < 0) this.#firstSignal = this.#lastSignal;
    }
    this.#frames.push(frame);
    if (!this.#open) return true;

    // Keep a lead-in for soft consonants. Play at original speed until the first quiet
    // gap long enough to catch up without cutting across another word.
    // The first deviation from a known floor includes soft consonants themselves.
    const lead = this.#roomVerified ? Math.ceil((0.04 * sampleRate) / output.length) : margin;
    if (this.#read === 0) this.#read = Math.max(0, this.#firstSignal - lead);
    if (
      this.#firstSignal < 0 ||
      this.#read > this.#lastSignal + margin ||
      this.#read === this.#frames.length - 1
    ) {
      this.#live = true;
      this.#room.fill(0);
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
