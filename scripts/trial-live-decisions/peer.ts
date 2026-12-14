// Bundled for an empty headless Chromium page. No key, device input or speaker.
import { createSyntheticMicrophone } from "../../apps/desktop/src/synthetic-microphone.ts";
import { createOpenAiEventChannel } from "../../packages/provider-openai/src/openai-event-channel.ts";

function createPeer() {
  const peer = new RTCPeerConnection({ iceServers: [] });
  const mic = createSyntheticMicrophone();
  const channel = createOpenAiEventChannel(peer, undefined);
  const media = new AudioContext();
  const stereo = media.createChannelMerger(2);
  const output = media.createMediaStreamDestination();
  const element = new Audio();
  const recorder = new MediaRecorder(output.stream, { mimeType: "audio/webm;codecs=opus" });
  const chunks: Blob[] = [];
  let finalUsage: { active_seconds: number; paused_seconds: number; seconds: number } | undefined;
  recorder.ondataavailable = (event) => chunks.push(event.data);
  channel.channel.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "session.started") channel.markSessionStarted();
    if (message.type === "session.closed") finalUsage = message.usage;
  });
  stereo.connect(output);
  media.createMediaStreamSource(mic.stream).connect(stereo, 0, 0);
  peer.ontrack = (event) => {
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    // Chromium requires a playing element to deliver a remote track to Web Audio.
    element.muted = true;
    element.srcObject = stream;
    void element.play();
    mic.hear(stream);
    media.createMediaStreamSource(stream).connect(stereo, 0, 1);
  };
  for (const track of mic.stream.getAudioTracks()) peer.addTrack(track, mic.stream);
  return {
    async offer() {
      await media.resume();
      recorder.start();
      await peer.setLocalDescription(await peer.createOffer());
      return peer.localDescription!.sdp;
    },
    answer: (sdp: string) => peer.setRemoteDescription({ type: "answer", sdp }),
    ready: () => channel.sessionStarted,
    finalUsage: () => finalUsage,
    last: () => mic.heardAt,
    async say(wav: string) {
      const start = Date.now();
      await mic.speak(wav);
      return { start, end: Date.now() };
    },
    async recording() {
      const stopped = new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
      });
      recorder.stop();
      await stopped;
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      return bytes.toBase64();
    },
  };
}

declare global {
  interface Window {
    trialPeer: ReturnType<typeof createPeer>;
  }
}
window.trialPeer = createPeer();
