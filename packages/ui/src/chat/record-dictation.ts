import type { Piece } from "./dictation.ts";

// The last columns are the sound arriving now. Under reduced motion only its level changes.
function meter(stream: MediaStream, canvas: HTMLCanvasElement) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  void context.resume();
  const samples = new Float32Array(analyser.fftSize);
  const levels = new Float32Array(40);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const paint = canvas.getContext("2d")!;
  let frame: number;
  let last = 0;
  function draw(now: number) {
    frame = requestAnimationFrame(draw);
    if (now - last < (reduced.matches ? 160 : 50)) return;
    last = now;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const level = Math.min(1, Math.sqrt(5 * Math.sqrt(sum / samples.length)));
    levels.copyWithin(0, 1);
    levels[levels.length - 1] = level;
    paint.clearRect(0, 0, canvas.width, canvas.height);
    paint.fillStyle = getComputedStyle(canvas).color;
    levels.forEach((value, i) => {
      const height = reduced.matches ? (i < level * levels.length ? 2 : 0) : Math.round(value * 4);
      paint.globalAlpha = height ? 1 : 0.4;
      for (let j = -height; j <= height; j++) {
        paint.beginPath();
        paint.arc(4 + i * 8, 36 + j * 8, 2.8, 0, 2 * Math.PI);
        paint.fill();
      }
    });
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
) {
  const tracks = stream.getTracks();
  const release = () => tracks.forEach((track) => track.stop());
  if (signal.aborted || document.hidden) {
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
