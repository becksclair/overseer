import { expect, test } from "bun:test";
import { launchPeer, openPeer, closePeer, scoreAudio } from "./comparison-voice.ts";

// Opt in on machines with the matching headless Chromium already installed.
// An offline WebRTC peer sends a tone and answers only a real close request.
test.skipIf(process.env.COMPARISON_LOOPBACK !== "1")(
  "headless peer decodes sound and drains close receipt",
  async () => {
    const browser = await launchPeer();
    try {
      const page = await browser.newPage();
      const offer = await openPeer(page);
      const start = await page.evaluate(async (sdp) => {
        const { peer, audio } = window.trial;
        const other = new RTCPeerConnection();
        other.addEventListener("datachannel", ({ channel }) => {
          channel.addEventListener("message", (e) => {
            if (JSON.parse(e.data).type === "session.close")
              channel.send(JSON.stringify({ type: "session.closed", usage: { seconds: 4 } }));
          });
        });
        peer.addEventListener("icecandidate", (e) => {
          if (e.candidate) void other.addIceCandidate(e.candidate);
        });
        other.addEventListener("icecandidate", (e) => {
          if (e.candidate) void peer.addIceCandidate(e.candidate);
        });
        await other.setRemoteDescription({ type: "offer", sdp });
        const dest = audio.createMediaStreamDestination();
        const tone = audio.createOscillator();
        tone.connect(dest);
        other.addTrack(dest.stream.getAudioTracks()[0]!, dest.stream);
        await other.setLocalDescription(await other.createAnswer());
        await peer.setRemoteDescription(other.localDescription!);
        await new Promise<void>((resolve) =>
          window.trial.channel.addEventListener("open", () => resolve()),
        );
        tone.start(audio.currentTime + 0.5);
        tone.stop(audio.currentTime + 1);
        return Date.now();
      }, offer);
      await Bun.sleep(2600);
      const result = await closePeer(page, start);
      expect(result.closed).toBe(true);
      expect(result.seconds).toBe(4);
      const score = scoreAudio(result.blocks, start, 1, () => "One.");
      expect(score.outcome).toBe("matched");
      expect(score.heardMs! - start).toBeGreaterThan(300);
      expect(score.heardMs! - start).toBeLessThan(1100);
    } finally {
      await browser.close();
    }
  },
  15000,
);
