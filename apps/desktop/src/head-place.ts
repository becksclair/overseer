/**
 * Where the face of a followed head is, from two sources that look at the same picture. A found face
 * is exact, but there is none with the back turned. The followed head is always there, but a hand
 * next to it can pull it along. So a face decides while there is one, and the change from one source
 * to the other never shows as a jump. An arm in front of a face pulls the head along as well, so the
 * place holds still after the face of someone who was not on the move disappears, until the head has
 * clearly gone somewhere else.
 */
import type { FaceBox } from "./face-detection.ts";

/** Middle and the logarithm of the size, so that differences can be added and faded. */
type Place = readonly [x: number, y: number, width: number, height: number];

/** How fast the difference between the sources fades. A face is hidden only briefly by a hand. */
const FADE_MS = { face: 250, head: 800 } as const;
/** How far a face may be from where it is expected, in faces, and how much its size may differ. */
const NEAR = 0.6;
const SIZE = Math.log(1.45);
/** How far the head has to go, in faces, before a covered face is taken to have moved. */
const HOLD = 0.55;
/** That distance shrinks, so nobody who turned away and drifts is left behind for long. */
const HOLD_FADE_MS = 4_000;
/** How long a covered head that cannot be found either still counts as covered. */
const BLIND_MS = 1_500;
/** On the move: this many faces per second, over this time. Swaying in a chair is slower. */
const MOVING = 1.2;
const MOVING_MS = 250;
/** Someone's speed over this time says whether they are out of the picture by now. */
const LEAVING_MS = 60;
/** An arm that arrives already pulls at the faces found in this time, so those do not count. */
const ARRIVING_MS = 120;
/** How fast a held place goes back to where it was before the arm. */
const SETTLE_MS = 100;
/** How much a head may grow without a face, at once and per second. More is a chest, not a head. */
const GROWN = Math.log(1.25);
const GROWING = 0.35;
/** How fast a size can change, per second. An arm that arrives leaves half a face, much faster. */
const RESIZE = 1.2;

const placeOf = ({ xMin, xMax, yMin, yMax }: FaceBox): Place => [
  (xMin + xMax) / 2,
  (yMin + yMax) / 2,
  Math.log(xMax - xMin),
  Math.log(yMax - yMin),
];
const boxOf = ([x, y, width, height]: Place): FaceBox => {
  const [w, h] = [Math.exp(width) / 2, Math.exp(height) / 2];
  return { xMin: x - w, xMax: x + w, yMin: y - h, yMax: y + h };
};
const plus = (a: Place, b: Place, share = 1) =>
  a.map((v, i) => v + share * b[i]!) as never as Place;
const NONE: Place = [0, 0, 0, 0];

/** The distance between two places, in faces. */
const between = (a: Place, b: Place) =>
  Math.hypot((a[0] - b[0]) / Math.exp(b[2]), (a[1] - b[1]) / Math.exp(b[3]));
const near = (face: Place, expected: Place) =>
  between(face, expected) < NEAR && Math.abs(face[3] - expected[3]) < SIZE;

function resized([x, y, ...size]: Place, last: Place, seconds: number): Place {
  const most = RESIZE * Math.max(0, seconds);
  const [width, height] = [2, 3].map(
    (i) => last[i]! + Math.min(most, Math.max(-most, size[i - 2]! - last[i]!)),
  ) as [number, number];
  return [x, y, width, height];
}

export function createHeadPlace(start: FaceBox, startMs: number) {
  let source: "face" | "head" = "face";
  let shown = placeOf(start);
  let head: Place | undefined;
  /** What the shown place still differs from its source. */
  let rest = NONE;
  let atMs = startMs;
  let recent: { place: Place; head?: Place; ms: number }[] = [{ place: shown, ms: startMs }];
  /** The size of the last whole face, and when it was gone. */
  let lost = { size: shown[3], ms: startMs };
  /** Out of sight. Without a face, it only comes back where it was. */
  let gone = false;
  /** Where the head was really seen, also while the place holds still. */
  let path: { place: Place; ms: number }[] = [{ place: shown, ms: startMs }];
  /** The follower had lost it in the picture before. */
  let broken = false;
  /** It went out of the picture. What is still there is a chest, until a face shows otherwise. */
  let left = false;
  /** Where the head was when the face got covered, for as long as the place holds still. */
  let held: { head: Place; place: Place; ms: number } | undefined;

  /** Whether someone who kept going like this has their face outside the picture now. */
  function hasLeft(ms: number) {
    const last = path.at(-1)!;
    const before = path.findLast((r) => last.ms - r.ms >= LEAVING_MS);
    if (!before || ms - last.ms > MOVING_MS) return false;
    if (between(last.place, before.place) < (MOVING * (last.ms - before.ms)) / 1000) return false;
    // An arm that arrives pulls at the last faces.
    if (held && between(last.place, held.place) < HOLD) return false;
    const share = (ms - last.ms) / (last.ms - before.ms);
    return [0, 1].some((i) => {
      const middle = last.place[i]! + (last.place[i]! - before.place[i]!) * share;
      return middle < 0 || middle > 1;
    });
  }

  /** Goes to where it should be, or back to where it was when it holds still. */
  function show(to: Place, ms: number) {
    const passed = ms - atMs;
    const wanted = held
      ? plus(shown, plus(held.place, shown, -1), 1 - Math.exp(-passed / SETTLE_MS))
      : to;
    shown = resized([wanted[0], wanted[1], to[2], to[3]], shown, passed / 1000);
    atMs = ms;
  }

  return {
    /**
     * `box` is null while nobody can see the head. `covered`: the place is held still, which says
     * nothing about where the head is now. `around` is where to look for the head next, if it is sure.
     */
    see(
      followed: FaceBox | null,
      faces: readonly { faceBox: FaceBox; sideOn: boolean }[],
      ms: number,
    ) {
      const next = followed ? placeOf(followed) : undefined;
      const [face, ...others] = faces
        .filter(({ sideOn }) => !sideOn)
        .map(({ faceBox }) => placeOf(faceBox))
        .filter(
          (found) =>
            left ||
            near(found, shown) ||
            (!!next && (near(found, next) || near(found, plus(next, rest)))),
        );
      const from = others.length ? undefined : face;
      rest = plus(NONE, rest, Math.exp(-(ms - atMs) / FADE_MS[source]));
      if (from && left) {
        // Who left can come back anywhere, so nothing from before counts.
        shown = from;
        rest = NONE;
        path = [];
        recent = [];
        held = undefined;
      } else if (from) {
        if (source === "head") rest = next ? plus(shown, from, -1) : NONE;
        held = undefined;
      } else if (source === "face") {
        const first = recent[0]!;
        const before = recent.findLast((r) => ms - r.ms >= ARRIVING_MS) ?? first;
        const moving =
          between(before.place, first.place) > (MOVING * (before.ms - first.ms)) / 1000;
        held = head && !moving ? { head, place: before.place, ms } : undefined;
        // The edge of the picture may have cut the last faces, so the biggest one is the whole one.
        lost = { size: Math.max(...recent.map((r) => r.place[3])), ms };
        // Position from now, so nothing jumps. Size from when neither was covered or cut off.
        const size = plus(before.head ? before.place : shown, before.head ?? head ?? shown, -1);
        rest = head ? [shown[0] - head[0], shown[1] - head[1], size[2], size[3]] : NONE;
      }
      source = from ? "face" : "head";
      head = next;

      if (held && !next && ms - held.ms >= BLIND_MS) held = undefined;
      if (held && next) {
        const allowed = HOLD * Math.exp((held.ms - ms) / HOLD_FADE_MS);
        // A head with a face in sight, turned away or not, is not a covered one.
        const inSight = faces.some(({ faceBox }) => between(placeOf(faceBox), next) < NEAR);
        if (inSight || between(next, held.head) > allowed) {
          held = undefined;
          rest = [shown[0] - next[0], shown[1] - next[1], rest[2], rest[3]];
        }
      }

      const found = from ?? next;
      const now = held?.place ?? (found && plus(found, rest));
      const largest = lost.size + GROWN + (GROWING * (ms - lost.ms)) / 1000;
      const lose = !from && (!next || (!held && now![3] > largest));
      left = !from && (left || ((lose || broken) && hasLeft(ms)));
      broken = lose;
      gone = !now || left || (lose && !held) || (gone && !from && !held && !near(now, shown));
      if (!now || gone) {
        atMs = ms;
        return { box: null, covered: false };
      }
      if (!held) {
        path = path.filter((r) => ms - r.ms <= MOVING_MS);
        path.push({ place: now, ms });
      }
      show(now, ms);
      recent = recent.filter((r) => ms - r.ms <= MOVING_MS + ARRIVING_MS);
      recent.push({ place: shown, head: next, ms });
      const box = boxOf(shown);
      return { box: found ? box : null, covered: !!held, around: from || held ? box : undefined };
    },
  };
}
