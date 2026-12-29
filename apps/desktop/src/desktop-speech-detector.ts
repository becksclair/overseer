export type SpeechPhase = "start" | "end";

const FRAME_SECONDS = 0.01;
/** Loud frames needed for a start. Each quiet frame cancels one, so clicks never add up. */
const ONSET_FRAMES = 6;
const HANGOVER_FRAMES = 30;
/** Quietest level a start can have (about -44 dBFS), and the least the room floor can be. */
const MIN_ONSET_LEVEL = 0.006;
const MIN_FLOOR = 0.0015;
const ONSET_RATIO = 4;
const HOLD_RATIO = 2.5;
const FLOOR_BUCKET_FRAMES = 50;
const FLOOR_BUCKETS = 6;

/**
 * Finds where speech starts and ends in microphone samples. Levels are compared with the quietest
 * moment of the last three seconds, so speech, which dips between syllables, stands out while
 * steady noise such as a fan becomes the new floor.
 */
export class SpeechEdgeDetector {
  readonly #frameSamples: number;
  readonly #highPass: number;
  readonly #lowPass: number;
  readonly #floorBuckets: number[] = [Number.POSITIVE_INFINITY];
  #previousInput = 0;
  #firstHighPass = 0;
  #secondHighPass = 0;
  #filtered = 0;
  #energy = 0;
  #samples = 0;
  #smoothed: number | undefined;
  #bucketFrames = 0;
  #loudFrames = 0;
  #onsetFrames = 0;
  #quietFrames = 0;
  #speaking = false;

  constructor(sampleRate: number) {
    this.#frameSamples = Math.round(sampleRate * FRAME_SECONDS);
    this.#highPass = Math.exp((-2 * Math.PI * 150) / sampleRate);
    this.#lowPass = 1 - Math.exp((-2 * Math.PI * 8_000) / sampleRate);
  }

  push(input: Float32Array, emit: (phase: SpeechPhase, lagMs: number) => void): void {
    for (const value of input) {
      const sample = Number.isFinite(value) ? value : 0;
      // Two high-pass stages drop hum and rumble. The low-pass keeps the hiss that opens a word
      // such as "Stop", which comes a tenth of a second before its voice.
      const first = this.#highPass * (this.#firstHighPass + sample - this.#previousInput);
      this.#secondHighPass = this.#highPass * (this.#secondHighPass + first - this.#firstHighPass);
      this.#firstHighPass = first;
      this.#previousInput = sample;
      this.#filtered += this.#lowPass * (this.#secondHighPass - this.#filtered);

      this.#energy += this.#filtered ** 2;
      this.#samples += 1;
      if (this.#samples < this.#frameSamples) continue;
      const level = Math.sqrt(this.#energy / this.#samples);
      this.#energy = 0;
      this.#samples = 0;
      this.#frame(level, emit);
    }
  }

  #frame(level: number, emit: (phase: SpeechPhase, lagMs: number) => void): void {
    const floor = this.#trackFloor(level);
    if (this.#speaking) {
      this.#quietFrames = level < floor * HOLD_RATIO ? this.#quietFrames + 1 : 0;
      if (this.#quietFrames < HANGOVER_FRAMES) return;
      this.#speaking = false;
      this.#loudFrames = 0;
      emit("end", HANGOVER_FRAMES * FRAME_SECONDS * 1000);
      return;
    }
    const loud = level >= Math.max(MIN_ONSET_LEVEL, floor * ONSET_RATIO);
    this.#loudFrames = Math.max(0, this.#loudFrames + (loud ? 1 : -1));
    this.#onsetFrames = this.#loudFrames === 0 ? 0 : this.#onsetFrames + 1;
    if (this.#loudFrames < ONSET_FRAMES) return;
    this.#speaking = true;
    this.#quietFrames = 0;
    emit("start", this.#onsetFrames * FRAME_SECONDS * 1000);
    this.#onsetFrames = 0;
  }

  #trackFloor(level: number): number {
    this.#smoothed = this.#smoothed === undefined ? level : this.#smoothed * 0.7 + level * 0.3;
    if (this.#bucketFrames === FLOOR_BUCKET_FRAMES) {
      this.#bucketFrames = 0;
      this.#floorBuckets.push(Number.POSITIVE_INFINITY);
      if (this.#floorBuckets.length > FLOOR_BUCKETS) this.#floorBuckets.shift();
    }
    this.#bucketFrames += 1;
    const last = this.#floorBuckets.length - 1;
    this.#floorBuckets[last] = Math.min(this.#floorBuckets[last]!, this.#smoothed);
    return Math.max(MIN_FLOOR, Math.min(...this.#floorBuckets));
  }
}
