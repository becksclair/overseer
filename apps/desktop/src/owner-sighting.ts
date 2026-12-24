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
  let unsureAt: number | undefined;
  return (
    { state, box, capturedAtMs }: OwnerTrackObservation,
    following: boolean,
  ): SightingReport => {
    if (state !== "unsure") unsureAt = undefined;
    else unsureAt ??= capturedAtMs;
    // Following never starts with a face like that.
    const unsure = following && unsureAt !== undefined && capturedAtMs - unsureAt < STEER_UNSURE_MS;
    const seen = state === "verified" || state === "tracking" || unsure;
    return {
      ...(seen && box ? { box } : {}),
      inSight: seen || state === "covered" || state === "unsure",
    };
  };
}
