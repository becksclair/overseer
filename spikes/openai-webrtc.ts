import { chromium } from "playwright-core";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("OPENAI_API_KEY is required");

const secretResponse = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
  method: "POST",
  headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    session: {
      type: "realtime",
      model: "gpt-realtime",
      output_modalities: ["audio"],
      audio: { output: { voice: "marin" } },
    },
  }),
  signal: AbortSignal.timeout(15_000),
});
const secretBody = (await secretResponse.json()) as { value?: string };
if (!secretResponse.ok || !secretBody.value) {
  throw new Error(`client secret request failed with ${secretResponse.status}`);
}

const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
try {
  const page = await browser.newPage();
  const result = await page.evaluate(async (clientSecret) => {
    const peer = new RTCPeerConnection();
    const channel = peer.createDataChannel("oai-events");
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    peer.addTrack(destination.stream.getAudioTracks()[0]!, destination.stream);

    const eventTypes = new Set<string>();
    channel.addEventListener("message", (message) => {
      try {
        const event = JSON.parse(String(message.data)) as { type?: string };
        if (event.type) eventTypes.add(event.type);
      } catch {
        /* ignore non-JSON diagnostics */
      }
    });

    await peer.setLocalDescription(await peer.createOffer());
    const answer = await fetch("https://api.openai.com/v1/realtime/calls", {
      method: "POST",
      headers: { Authorization: `Bearer ${clientSecret}`, "Content-Type": "application/sdp" },
      body: peer.localDescription!.sdp,
    });
    if (!answer.ok) throw new Error(`SDP exchange failed with ${answer.status}`);
    await peer.setRemoteDescription({ type: "answer", sdp: await answer.text() });

    const started = performance.now();
    while (channel.readyState !== "open" && performance.now() - started < 15_000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const output = {
      pass: peer.connectionState === "connected" && channel.readyState === "open",
      connectionState: peer.connectionState,
      dataChannelState: channel.readyState,
      eventTypes: [...eventTypes].toSorted(),
    };
    peer.close();
    oscillator.stop();
    await context.close();
    return output;
  }, secretBody.value);
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
} finally {
  await browser.close();
}
