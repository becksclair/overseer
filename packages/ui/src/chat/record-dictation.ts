import type { Piece } from "./dictation.ts";

import { FRAME_MS, paintHaloWave, type HaloWaveTrail } from "../halo-wave.ts";

export function voiceLevels(spectrum: Float32Array, binHz: number) {
  const energy = [0, 0, 0];
  for (let i = 1; i < spectrum.length; i++) {
    const hz = i * binHz;
    if (hz > 8000) break;
    const band = hz < 350 ? 0 : hz < 1800 ? 1 : 2;
    energy[band]! += 10 ** (spectrum[i]! / 10);
  }
  return energy.map((power) => Math.min(1, Math.max(0, (10 * Math.log10(power) + 68) / 40)));
}

function meter(stream: MediaStream, canvas: HTMLCanvasElement) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.25;
  context.createMediaStreamSource(stream).connect(analyser);
  void context.resume();
  const spectrum = new Float32Array(analyser.frequencyBinCount);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const paint = canvas.getContext("2d")!;
  const trail: HaloWaveTrail = {};
  const style = getComputedStyle(canvas);
  let frame: number;
  let last = 0;
  let phase = 0;
  function draw(now: number) {
    frame = requestAnimationFrame(draw);
    if (now - last < FRAME_MS - 1 || !canvas.clientWidth) return;
    analyser.getFloatFrequencyData(spectrum);
    const levels = voiceLevels(spectrum, context.sampleRate / analyser.fftSize);
    if (!reduced.matches) phase += Math.min(0.1, (now - last) / 1000) * Math.max(...levels);
    last = now;
    paintHaloWave(
      paint,
      trail,
      {
        width: canvas.width,
        height: canvas.height,
        tint: style.color,
        core: style.getPropertyValue("--halo-wave-core"),
        voice: { levels, phase },
      },
      now / 1000,
    );
  }
  frame = requestAnimationFrame(draw);
  return () => {
    cancelAnimationFrame(frame);
    void context.close();
  };
}

export function recordDictation(
  stream: MediaStream,
  canvas: HTMLCanvasElement,
  append: (piece: Piece) => void,
  interrupted: () => void,
  signal: AbortSignal,
  mobile: boolean,
) {
  const tracks = stream.getTracks();
  const release = () => tracks.forEach((track) => track.stop());
  if (signal.aborted || (mobile && document.hidden)) {
    release();
    throw new Error("Recording interrupted");
  }
  const done = Promise.withResolvers<void>();
  let recorder: MediaRecorder;
  let closeMeter: (() => void) | undefined;
  let ending = false;
  function stop() {
    if (!ending) {
      ending = true;
      if (recorder.state !== "inactive") recorder.stop();
      closeMeter?.();
      release();
    }
    return done.promise;
  }
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : "audio/mp4";
  function begin(file: number) {
    recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48_000 });
    let size = 0;
    const start = performance.now();
    recorder.addEventListener("dataavailable", ({ data }) => {
      if (!data.size) return;
      append({ file, data, seconds: (performance.now() - start) / 1000 });
      size += data.size;
      // Timeslices within one file share a container header. Start a fresh container
      // before reaching the provider's 25 MB per-file limit, leaving room for its tail.
      if (size >= 24_000_000 && recorder.state === "recording") recorder.stop();
    });
    recorder.addEventListener("stop", () => {
      if (!ending && size >= 24_000_000) {
        try {
          begin(file + 1);
          return;
        } catch {
          interrupted();
        }
      }
      if (!ending) interrupted();
      done.resolve();
    });
    recorder.addEventListener("error", interrupted);
    recorder.start(1000);
  }
  try {
    closeMeter = meter(stream, canvas);
    begin(0);
  } catch (error) {
    closeMeter?.();
    release();
    throw error;
  }
  signal.addEventListener("abort", stop, { once: true });
  for (const track of tracks) {
    track.addEventListener("ended", interrupted);
    track.addEventListener("mute", interrupted);
  }
  return stop;
}
