/**
 * The browser half of a synthetic phone for `live-awareness-lab.ts`: the WebRTC media of one call,
 * with the scripted microphone of the desktop self-test. The daemon sees an enrolled device.
 * Every time here is `Date.now()` of this machine, the clock the lab uses for what it changes.
 */
import { createSpeechPlaybackProbe } from "../apps/desktop/src/speech-playback.ts";
import {
  createSyntheticMicrophone,
  type SyntheticMicrophone,
} from "../apps/desktop/src/synthetic-microphone.ts";

export type SpeechSpan = { startAt: number; endAt: number };
export type DeviceCallEvidence = {
  /** What crossed the data channel of the call, whole. */
  events: Array<{ at: number; event: Record<string, unknown> }>;
  trace: SyntheticMicrophone["trace"];
  assistantSpeech: SpeechSpan[];
  callerSpeech: SpeechSpan[];
  connection: string;
};

const pollMs = 50;
/** Pauses shorter than this are within one stretch of speech, as in `analyzeRecording`. */
const joinMs = 400;

const microphone = createSyntheticMicrophone();
const mix = microphone.recordingSource;
const context = mix.context as AudioContext;
/** Silences the caller without ending the session that plays her. */
const caller = context.createGain();
caller.connect(mix);
microphone.join = (stream) => {
  // Chrome delivers a remote WebRTC stream to Web Audio only while a media element plays it.
  const element = new Audio();
  element.srcObject = stream;
  element.muted = true;
  void element.play().catch(() => {});
  context.createMediaStreamSource(stream).connect(caller);
};

function watch(source: AudioNode): SpeechSpan[] {
  const spans: SpeechSpan[] = [];
  const analyser = context.createAnalyser();
  source.connect(analyser);
  const speaking = createSpeechPlaybackProbe(analyser);
  setInterval(() => {
    if (!speaking()) return;
    const now = Date.now();
    const last = spans.at(-1);
    if (last && now - last.endAt < joinMs) last.endAt = now;
    else spans.push({ startAt: now, endAt: now });
  }, pollMs);
  return spans;
}

const callerSpeech = watch(mix);
let assistantSpeech: SpeechSpan[] = [];
const events: DeviceCallEvidence["events"] = [];
const peer = new RTCPeerConnection();

let clip: AudioBufferSourceNode | undefined;

const deviceCall = {
  async offer() {
    await context.resume();
    for (const track of microphone.stream.getAudioTracks()) peer.addTrack(track, microphone.stream);
    peer.addEventListener("track", ({ streams, track }) => {
      const stream = streams[0] ?? new MediaStream([track]);
      // As for the caller, nothing arrives until an element plays the stream.
      const element = new Audio();
      element.srcObject = stream;
      element.muted = true;
      void element.play().catch(() => {});
      microphone.hear(stream);
      assistantSpeech = watch(context.createMediaStreamSource(stream));
    });
    peer.createDataChannel("oai-events").addEventListener("message", ({ data }) => {
      const event = JSON.parse(String(data)) as Record<string, unknown>;
      events.push({ at: Date.now(), event });
      microphone.record(event);
    });
    await peer.setLocalDescription(await peer.createOffer());
    return peer.localDescription!.sdp;
  },
  answer: (sdp: string) => peer.setRemoteDescription({ type: "answer", sdp }),
  muteCaller(muted: boolean) {
    caller.gain.value = muted ? 0 : 1;
  },
  /** Plays a WAV as the other side, and tells from when to when it was heard. */
  async play(wavBase64: string) {
    const bytes = Uint8Array.from(atob(wavBase64), (character) => character.charCodeAt(0));
    clip = context.createBufferSource();
    clip.buffer = await context.decodeAudioData(bytes.buffer);
    clip.connect(mix);
    const ended = new Promise((resolve) => clip!.addEventListener("ended", resolve));
    const from = Date.now();
    clip.start();
    await ended;
    return { from, to: Date.now() };
  },
  /** Cuts the clip off, as a key does with a phone menu. */
  stopPlaying: () => clip?.stop(),
  close: () => peer.close(),
  evidence: (): DeviceCallEvidence => ({
    events,
    trace: microphone.trace,
    assistantSpeech,
    callerSpeech,
    connection: peer.connectionState,
  }),
};

declare global {
  interface Window {
    overseerSyntheticMic?: SyntheticMicrophone;
    deviceCall?: typeof deviceCall;
  }
}
window.overseerSyntheticMic = microphone;
window.deviceCall = deviceCall;
