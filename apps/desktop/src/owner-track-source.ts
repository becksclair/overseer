import { OWNER_FRAME_TTL_MS } from "@overseer/camera-vision";

type TrackProcessor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<VideoFrame>;
};

/** Electron provides a main-thread processor. The compositor can stop presenting hidden windows. */
export function readVideoTrack(track: MediaStreamTrack) {
  const Processor = (
    window as Window &
      typeof globalThis & {
        MediaStreamTrackProcessor: TrackProcessor;
      }
  ).MediaStreamTrackProcessor;
  return new Processor({ track, maxBufferSize: 1 }).readable.getReader();
}

/** The frame is borrowed synchronously. A slow matcher must not queue input or retain the track. */
export async function consumeOwnerFrames(
  reader: ReadableStreamDefaultReader<VideoFrame>,
  now: () => number,
  consume: (frame: VideoFrame, capturedAtMs: number) => void,
  invalidate: () => void,
) {
  let offset = Infinity;
  let previous = -Infinity;
  try {
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      try {
        const sampled = now();
        const timestamp = frame.timestamp / 1000;
        if (!Number.isFinite(timestamp) || timestamp <= previous) continue;
        previous = timestamp;
        // A media track can use a stream-relative microsecond clock. Keep the shortest
        // observed offset so a renderer stall cannot make a queued frame new again.
        offset = Math.min(offset, sampled - timestamp);
        const capturedAtMs = Math.min(sampled, timestamp + offset);
        if (sampled - capturedAtMs >= OWNER_FRAME_TTL_MS) invalidate();
        else consume(frame, capturedAtMs);
      } finally {
        frame.close();
      }
    }
  } finally {
    invalidate();
    reader.releaseLock();
  }
}
