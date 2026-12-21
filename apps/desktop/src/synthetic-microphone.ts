import { createSpeechPlaybackProbe } from "./speech-playback.ts";

/**
 * A microphone fed by audio clips instead of a device, for scripted voice runs
 * (`--synthetic-mic`). A driver hands over a WAV clip and it plays into the call as speech;
 * between clips the stream carries digital silence.
 */
export interface SyntheticMicrophone {
  stream: MediaStream;
  /** Tap the same mix for local recording without adding timing markers to the call. */
  recordingSource: AudioNode;
  /** Play a base64 WAV clip into the call. Resolves when the clip has finished. */
  speak(wavBase64: string): Promise<void>;
  /** Voice-provider events seen during the run (type, time, and any transcript), newest last. */
  trace: Array<{
    at: number;
    type: string;
    transcript?: string;
    startMs?: number;
    endMs?: number;
    appendReceipt?: boolean;
    authState?: string;
    trustTier?: string;
    personaId?: string;
    reason?: string;
    muted?: boolean;
    phase?: string;
  }>;
  record(event: Record<string, unknown>): void;
  /** Listen to the other side of the call, so a driver can tell when she stops speaking. */
  hear(stream: MediaStream): void;
  /** When the other side was last heard speaking (epoch milliseconds); 0 before that. */
  heardAt: number;
  readonly ending: boolean;
  /** The other side of the call, once heard: what a scripted call partner listens to. */
  heard?: MediaStream;
  /** Mix a live voice into the microphone (a scripted call partner) until the call ends. */
  join(stream: MediaStream): void;
}

export function createSyntheticMicrophone(isEnding?: () => boolean): SyntheticMicrophone {
  const context = new AudioContext();
  const destination = context.createMediaStreamDestination();
  const mix = context.createGain();
  mix.connect(destination);

  // Keep the graph rendering between clips so the provider receives end-of-speech audio.
  // Random room tone here also reaches the recognizer during long idle stretches.
  const silence = context.createConstantSource();
  silence.offset.value = 0;
  silence.connect(mix);
  silence.start();

  const trace: SyntheticMicrophone["trace"] = [];
  let listening: ReturnType<typeof setInterval> | undefined;
  return {
    stream: destination.stream,
    recordingSource: mix,
    trace,
    heardAt: 0,
    get ending() {
      return isEnding?.() ?? false;
    },
    hear(stream) {
      this.heard = stream;
      clearInterval(listening);
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const isSpeaking = createSpeechPlaybackProbe(analyser);
      listening = setInterval(() => {
        if (isSpeaking()) this.heardAt = Date.now();
      }, 50);
    },
    join(stream) {
      // Chrome delivers a remote WebRTC stream to Web Audio only while a media element plays it.
      const element = new Audio();
      element.srcObject = stream;
      element.muted = true;
      void element.play().catch(() => {});
      context.createMediaStreamSource(stream).connect(mix);
    },
    record(event) {
      if (typeof event.type !== "string") return;
      if (trace.length >= 5_000) trace.shift();
      trace.push({
        at: Date.now(),
        type: event.type,
        // A caller's last word can arrive after the reply starts. Keep both media clocks for QA.
        ...((event.type === "session.input_transcript.delta" ||
          event.type === "session.output_transcript.delta") &&
        typeof event.start_ms === "number" &&
        typeof event.end_ms === "number"
          ? { startMs: event.start_ms, endMs: event.end_ms }
          : {}),
        ...(event.type === "session.instructions.appended" ||
        event.type === "session.thinking.appended"
          ? {
              appendReceipt:
                typeof event.client_event_id === "string" &&
                event.client_event_id.startsWith("overseer_"),
            }
          : {}),
        // Transcript events carry their words in `delta`.
        ...(typeof event.delta === "string" ? { transcript: event.delta } : {}),
        // Preserve safe non-secret phone auth / call-end metadata for selftest verification.
        ...((event.type === "overseer.phone_auth_unlocked" ||
          event.type === "overseer.phone_auth_locked_out" ||
          event.type === "overseer.phone_call.ended") && {
          ...(typeof event.authState === "string" ? { authState: event.authState } : {}),
          ...(typeof event.trustTier === "string" ? { trustTier: event.trustTier } : {}),
          ...(typeof event.personaId === "string" ? { personaId: event.personaId } : {}),
          ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
        }),
        ...(event.type === "overseer.analysis.audio_gate" && {
          ...(typeof event.muted === "boolean" ? { muted: event.muted } : {}),
          ...(typeof event.phase === "string" ? { phase: event.phase } : {}),
        }),
      });
    },
    async speak(wavBase64) {
      await context.resume();
      const bytes = Uint8Array.from(atob(wavBase64), (character) => character.charCodeAt(0));
      const source = context.createBufferSource();
      source.buffer = await context.decodeAudioData(bytes.buffer);
      source.connect(mix);
      await new Promise<void>((resolve) => {
        source.addEventListener("ended", () => resolve(), { once: true });
        if (this.ending) this.record({ type: "overseer.farewell.interrupted" });
        source.start();
      });
    },
  };
}
