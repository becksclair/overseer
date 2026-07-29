import { StreamingPcm16Resampler } from "./gemini-media.ts";

declare const sampleRate: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][]): boolean;
}

class OverseerGeminiCapture extends AudioWorkletProcessor {
  readonly #resampler = new StreamingPcm16Resampler(sampleRate);
  readonly #emit = (chunk: Int16Array) => this.port.postMessage(chunk.buffer, [chunk.buffer]);

  process(inputs: Float32Array[][]): boolean {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    this.#resampler.push(mono, this.#emit);
    return true;
  }
}

registerProcessor("overseer-gemini-capture", OverseerGeminiCapture);
