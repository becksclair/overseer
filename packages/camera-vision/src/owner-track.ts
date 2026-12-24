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
/** The mark waits this long for a head that is covered or out of the picture, */
const OUT_OF_SIGHT_MS = 3_000;
/** and this long when the pictures stall. */
const STALL_MS = 1_000;
/** A followed head keeps the mark this long with the back turned, */
const NO_FACE_MS = 10_000;
/** and this long while its face is turned too far to compare. */
const NO_MATCH_MS = 60_000;
/**
 * Nobody can take the place of a head that is followed from picture to picture, so its face is
 * compared less often. After anything unusual the normal interval is back.
 */
const FOLLOWED_INTERVAL_MS = 2_000;
/** Comparisons of a followed head that fail in a row, about half a second apart. */
const FAILED_CHECKS = 5;
/** One that was out of sight is compared this much more often. The first looks often show half a face. */
const RETURNED_PACE = 3;
/**
 * Who has the mark already keeps it with an ordinary match. To get it, a face has to match better,
 * or someone else could get it when the owner is not there to match better still.
 */
const START_SIMILARITY = 0.5;

export interface OwnerFrame {
  generation: number;
  sequence: number;
  capturedAtMs: number;
  atMs: number;
  boxes: readonly OwnerFaceBox[];
  /**
   * Where the face of the head from `headToFollow` is now, also with its back turned. Null while it
   * is out of sight, absent when nothing is followed.
   */
  head?: OwnerFaceBox | null;
  /** Something hides the face. `head` is where it was before that. */
  covered?: boolean;
  /** Where to show that head. Who it is, and whether it is still the same one, goes by `head`. */
  mark?: OwnerFaceBox;
}

export interface OwnerTrackObservation extends Omit<
  OwnerFrame,
  "boxes" | "head" | "covered" | "mark"
> {
  /**
   * Only `verified` and `tracking` say where the owner is now. `covered`: the same head, but `box`
   * is where the face was before something hid it. `unsure`: the same head, but its face no longer
   * matches. `missing`: the head is out of sight, or somebody is there who has not matched yet.
   */
  state: "verified" | "tracking" | "covered" | "unsure" | "missing" | "ambiguous" | "lost";
  trackId: number;
  box?: OwnerFaceBox;
  verifiedAtMs?: number;
  /** The last match that was good enough to give someone the mark. Later ones may be weaker. */
  strongAtMs?: number;
  /** Something hides the owner's face now, whatever the state says. */
  covered?: boolean;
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

/** A found face belongs to a followed head when their middles are close. */
function sameHead(face: OwnerFaceBox, head: OwnerFaceBox) {
  const x = (face.xMin + face.xMax - head.xMin - head.xMax) / 2 / (head.xMax - head.xMin);
  const y = (face.yMin + face.yMax - head.yMin - head.yMax) / 2 / (head.yMax - head.yMin);
  return Math.hypot(x, y) < 0.6;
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
  const old = previous.boxes[index];
  if (!old) return -1;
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
  let target:
    | {
        /** Absent while a followed head shows no face. */
        index?: number;
        verifiedAtMs: number;
        head?: {
          box: OwnerFaceBox;
          /** Where it is shown. */
          mark: OwnerFaceBox;
          /** When it was last surely in sight. */
          seenAtMs: number;
          faceAtMs: number;
          /** Comparisons that failed since the last match. */
          failed: number;
          /** When it or its face was last back in sight, jumped or changed size at once. */
          brokenAtMs: number;
          /** When somebody was seen there again. Until a comparison matches, that can be anyone. */
          returnedAtMs?: number;
        };
      }
    | undefined;
  let trackId = 0;
  let strongAtMs: number | undefined;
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
      ...(target
        ? {
            box: target.head?.mark ?? frame.boxes[target.index!],
            verifiedAtMs: target.verifiedAtMs,
            ...(frame.covered ? { covered: true } : {}),
            ...(strongAtMs === undefined ? {} : { strongAtMs }),
          }
        : {}),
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
    strongAtMs = undefined;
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

  /** How old the last picture may get. A followed head survives a short stall. */
  const patience = () => (target?.head ? STALL_MS : OWNER_FRAME_TTL_MS);

  function fresh(frame: OwnerFrame, limit = patience()) {
    const age = ports.now() - frame.capturedAtMs;
    return age >= 0 && age < limit;
  }

  function expireAfter(frame: OwnerFrame) {
    clearTimeout(expiry);
    expiry = setTimeout(
      () => clear(frame, "staleFrame"),
      Math.max(0, frame.capturedAtMs + patience() - ports.now()),
    );
  }

  /** Someone alone in the picture is followed by their looks. Says whether the head is still theirs. */
  function followHead(frame: OwnerFrame, previous: OwnerFrame | undefined) {
    if (!target || frame.head === undefined || previous?.generation !== frame.generation)
      return false;
    const last = target.head;
    if (!last && target.index !== 0) return false;
    const box = frame.head ?? last?.box ?? previous.boxes[0];
    if (!box || !frame.boxes.every((face) => sameHead(face, box))) return false;
    // Hair can look like several faces.
    const face = frame.boxes.length === 1 ? frame.boxes[0] : undefined;

    const now = frame.capturedAtMs;
    const seen = !!frame.head || !!face;
    const seenAtMs = last?.seenAtMs ?? previous.capturedAtMs;
    // After a break, however short, it has to be about where and as big as the owner was.
    const unbroken = !!frame.head && seenAtMs === previous.capturedAtMs;
    const before = last?.box ?? previous.boxes[0]!;
    const near = seen && boundingBoxIou(before, frame.head ?? face!) >= threshold;
    const returned = seen && (now - seenAtMs > OWNER_FRAME_TTL_MS || (!unbroken && !near));
    // The size of `head` is smoothed. Two faces in a row show a sudden change as it is, and one
    // that is back after a picture without it can be anyone's.
    const [old, ...others] = previous.boxes;
    const alike = !face || (!!old && !others.length && boundingBoxIou(old, face) >= threshold);
    const returnedAtMs = last?.returnedAtMs ?? (returned ? now : undefined);
    const head = {
      box: frame.head ?? face ?? box,
      mark: (frame.head && (frame.mark ?? frame.head)) ?? face ?? last?.mark ?? box,
      seenAtMs: seen && returnedAtMs === undefined ? now : seenAtMs,
      faceAtMs: face ? now : (last?.faceAtMs ?? now),
      failed: last && last.returnedAtMs === returnedAtMs ? last.failed : 0,
      brokenAtMs: unbroken && near && alike ? (last?.brokenAtMs ?? -Infinity) : now,
      ...(returnedAtMs === undefined ? {} : { returnedAtMs }),
    };
    if (
      now - head.seenAtMs > OUT_OF_SIGHT_MS ||
      now - head.faceAtMs > NO_FACE_MS ||
      now - target.verifiedAtMs > NO_MATCH_MS
    )
      return false;
    target = { verifiedAtMs: target.verifiedAtMs, head, ...(face ? { index: 0 } : {}) };
    return true;
  }

  function followedState(frame: OwnerFrame, verified = false) {
    const head = target?.head;
    if (head && (head.returnedAtMs !== undefined || head.seenAtMs < frame.capturedAtMs))
      return "missing";
    // An arm that goes past fails a comparison or two.
    if (head && head.failed > 2) return "unsure";
    if (frame.covered) return "covered";
    return verified ? "verified" : "tracking";
  }

  /** The comparison did not match. Says whether a followed head survives that. */
  function doubt(sideOn: boolean) {
    const head = target?.head;
    if (!head) return false;
    return sideOn || ++head.failed < FAILED_CHECKS;
  }

  function publish(
    frame: OwnerFrame,
    index: number | undefined,
    verifiedAtMs: number,
    verified: boolean,
  ) {
    if (!target) trackId++;
    target = {
      verifiedAtMs,
      ...(index === undefined ? {} : { index }),
      ...(target?.head ? { head: target.head } : {}),
    };
    show(frame, followedState(frame, verified));
    expireAfter(frame);
    if ((verifying && !verified) || index === undefined || (target.head && attempt)) return null;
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
      if (attempt && !target?.head && !sameVerificationScene(attempt.source, frame, threshold))
        attempt = undefined;
      const earlier = previousSample;
      const previous = latest;
      previousSample = previous;
      latest = frame;
      const valid = frame.boxes.every(
        (b) =>
          b.xMin >= 0 &&
          b.yMin >= 0 &&
          b.xMax <= 1 &&
          b.yMax <= 1 &&
          b.xMin < b.xMax &&
          b.yMin < b.yMax,
      );
      const followed = fresh(frame) && valid && followHead(frame, previous);
      if (followed && target!.index === undefined) {
        show(frame, followedState(frame));
        expireAfter(frame);
        return false;
      }
      if (!fresh(frame) || !valid || !frame.boxes.length) {
        clear(frame, fresh(frame) ? "noDetection" : "staleFrame");
        verifying = undefined;
        latest = { ...frame, boxes: [] };
        return false;
      }
      if (verifying && previous && !followed) {
        if (previous.generation !== frame.generation || frame.capturedAtMs < previous.capturedAtMs)
          verifying = undefined;
        else
          verifying.indices = verifying.indices.map((i) =>
            i < 0 ? -1 : associate(earlier, previous, i, frame, threshold),
          );
      }
      if (target && previous && !followed) {
        const index =
          previous.generation === frame.generation &&
          frame.capturedAtMs >= previous.capturedAtMs &&
          target.head?.returnedAtMs === undefined
            ? associate(earlier, previous, target.index ?? -1, frame, threshold)
            : -1;
        if (index < 0) clear(frame, "association");
        else target = { index, verifiedAtMs: target.verifiedAtMs };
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
    /** `soon`: somebody waits for a fresh match. */
    needsVerification(frame: OwnerFrame, soon = false) {
      if (target) {
        const { head } = target;
        if (head?.returnedAtMs !== undefined)
          return !attempt || frame.capturedAtMs - attempt.atMs >= interval / RETURNED_PACE;
        const lead = Math.min(GROUP_GAP_MS, interval / 3);
        if (head && attempt) return frame.capturedAtMs - attempt.atMs >= interval - lead;
        const calm = head && !soon && head.brokenAtMs <= target.verifiedAtMs;
        return (
          frame.capturedAtMs - target.verifiedAtMs >=
          (calm ? FOLLOWED_INTERVAL_MS : interval) - lead
        );
      }
      return !attempt || frame.capturedAtMs - attempt.atMs >= interval;
    },
    track(frame: OwnerFrame) {
      if (stopped || latest !== frame || !target) return null;
      if (
        !fresh(frame) ||
        (!target.head && frame.capturedAtMs - target.verifiedAtMs >= interval + OWNER_FRAME_TTL_MS)
      ) {
        clear(frame, fresh(frame) ? "renewalDue" : "staleFrame");
        return null;
      }
      return publish(frame, target.index, target.verifiedAtMs, false);
    },
    /**
     * `sideOn`: the face was turned too far for the comparison to mean anything. Without a
     * `similarity` every match can start the mark.
     */
    verified(source: OwnerFrame, index: number | undefined, sideOn = false, similarity = 1) {
      if (stopped || !latest || (latest !== source && verifying?.source !== source)) return null;
      const frame = latest;
      if (verifying?.source === source) {
        // The head was followed all the way from the compared picture to this one.
        if (index !== undefined && !target?.head) index = verifying.indices[index];
        verifying = undefined;
      }
      const marked = target?.head
        ? target.head.returnedAtMs === undefined
        : target?.index === index;
      if (index !== undefined && !marked && similarity < START_SIMILARITY) {
        index = undefined;
        // It may well be the owner. The next look can tell.
        sideOn = true;
      }
      if (!fresh(source, OWNER_FRAME_TTL_MS)) {
        if (attempt?.source === source) {
          if (attempt.renewal) attempt = undefined;
          else attempt.atMs = ports.now();
        }
        // The comparison took too long. That says nothing about who it is.
        if (fresh(frame) && doubt(true)) return null;
        clear(frame, "staleVerification", source);
        return null;
      }
      if (!fresh(frame)) {
        clear(frame, "staleFrame", source);
        return null;
      }
      if (index !== undefined && target?.head) {
        attempt = undefined;
        const { returnedAtMs, ...head } = target.head;
        // That picture was from before somebody came back.
        if (returnedAtMs !== undefined && source.capturedAtMs < returnedAtMs) return null;
        const inSight = frame.head || target.index !== undefined;
        const seenAtMs = Math.max(head.seenAtMs, (inSight ? frame : source).capturedAtMs);
        target.head = { ...head, failed: 0, seenAtMs };
        if (similarity >= START_SIMILARITY) strongAtMs = source.capturedAtMs;
        return publish(frame, target.index, source.capturedAtMs, true);
      }
      if (index === undefined || !frame.boxes[index] || overlaps(frame.boxes, index)) {
        if (index === undefined && doubt(sideOn)) {
          show(frame, followedState(frame));
          return null;
        }
        const wasVisible = !!target;
        clear(frame, "association");
        if (!wasVisible && frame.boxes.length > 1 && wanted !== "lost")
          return report({ faceCount: frame.boxes.length, atMs: frame.atMs });
        return null;
      }
      attempt = undefined;
      if (target && target.index !== index) clear(frame, "association");
      if (similarity >= START_SIMILARITY) strongAtMs = source.capturedAtMs;
      return publish(frame, index, source.capturedAtMs, true);
    },
    /**
     * What to follow by its looks from this picture on: a face to start with, null to stop, or
     * nothing when it goes on as it was.
     */
    headToFollow(frame: OwnerFrame): OwnerFaceBox | null | undefined {
      if (latest?.generation !== frame.generation || latest.sequence !== frame.sequence)
        return undefined;
      if (!target) return frame.head === undefined ? undefined : null;
      if (frame.head || frame.boxes.length !== 1 || target.index !== 0) return undefined;
      if (target.head?.returnedAtMs !== undefined) return undefined;
      return frame.boxes[0];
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
