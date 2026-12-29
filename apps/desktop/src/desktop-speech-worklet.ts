import { SpeechEdgeDetector, type SpeechPhase } from "./desktop-speech-detector.ts";

declare const currentFrame: number;
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][]): boolean;
}

/** What an unplugged input counts as, so speech still ends when the microphone goes away. */
const SILENCE = new Float32Array(128);

/** Only decisions and audio-clock times leave the audio thread. */
class OverseerDesktopSpeech extends AudioWorkletProcessor {
  readonly #detector = new SpeechEdgeDetector(sampleRate);
  #speaking = false;
  #nextReport = 0;

  readonly #emit = (phase: SpeechPhase | "quiet" | "speaking", lagMs = 0) => {
    this.#speaking = phase === "start" || phase === "speaking";
    this.#nextReport = currentFrame + sampleRate;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has none
    this.port.postMessage({ phase, lagMs, audioTime: currentFrame / sampleRate });
  };

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0];
    this.#detector.push(input ?? SILENCE, this.#emit);
    if (input?.length && currentFrame >= this.#nextReport)
      this.#emit(this.#speaking ? "speaking" : "quiet");
    return true;
  }
}

registerProcessor("overseer-desktop-speech", OverseerDesktopSpeech);
