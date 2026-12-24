import type { OwnerFaceBox, OwnerTrackObservation } from "@overseer/camera-vision";

/** A tilted face fails its comparisons too. The camera goes on this long while the head is followed. */
const STEER_UNSURE_MS = 1_500;

export interface SightingReport {
  /** Where the camera may steer to. */
  box?: OwnerFaceBox;
  /** The owner's own head is in the picture, whether or not the camera may steer by it. */
  inSight: boolean;
}

/**
 * What the camera may steer by. It makes its own prediction, so it only gets places where the
 * owner was really seen, never where the mark is waiting for them.
 */
export function createSightings() {
  let unsure: { since: number; verifiedAtMs: number | undefined } | undefined;
  return (
    { state, box, capturedAtMs, verifiedAtMs, covered }: OwnerTrackObservation,
    following: boolean,
  ): SightingReport => {
    // Only a new match starts the time again.
    if (unsure?.verifiedAtMs !== verifiedAtMs) unsure = undefined;
    if (state === "unsure") unsure ??= { since: capturedAtMs, verifiedAtMs };
    if (covered) return { inSight: true };
    // Following never starts with a face like that.
    const goesOn =
      state === "unsure" && following && capturedAtMs - unsure!.since < STEER_UNSURE_MS;
    const seen = state === "verified" || state === "tracking" || goesOn;
    return {
      ...(seen && box ? { box } : {}),
      inSight: seen || state === "covered" || state === "unsure",
    };
  };
}
