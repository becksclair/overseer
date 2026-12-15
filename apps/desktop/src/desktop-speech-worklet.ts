import { SpeechEdgeDetector, type SpeechPhase } from "./desktop-speech-detector.ts";

declare const sampleRate: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][]): boolean;
}

/** What an unplugged input counts as, so speech still ends when the microphone goes away. */
const SILENCE = new Float32Array(128);

/** Runs on the audio thread. Only "start" and "end" leave it; samples never do. */
class OverseerDesktopSpeech extends AudioWorkletProcessor {
  readonly #detector = new SpeechEdgeDetector(sampleRate);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has none
  readonly #emit = (phase: SpeechPhase) => this.port.postMessage(phase);

  process(inputs: Float32Array[][]): boolean {
    this.#detector.push(inputs[0]?.[0] ?? SILENCE, this.#emit);
    return true;
  }
}

registerProcessor("overseer-desktop-speech", OverseerDesktopSpeech);
