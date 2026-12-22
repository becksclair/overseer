import {
  boundingBoxIou,
  DEFAULT_OWNER_TRACKING_IOU_THRESHOLD,
  DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
} from "./owner-face-gate.ts";
import {
  ownerFaceLabelFromBox,
  IDENTITY_HINT_MIN_INTERVAL_MS,
  IDENTITY_HINT_COOLDOWN_MS,
  type OwnerFaceBox,
  type OwnerIdentityInput,
} from "./owner-identity.ts";

export const OWNER_FRAME_TTL_MS = 250;
// Two 15 Hz localizations plus one 30 fps capture interval for sampling jitter.
const GROUP_GAP_MS = (2 * 1000) / 15 + 1000 / 30;

export interface OwnerFrame {
  generation: number;
  sequence: number;
  capturedAtMs: number;
  atMs: number;
  boxes: readonly OwnerFaceBox[];
}

export interface OwnerTrackObservation extends Omit<OwnerFrame, "boxes"> {
  state: "verified" | "tracking" | "ambiguous" | "lost";
  trackId: number;
  box?: OwnerFaceBox;
  verifiedAtMs?: number;
  loss?: {
    reason:
      | "association"
      | "staleFrame"
      | "staleVerification"
      | "renewalDue"
      | "noDetection"
      | "invalidated";
    verificationAgeMs?: number;
  };
}

export type OwnerEvidence = Omit<OwnerIdentityInput, "locale" | "mobile">;

interface TrackPorts {
  now(): number;
  show(observation: OwnerTrackObservation): void;
  send(hint: OwnerEvidence): Promise<boolean>;
  reverifyIntervalMs?: number;
  trackingIouThreshold?: number;
  hintCooldownMs?: number;
  minHintIntervalMs?: number;
}

function overlaps(boxes: readonly OwnerFaceBox[], index: number) {
  return boxes.some((other, i) => i !== index && boundingBoxIou(boxes[index]!, other) > 0);
}

function sameVerificationScene(old: OwnerFrame, current: OwnerFrame, threshold: number) {
  const covered = (a: OwnerFrame, b: OwnerFrame) =>
    a.boxes.every((box, i) =>
      b.boxes.some(
        (candidate, j) =>
          boundingBoxIou(box, candidate) >= threshold &&
          overlaps(a.boxes, i) === overlaps(b.boxes, j),
      ),
    );
  return (
    current.boxes.length > 0 &&
    old.generation === current.generation &&
    old.boxes.length === current.boxes.length &&
    covered(old, current) &&
    covered(current, old)
  );
}

function hasMotionHistory(prior: OwnerFrame | undefined, current: OwnerFrame): prior is OwnerFrame {
  return (
    !!prior &&
    prior.generation === current.generation &&
    prior.boxes.length === current.boxes.length &&
    current.capturedAtMs > prior.capturedAtMs &&
    current.capturedAtMs - prior.capturedAtMs <= GROUP_GAP_MS
  );
}

function associate(
  earlier: OwnerFrame | undefined,
  previous: OwnerFrame,
  index: number,
  frame: OwnerFrame,
  threshold: number,
) {
  if (
    previous.boxes.length !== frame.boxes.length ||
    (frame.boxes.length > 1 && frame.capturedAtMs - previous.capturedAtMs > GROUP_GAP_MS) ||
    frame.capturedAtMs - previous.capturedAtMs >= OWNER_FRAME_TTL_MS
  )
    return -1;
  const old = previous.boxes[index]!;
  const next = frame.boxes.findIndex((box) => boundingBoxIou(old, box) >= threshold);
  if (
    next < 0 ||
    overlaps(frame.boxes, next) ||
    frame.boxes.some((box, i) => i !== next && boundingBoxIou(old, box) > 0) ||
    previous.boxes.some((box, i) => i !== index && boundingBoxIou(frame.boxes[next]!, box) > 0)
  )
    return -1;
  if (frame.boxes.length > 1) {
    if (!hasMotionHistory(earlier, previous)) return -1;
    const origins = earlier.boxes.filter((box) => boundingBoxIou(box, old) >= threshold);
    if (origins.length !== 1) return -1;
    const start = origins[0]!;
    const scale =
      (frame.capturedAtMs - previous.capturedAtMs) / (previous.capturedAtMs - earlier.capturedAtMs);
    const dx = ((old.xMin + old.xMax - (start.xMin + start.xMax)) * scale) / 2;
    const dy = ((old.yMin + old.yMax - (start.yMin + start.yMax)) * scale) / 2;
    const predicted = {
      xMin: old.xMin + dx,
      xMax: old.xMax + dx,
      yMin: old.yMin + dy,
      yMax: old.yMax + dy,
    };
    const score = boundingBoxIou(predicted, frame.boxes[next]!);
    if (frame.boxes.some((box, i) => i !== next && boundingBoxIou(predicted, box) > score))
      return -1;
  }
  return next;
}

/** One per camera. Localization, verification and note delivery have independent lifetimes. */
export function createOwnerTracker(ports: TrackPorts) {
  let latest: OwnerFrame | undefined;
  let previousSample: OwnerFrame | undefined;
  let attempt: { source: OwnerFrame; atMs: number; renewal: boolean } | undefined;
  let verifying: { source: OwnerFrame; indices: number[] } | undefined;
  let target: { index: number; verifiedAtMs: number } | undefined;
  let trackId = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let revision = 0;
  let lastKey = "";
  let lastSent = -Infinity;
  let retryAfter = -Infinity;
  let sending = false;
  let wanted = "";
  let lastAt = -1;
  const interval = ports.reverifyIntervalMs ?? DEFAULT_OWNER_REVERIFY_INTERVAL_MS;
  const threshold = ports.trackingIouThreshold ?? DEFAULT_OWNER_TRACKING_IOU_THRESHOLD;

  function report(hint: OwnerEvidence): Promise<OwnerEvidence | null> {
    const key =
      hint.kind === "lost"
        ? "lost"
        : hint.ownerFaceIndex === undefined
          ? "unknown:" + hint.faceCount
          : "match:" +
            hint.faceCount +
            ":" +
            (hint.faceCount === 1 ? "solo" : ownerFaceLabelFromBox(hint.ownerBox));
    const transition =
      (key === "lost" ||
        wanted === "lost" ||
        key.startsWith("match:") !== wanted.startsWith("match:")) &&
      key !== wanted;
    if (sending && !transition) return Promise.resolve(null);
    const sentAt = ports.now();
    const elapsed = sentAt - lastSent;
    if (
      key !== "lost" &&
      !transition &&
      (sentAt < retryAfter ||
        elapsed < (ports.minHintIntervalMs ?? IDENTITY_HINT_MIN_INTERVAL_MS) ||
        (key === lastKey && elapsed < (ports.hintCooldownMs ?? IDENTITY_HINT_COOLDOWN_MS)))
    )
      return Promise.resolve(null);
    wanted = key;
    clearTimeout(retry);
    const token = ++revision;
    sending = true;
    lastAt = Math.max(lastAt + 1, Math.round(hint.atMs));
    const wire = { ...hint, atMs: lastAt };
    return ports
      .send(wire)
      .catch(() => false)
      .then((ok) => {
        if (stopped || token !== revision) return null;
        sending = false;
        if (ok) {
          retryAfter = -Infinity;
          lastKey = key;
          lastSent = sentAt;
          return wire;
        }
        retryAfter = ports.now() + 250;
        // A stalled camera cannot supply another frame to retry its loss.
        if (key === "lost")
          retry = setTimeout(() => {
            if (!stopped && token === revision) void report(wire);
          }, 1000);
        return null;
      });
  }

  function show(
    frame: OwnerFrame,
    state: OwnerTrackObservation["state"],
    loss?: OwnerTrackObservation["loss"],
  ) {
    const { generation, sequence, capturedAtMs, atMs } = frame;
    ports.show({
      generation,
      sequence,
      capturedAtMs,
      atMs,
      trackId,
      state,
      ...(loss ? { loss } : {}),
      ...(target ? { box: frame.boxes[target.index], verifiedAtMs: target.verifiedAtMs } : {}),
    });
  }

  function clear(
    frame: OwnerFrame,
    reason: NonNullable<OwnerTrackObservation["loss"]>["reason"] = "invalidated",
    source = verifying?.source,
  ) {
    const state = reason === "association" ? "ambiguous" : "lost";
    clearTimeout(expiry);
    const wasVisible = !!target;
    target = undefined;
    if (wasVisible) {
      show(frame, state, {
        reason,
        ...(source ? { verificationAgeMs: ports.now() - source.capturedAtMs } : {}),
      });
      void report({
        kind: "lost",
        faceCount: 0,
        atMs: Math.max(0, frame.atMs - (state === "ambiguous" ? 1 : 0)),
      });
    }
  }

  function fresh(frame: OwnerFrame) {
    const age = ports.now() - frame.capturedAtMs;
    return age >= 0 && age < OWNER_FRAME_TTL_MS;
  }

  function publish(frame: OwnerFrame, index: number, verifiedAtMs: number, verified: boolean) {
    if (!target) trackId++;
    target = { index, verifiedAtMs };
    show(frame, verified ? "verified" : "tracking");
    clearTimeout(expiry);
    expiry = setTimeout(
      () => clear(frame, "staleFrame"),
      Math.max(0, frame.capturedAtMs + OWNER_FRAME_TTL_MS - ports.now()),
    );
    if (verifying && !verified) return null;
    return report({
      faceCount: frame.boxes.length,
      ownerFaceIndex: index,
      ownerBox: frame.boxes[index],
      atMs: frame.atMs,
    });
  }

  return {
    /** Call on every detection, including empty frames and while inference is busy. */
    locate(frame: OwnerFrame) {
      if (
        stopped ||
        (latest &&
          (frame.generation < latest.generation ||
            (frame.generation === latest.generation && frame.sequence <= latest.sequence)))
      )
        return false;
      if (attempt && !sameVerificationScene(attempt.source, frame, threshold)) attempt = undefined;
      const earlier = previousSample;
      const previous = latest;
      previousSample = previous;
      latest = frame;
      if (
        !fresh(frame) ||
        !frame.boxes.length ||
        frame.boxes.some(
          (b) =>
            !(
              b.xMin >= 0 &&
              b.yMin >= 0 &&
              b.xMax <= 1 &&
              b.yMax <= 1 &&
              b.xMin < b.xMax &&
              b.yMin < b.yMax
            ),
        )
      ) {
        clear(frame, fresh(frame) ? "noDetection" : "staleFrame");
        verifying = undefined;
        latest = { ...frame, boxes: [] };
        return false;
      }
      if (verifying && previous) {
        if (previous.generation !== frame.generation || frame.capturedAtMs < previous.capturedAtMs)
          verifying = undefined;
        else
          verifying.indices = verifying.indices.map((i) =>
            i < 0 ? -1 : associate(earlier, previous, i, frame, threshold),
          );
      }
      if (target && previous) {
        const index =
          previous.generation === frame.generation && frame.capturedAtMs >= previous.capturedAtMs
            ? associate(earlier, previous, target.index, frame, threshold)
            : -1;
        if (index < 0) clear(frame, "association");
        else target.index = index;
      }
      return true;
    },
    /** A group needs an earlier observation to distinguish a crossing from a stationary box. */
    readyForTracking(frame: OwnerFrame) {
      return (
        latest === frame && (frame.boxes.length === 1 || hasMotionHistory(previousSample, frame))
      );
    },
    beginVerification(frame: OwnerFrame) {
      attempt = { source: frame, atMs: frame.capturedAtMs, renewal: !!target };
      verifying = {
        source: frame,
        indices: frame.boxes.map((_, i) => (overlaps(frame.boxes, i) ? -1 : i)),
      };
    },
    needsVerification(frame: OwnerFrame) {
      if (target) {
        const lead = Math.min(GROUP_GAP_MS, interval / 3);
        return frame.capturedAtMs - target.verifiedAtMs >= interval - lead;
      }
      return !attempt || frame.capturedAtMs - attempt.atMs >= interval;
    },
    track(frame: OwnerFrame) {
      if (stopped || latest !== frame || !target) return null;
      if (
        !fresh(frame) ||
        frame.capturedAtMs - target.verifiedAtMs >= interval + OWNER_FRAME_TTL_MS
      ) {
        clear(frame, fresh(frame) ? "renewalDue" : "staleFrame");
        return null;
      }
      return publish(frame, target.index, target.verifiedAtMs, false);
    },
    verified(source: OwnerFrame, index: number | undefined) {
      if (stopped || !latest || (latest !== source && verifying?.source !== source)) return null;
      const frame = latest;
      if (verifying?.source === source) {
        if (index !== undefined) index = verifying.indices[index];
        verifying = undefined;
      }
      if (!fresh(source)) {
        if (attempt?.source === source) {
          if (attempt.renewal) attempt = undefined;
          else attempt.atMs = ports.now();
        }
        clear(frame, "staleVerification", source);
        return null;
      }
      if (!fresh(frame)) {
        clear(frame, "staleFrame", source);
        return null;
      }
      if (index === undefined || !frame.boxes[index] || overlaps(frame.boxes, index)) {
        const wasVisible = !!target;
        clear(frame, "association");
        if (!wasVisible && frame.boxes.length > 1 && wanted !== "lost")
          return report({ faceCount: frame.boxes.length, atMs: frame.atMs });
        return null;
      }
      attempt = undefined;
      if (target && target.index !== index) clear(frame, "association");
      return publish(frame, index, source.capturedAtMs, true);
    },
    unlocated(hint: OwnerEvidence) {
      if (stopped) return null;
      return report(hint);
    },
    invalidate() {
      if (latest) clear(latest);
      verifying = undefined;
      latest = undefined;
      previousSample = undefined;
      attempt = undefined;
    },
    stop() {
      if (latest) clear(latest);
      stopped = true;
      clearTimeout(retry);
      clearTimeout(expiry);
    },
  };
}
