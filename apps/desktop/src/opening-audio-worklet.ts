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
  // Measure over 100 ms, not a render quantum: each window contains whole
  // cycles of both mains frequencies. No raw samples leave this worklet.
  #room = new Float32Array(Math.round(sampleRate / 10));
  #previousWindow = new Float32Array(this.#room.length);
  #pos = 0;
  #energy = 0;
  #difference = 0;
  #differenceSlope = 0;
  #previousError = 0;
  #slope = 0;
  #previous = 0;
  #floorEnergy = 0;
  #floorSlope = 0;
  #steadySamples = 0;
  #exactRoom = true;
  #firstDeviation = -1;
  #lastDeviation = -1;
  #samples = 0;

  // An ambiguous opening (including a quiet vowel) is always played. Drop
  // backlog only once *all* unread audio is inside a sustained noise-only gap.
  #observeRoom(frame: Float32Array) {
    const period = this.#room.length;
    let steady = 0;
    let energy = 0;
    let deviation = 0;
    for (const sample of frame) {
      const d = sample - this.#previous;
      this.#previous = sample;
      this.#slope += d * d;
      const square = sample * sample;
      energy += square;
      this.#energy += square;
      if (this.#samples < period) this.#room[this.#pos] = sample;
      else {
        const error = sample - this.#previousWindow[this.#pos]!;
        const delta = error - this.#previousError;
        this.#previousError = error;
        this.#difference += error * error;
        this.#differenceSlope += delta * delta;
        if (this.#exactRoom) {
          const change = sample - this.#room[this.#pos]!;
          deviation += change * change;
        }
      }
      this.#previousWindow[this.#pos] = sample;
      this.#samples++;
      if (++this.#pos < period) continue;
      const power = this.#energy;
      const slope = this.#slope;
      const quiet = power > 0 && power < period * 0.02 ** 2 && slope > 0;
      // Steady power alone can be a vowel. Subtract the preceding 100 ms:
      // hum nearly cancels (allow slight mains drift), while uncorrelated
      // noise leaves roughly twice its power and a rapidly varying residual.
      // Test the residual itself so a little hiss over hum also qualifies.
      const residual = this.#difference;
      const noisy = this.#differenceSlope > 0.25 * residual;
      const broadband = noisy && residual > 1.6 * power && residual < 2.4 * power;
      const hum = residual < power * 1e-4 || (noisy && residual < power * 0.01);
      const room = quiet && (broadband || hum);
      // Without noise to explain power variation, protect even slight vowel modulation.
      const tolerance = broadband ? 0.1 : noisy ? 0.012 : 0.0001;
      if (
        !room ||
        Math.abs(power - this.#floorEnergy) > this.#floorEnergy * tolerance ||
        Math.abs(slope - this.#floorSlope) > this.#floorSlope * 0.2
      ) {
        this.#steadySamples = room ? period : 0;
        this.#floorEnergy = power;
        this.#floorSlope = slope;
      } else this.#steadySamples += period;
      if (this.#samples <= 2 * period && (!quiet || residual > power * 1e-8))
        this.#exactRoom = false;
      steady = this.#steadySamples;
      this.#pos = this.#energy = this.#slope = this.#difference = this.#differenceSlope = 0;
    }
    if (energy > 0) {
      this.#lastSignal = this.#frames.length;
      if (this.#firstSignal < 0) this.#firstSignal = this.#lastSignal;
    }
    if (this.#exactRoom && deviation > 1e-14) {
      if (this.#firstDeviation < 0) this.#firstDeviation = this.#frames.length;
      this.#lastDeviation = this.#frames.length;
    }
    return steady;
  }

  #discard() {
    this.#room.fill(0);
    this.#previousWindow.fill(0);
    this.#frames = [];
  }

  constructor() {
    super();
    this.port.addEventListener("message", ({ data }) => {
      if (data === "open") this.#open = true;
      if (data === "close") {
        this.#closed = true;
        this.#discard();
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
      this.#discard();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- MessagePort
      this.port.postMessage("overflow");
      return false;
    }
    const frame = input?.slice() ?? new Float32Array(output.length);
    const margin = Math.ceil((0.12 * sampleRate) / output.length);
    const steady = this.#observeRoom(frame);
    this.#frames.push(frame);
    if (!this.#open) return true;

    // Keep a lead-in for soft consonants. Play at original speed until the first quiet
    // gap long enough to catch up without cutting across another word.
    if (this.#read === 0) {
      // Trim a pure repeating lead-in only when the *same* room tone has
      // returned after the opening. Never erase a sound that fell to silence.
      const repeatedRoom =
        this.#exactRoom &&
        this.#firstDeviation > 0 &&
        this.#lastDeviation + margin < this.#frames.length;
      this.#read = Math.max(
        0,
        repeatedRoom
          ? this.#firstDeviation - Math.ceil((0.04 * sampleRate) / output.length)
          : this.#firstSignal - margin,
      );
    }
    const backlogSamples = (this.#frames.length - this.#read) * output.length;
    if (
      this.#firstSignal < 0 ||
      this.#read > this.#lastSignal + margin ||
      (steady >= 0.6 * sampleRate && steady >= backlogSamples + 0.12 * sampleRate) ||
      this.#read === this.#frames.length - 1
    ) {
      this.#live = true;
      this.#discard();
      output.set(frame);
      return true;
    }
    output.set(this.#frames[this.#read]!);
    this.#frames[this.#read++] = undefined;
    if (this.#read >= 1024) {
      this.#frames = this.#frames.slice(this.#read);
      this.#lastSignal -= this.#read;
      this.#firstSignal = 0;
      this.#exactRoom = false;
      this.#read = 0;
    }
    return true;
  }
}

registerProcessor("overseer-opening-audio", OpeningAudio);
