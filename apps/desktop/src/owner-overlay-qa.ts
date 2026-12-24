/** Guest-only synthetic camera exercise. No real enrollment, sensor or recording. */
import { createCameraIdentityRuntime } from "./camera-identity-runtime.ts";
import { readVideoTrack } from "./owner-track-source.ts";
import { bindOwnerOverlay } from "./owner-overlay.ts";
import { createOwnerDetector } from "./owner-detector.ts";
import { createFaceDetector } from "./face-detection.ts";
import { createOwnerEmbedder } from "./owner-embedder.ts";
import { l2Normalize } from "./camera-affect-owner-gate.ts";

// Generated test pattern. The detector still runs on every sampled frame for timing.
// Inject known positions so a variable detector response cannot decide the UI assertions.
const face = (x: number) => {
  const points = Array.from({ length: 478 }, () => ({ x, y: 0.45 }));
  for (const [i, dx, y] of [
    [10, -0.1, 0.17],
    [152, 0.1, 0.73],
    [468, -0.044, 0.37],
    [473, 0.044, 0.37],
    [1, 0, 0.47],
    [61, -0.035, 0.57],
    [291, 0.035, 0.57],
  ] as const)
    points[i] = { x: x + dx, y };
  return points;
};

const p95 = (xs: number[]) =>
  xs.length ? xs.toSorted((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1] : null;

async function adminExercise(fps: number) {
  const video = document.querySelector<HTMLVideoElement>("#camera-preview")!;
  const overlay = bindOwnerOverlay(video);
  const assets = await window.overseer.camera.identityModels();
  if (!assets.embedderBytes) throw Error("Supply the local face models to desktop QA");
  const detector = createOwnerDetector();
  const embedder = createOwnerEmbedder(assets.embedderBytes, assets.embedderModelName);
  const samples: number[] = [];
  const verified: number[] = [];
  const verificationAge: number[] = [];
  const lossesDuringVisibility: { reason: string; verificationAgeMs?: number }[] = [];
  let lastShown = 0;
  const gaps: number[] = [];
  const detect: number[] = [];
  const embed: number[] = [];
  let sharedTimer: ReturnType<typeof setInterval> | undefined;
  let visible = true;
  let requested = 0;
  let lostMs = 0;
  const warm: number[] = [];
  let group = false;
  let losses = 0;
  let matchNotes = 0;
  let unmatched = false;
  let first = 0;
  let acquired = 0;
  let count = 0;
  let last = 0;
  const enrollment = {
    model: embedder.model!,
    enrolledAt: new Date().toISOString(),
    version: 1 as const,
    dims: 128,
    vector: Array<number>(128).fill(0),
  };
  enrollment.vector[0] = 1;
  let enrolled = false;
  const runtime = createCameraIdentityRuntime({
    loadModels: async () => assets,
    loadOwnerProfile: async () => enrollment,
    createDetector: async () => {
      const fixture = createFaceDetector({
        backend: {
          detectForVideo() {
            return {
              faceLandmarks: visible
                ? group
                  ? [face(0.36), face(0.76), face(0.12)]
                  : [face(0.36)]
                : [],
            };
          },
        },
      });
      return {
        async detect(input) {
          const result = fixture.detect(input);
          const start = performance.now();
          await detector.detect(input);
          detect.push(performance.now() - start);
          count++;
          last = performance.now();
          return result;
        },
        follow: () => {},
        close: () => fixture.close(),
      };
    },
    createEmbedder: async () => ({
      model: embedder.model,
      normalize: embedder.normalize,
      concurrency: embedder.concurrency,
      async embed(tensor) {
        const start = performance.now();
        const value = await embedder.embed(tensor);
        embed.push(performance.now() - start);
        if (!enrolled) {
          enrollment.vector = l2Normalize(value);
          enrolled = true;
        }
        return unmatched ? value.map((n) => -n) : value;
      },
    }),
    looked: ({ capturedAtMs, faces }) => overlay.showFaces(capturedAtMs, faces),
    showTrack(o) {
      overlay.showOwner(o);
      if (!o.box) {
        if (visible && o.loss) lossesDuringVisibility.push(o.loss);
        if (!visible && requested) lostMs = performance.now() - requested;
        return;
      }
      if (visible && requested) {
        warm.push(performance.now() - requested);
        requested = 0;
      }
      if (lastShown) gaps.push(performance.now() - lastShown);
      lastShown = performance.now();
      if (o.state === "verified") verificationAge.push(performance.now() - o.verifiedAtMs!);
      const delay = performance.now() - o.capturedAtMs;
      samples.push(delay);
      if (o.state === "verified") verified.push(delay);
      if (!acquired) acquired = performance.now() - first;
    },
    sendIdentityHint: async ({ hint }) => {
      if (hint.kind === "lost") losses++;
      else if (hint.ownerFaceIndex !== undefined) matchNotes++;
      return { accepted: true };
    },
  });
  let encoded = 0;
  let errors = 0;
  const encoder = new VideoEncoder({ output: () => encoded++, error: () => errors++ });
  encoder.configure({
    codec: "vp8",
    width: video.videoWidth,
    height: video.videoHeight,
    bitrate: 1500000,
    framerate: fps,
    latencyMode: "realtime",
  });
  // A sender consumes the track independently of compositor frame callbacks, which
  // pause when Wayland hides the surface. Discard every encoded chunk immediately.
  const track = (video.srcObject as MediaStream).getVideoTracks()[0]!;
  const reader = readVideoTrack(track);
  const encoding = (async () => {
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      try {
        encoder.encode(frame);
      } finally {
        frame.close();
      }
    }
  })().catch(() => {
    errors++;
  });
  function stats() {
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
    return {
      fps,
      encoded,
      errors,
      totalVideoFrames,
      droppedVideoFrames,
      count,
      last,
      acquired,
      observations: samples.length,
      losses,
      matchNotes,
      visibility: document.visibilityState,
      verifications: verified.length,
      verificationAgeP95: p95(verificationAge),
      lossesDuringVisibility: [...lossesDuringVisibility],
      concurrency: embedder.concurrency,
      gapP95: p95(gaps),
      detectP95: p95(detect),
      embedP95: p95(embed),
      embeddings: embed.length,
      lostMs,
      warmP95: p95(warm),
      warmCount: warm.length,
      overlayP95: p95(samples),
      verifiedP95: p95(verified),
    };
  }
  return {
    stats,
    start() {
      first = performance.now();
      runtime.start({ video, track, cameraId: "synthetic" });
    },
    group() {
      group = true;
    },
    unmatched() {
      unmatched = true;
    },
    lose() {
      requested = performance.now();
      visible = false;
    },
    regain() {
      requested = performance.now();
      visible = true;
    },
    shared() {
      runtime.start({ video, cameraId: "synthetic", shared: true });
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d")!;
      let sequence = 0;
      sharedTimer = setInterval(() => {
        ctx.drawImage(video, 0, 0);
        runtime.decoded(canvas, ++sequence, Date.now());
      }, 1000 / fps);
    },
    async stop() {
      clearInterval(sharedTimer);
      runtime.stop();
      await reader.cancel();
      await encoding;
      await encoder.flush();
      encoder.close();
      detector.close?.();
      await embedder.close?.();
    },
  };
}
Object.assign(window, { adminExercise });
