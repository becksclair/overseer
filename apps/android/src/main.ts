import { Capacitor, registerPlugin } from "@capacitor/core";
import "./style.css";

type SecureCredentialPlugin = {
  storeCredential(options: { credential: string }): Promise<{ stored: boolean }>;
  status(): Promise<{ present: boolean; decryptable: boolean }>;
  revoke(): Promise<{ revoked: boolean }>;
};

const SecureCredential = registerPlugin<SecureCredentialPlugin>("SecureCredential");
const platform = document.querySelector<HTMLElement>("#platform")!;
const microphone = document.querySelector<HTMLButtonElement>("#microphone")!;
const secure = document.querySelector<HTMLButtonElement>("#secure")!;
const revoke = document.querySelector<HTMLButtonElement>("#revoke")!;
const result = document.querySelector<HTMLElement>("#result")!;
const boots = Number(localStorage.getItem("overseer-spike-boots") ?? "0") + 1;
localStorage.setItem("overseer-spike-boots", String(boots));

platform.textContent = `${Capacitor.getPlatform()} / native=${Capacitor.isNativePlatform()} / boot=${boots}`;

document.addEventListener("visibilitychange", () => {
  localStorage.setItem(
    "overseer-last-visibility",
    `${document.visibilityState}:${new Date().toISOString()}`,
  );
});

microphone.addEventListener("click", async () => {
  if (microphone.disabled) return;
  microphone.disabled = true;
  result.textContent = "Running 10 second capture…";
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const track = stream.getAudioTracks()[0];
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0.03;
    oscillator.frequency.value = 660;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(context.currentTime + 2);
    oscillator.stop(context.currentTime + 3);
    const samples = new Uint8Array(analyser.fftSize);
    let peak = 0;
    const startedAt = performance.now();
    while (performance.now() - startedAt < 10_000) {
      analyser.getByteTimeDomainData(samples);
      for (const value of samples) peak = Math.max(peak, Math.abs(value - 128));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const trackStayedLive = track?.readyState === "live";
    const speakerProbe = context.state === "running";
    result.textContent = JSON.stringify(
      {
        pass: Boolean(track) && trackStayedLive && peak > 0 && speakerProbe,
        captureMs: Math.round(performance.now() - startedAt),
        peak,
        sampleRate: track?.getSettings().sampleRate,
        channelCount: track?.getSettings().channelCount,
        speakerProbe,
        inputs: devices.filter((device) => device.kind === "audioinput").length,
        outputs: devices.filter((device) => device.kind === "audiooutput").length,
      },
      null,
      2,
    );
  } catch (error) {
    result.textContent = JSON.stringify(
      { pass: false, error: error instanceof Error ? error.message : String(error) },
      null,
      2,
    );
  } finally {
    stream?.getTracks().forEach((item) => item.stop());
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    microphone.disabled = false;
  }
});

secure.addEventListener("click", async () => {
  try {
    const before = await SecureCredential.status();
    const stored = before.present
      ? { stored: true }
      : await SecureCredential.storeCredential({ credential: crypto.randomUUID() });
    const verified = await SecureCredential.status();
    result.textContent = JSON.stringify(
      {
        pass: stored.stored && verified.present && verified.decryptable,
        recovered: before.present && before.decryptable,
        ...verified,
      },
      null,
      2,
    );
  } catch (error) {
    result.textContent = JSON.stringify(
      { pass: false, error: error instanceof Error ? error.message : String(error) },
      null,
      2,
    );
  }
});

revoke.addEventListener("click", async () => {
  try {
    const revoked = await SecureCredential.revoke();
    const verified = await SecureCredential.status();
    result.textContent = JSON.stringify(
      {
        pass: revoked.revoked && !verified.present,
        revoked: revoked.revoked,
        present: verified.present,
      },
      null,
      2,
    );
  } catch (error) {
    result.textContent = JSON.stringify(
      { pass: false, error: error instanceof Error ? error.message : String(error) },
      null,
      2,
    );
  }
});
