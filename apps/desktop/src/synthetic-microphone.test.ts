import { expect, test } from "bun:test";
import { createSyntheticMicrophone } from "./synthetic-microphone.ts";

test("the scripted mic stays clocked at zero between clips and passes even a quiet onset unaltered", async () => {
  // Sample the connected graph when each source starts, without a device or wall clock.
  const played: number[] = [];
  class Node {
    inputs: Node[] = [];
    connect(target: Node) {
      target.inputs.push(this);
    }
    sample(): number {
      if (!this.inputs.length) throw new Error("Missing audio source");
      return this.inputs.reduce((sum, node) => sum + node.sample(), 0);
    }
  }
  class Source extends Node {
    offset = { value: 1 };
    buffer?: { getChannelData(): Float32Array };
    started = false;
    ended?: () => void;
    start() {
      this.started = true;
      played.push(output.sample());
      if (this.ended) {
        this.started = false;
        this.ended();
      }
    }
    addEventListener(_type: string, ended: () => void) {
      this.ended = ended;
    }
    override sample() {
      return this.started ? (this.buffer?.getChannelData()[0] ?? this.offset.value) : 0;
    }
  }

  const onset = 2 ** -16;
  const output = new Node();
  class Context {
    sampleRate = 48_000;
    createMediaStreamDestination = () => output;
    createGain = () => new Node();
    createConstantSource = () => new Source();
    createBufferSource = () => new Source();
    createBuffer() {
      const samples = new Float32Array(this.sampleRate);
      return { getChannelData: () => samples };
    }
    async resume() {}
    async decodeAudioData() {
      return { getChannelData: () => Float32Array.of(onset) };
    }
  }

  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: Context });
  let mic;
  try {
    mic = createSyntheticMicrophone();
  } finally {
    if (previous) Object.defineProperty(globalThis, "AudioContext", previous);
    else Reflect.deleteProperty(globalThis, "AudioContext");
  }

  expect(played).toEqual([0]);
  await mic.speak("");
  expect(played).toEqual([0, onset]);
  expect(output.sample()).toBe(0);
});
