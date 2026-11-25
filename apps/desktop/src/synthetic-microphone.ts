/**
 * A microphone fed by audio clips instead of a device, for scripted voice runs
 * (`--synthetic-mic`). A driver hands over a WAV clip and it plays into the call as speech;
 * between clips the stream carries a faint noise floor, like a quiet room.
 */
export interface SyntheticMicrophone {
  stream: MediaStream;
  /** Play a base64 WAV clip into the call. Resolves when the clip has finished. */
  speak(wavBase64: string): Promise<void>;
  /** Voice-provider events seen during the run (type, time, and any transcript), newest last. */
  trace: Array<{ at: number; type: string; transcript?: string }>;
  record(event: Record<string, unknown>): void;
}

export function createSyntheticMicrophone(): SyntheticMicrophone {
  const context = new AudioContext();
  const destination = context.createMediaStreamDestination();
  // A faint noise floor. Digital silence stops audio packets flowing, and the provider's speech
  // detector then never hears an utterance end.
  const noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
  const samples = noise.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1)
    samples[index] = (Math.random() * 2 - 1) * 0.001;
  const room = context.createBufferSource();
  room.buffer = noise;
  room.loop = true;
  room.connect(destination);
  room.start();
  const trace: SyntheticMicrophone["trace"] = [];
  return {
    stream: destination.stream,
    trace,
    record(event) {
      if (typeof event.type !== "string" || event.type.endsWith(".delta")) return;
      if (trace.length >= 5_000) trace.shift();
      trace.push({
        at: Date.now(),
        type: event.type,
        ...(typeof event.transcript === "string" ? { transcript: event.transcript } : {}),
      });
    },
    async speak(wavBase64) {
      await context.resume();
      const bytes = Uint8Array.from(atob(wavBase64), (character) => character.charCodeAt(0));
      const source = context.createBufferSource();
      source.buffer = await context.decodeAudioData(bytes.buffer);
      source.connect(destination);
      await new Promise<void>((resolve) => {
        source.addEventListener("ended", () => resolve(), { once: true });
        source.start();
      });
    },
  };
}
