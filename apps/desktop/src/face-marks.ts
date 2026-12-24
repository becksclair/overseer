import type { OwnerFaceBox, OwnerTrackObservation } from "@overseer/camera-vision";

/** Without a picture that shows it for this long, a mark goes. The same limit as for the owner. */
export const FACE_GONE_MS = 250;

interface SeenFace {
  id: number;
  box: OwnerFaceBox;
  atMs: number;
  /** The second picture in a row shows it, so a single mistake of the face finder stays unmarked. */
  sure: boolean;
}

/** How far apart two faces are, in sizes of the first. */
function distance(a: OwnerFaceBox, b: OwnerFaceBox) {
  const x = (b.xMin + b.xMax - a.xMin - a.xMax) / 2 / (a.xMax - a.xMin);
  const y = (b.yMin + b.yMax - a.yMin - a.yMax) / 2 / (a.yMax - a.yMin);
  return Math.hypot(x, y);
}
/** As far as a face gets between two pictures when the camera turns. */
const SAME_FACE = 1.5;
const ON_OWNER = 0.6;

/** A faint face in line with somebody is mostly their body. */
function inLine(faint: OwnerFaceBox, of: OwnerFaceBox) {
  const middle = (of.xMin + of.xMax) / 2;
  return faint.xMin < middle && middle < faint.xMax;
}

/** Tells which faces get a neutral mark: everybody who does not have the owner's mark. */
export function createFaceMarks() {
  let seen: SeenFace[] = [];
  let pictureAtMs = -Infinity;
  let owner: { id?: number; box: OwnerFaceBox } | undefined;
  let ids = 0;

  /** A comparison ends after newer pictures came in. Then the face that has the mark keeps it. */
  function placeOwner(samePicture: boolean) {
    if (!owner || (!samePicture && seen.some(({ id }) => id === owner!.id))) return;
    const { box } = owner;
    const [nearest] = seen.toSorted((a, b) => distance(box, a.box) - distance(box, b.box));
    if (nearest && distance(box, nearest.box) < (samePicture ? ON_OWNER : SAME_FACE))
      owner = { box, id: nearest.id };
    else owner = { box };
  }

  return {
    look(capturedAtMs: number, found: readonly OwnerFaceBox[], faint: readonly OwnerFaceBox[]) {
      pictureAtMs = capturedAtMs;
      const people = owner ? [...found, owner.box] : found;
      const faces = [...found, ...faint.filter((box) => !people.some((of) => inLine(box, of)))];
      const before = seen.filter(({ atMs }) => {
        const age = capturedAtMs - atMs;
        return age >= 0 && age < FACE_GONE_MS;
      });
      const pairs = faces
        .flatMap((box, face) => before.map((old) => ({ face, old, far: distance(old.box, box) })))
        .filter(({ far }) => far < SAME_FACE)
        .toSorted((a, b) => a.far - b.far);
      const matched = new Map<number, SeenFace>();
      const taken = new Set<SeenFace>();
      for (const { face, old } of pairs)
        if (!matched.has(face) && !taken.has(old)) {
          matched.set(face, old);
          taken.add(old);
        }
      seen = [
        ...faces.map((box, face) => {
          const old = matched.get(face);
          return { id: old?.id ?? ++ids, box, atMs: capturedAtMs, sure: !!old };
        }),
        // One that was missed keeps its mark, unless it may be the new one after a fast turn. The
        // owner's mark goes on by itself, and nothing may stay behind it.
        ...before.filter(
          (old) =>
            !taken.has(old) && old.sure && old.id !== owner?.id && matched.size === faces.length,
        ),
      ];
    },
    own({ box, capturedAtMs }: Pick<OwnerTrackObservation, "box" | "capturedAtMs">) {
      owner = box && { ...owner, box };
      placeOwner(capturedAtMs === pictureAtMs);
    },
    clear() {
      seen = [];
      owner = undefined;
    },
    marks: (): readonly SeenFace[] => seen.filter(({ id, sure }) => sure && id !== owner?.id),
  };
}
