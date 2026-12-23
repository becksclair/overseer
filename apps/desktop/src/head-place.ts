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
/**
 * How fast the mark goes to a face that turned away. The box around such a face jitters, so it only
 * shifts the mark and says nothing about where the head is.
 */
const TURNED_MS = 250;
/**
 * How long that face may be missing, and how far away it may be back. Any other can be anyone's, so
 * it takes whole faces for as long to start again. A turned one looks whole in a single picture.
 */
const LINK_MS = 250;
const LINK = 0.3;
/** How far it goes sideways, in faces. A neck is below the face, somebody else is next to it. */
const SIDEWAYS = 0.25;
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
const near = (face: Place, expected: Place, most = NEAR) =>
  between(face, expected) < most && Math.abs(face[3] - expected[3]) < SIZE;

/** Never past it: the followed head may get to the face by itself. */
const towards = (from: number, to: number, share: number) =>
  Math.min(Math.max(to, 0), Math.max(Math.min(to, 0), from + share * (to - from)));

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
  /** How far below the followed head the face is. A place that held still never changes it. */
  let offset = 0;
  /** How far the mark is from the shown place, towards the face. */
  let shift: readonly [x: number, y: number] = [0, 0];
  /** The last face that goes back, picture by picture, to whole faces of this head since `from`. */
  let linked: { face: Place; ms: number; from: number } | undefined = {
    face: shown,
    ms: startMs,
    from: -Infinity,
  };
  let atMs = startMs;
  let recent: { place: Place; head?: Place; ms: number }[] = [{ place: shown, ms: startMs }];
  /** The size of the last whole face, and when it was gone. */
  let lost = { size: shown[3], ms: startMs };
  /** Out of sight. Without a face, it only comes back where it was. */
  let gone = false;
  /**
   * It went out over the top. What the follower holds on to then is a chest, until a face shows.
   * Nothing like that stays behind at the other edges, where a hand can pull the follower out.
   */
  let left = false;
  /** Where the head was when the face got covered, for as long as the place holds still. */
  let held: { head: Place; place: Place; ms: number } | undefined;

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
     * `mark` is only for the mark and the camera: the followed head can hold on to a neck, and the
     * face that turned away shows where it should be. One that just turns up moves nothing.
     */
    see(
      followed: FaceBox | null,
      faces: readonly { faceBox: FaceBox; sideOn: boolean }[],
      ms: number,
    ) {
      let next = followed ? placeOf(followed) : undefined;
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
      const fade = Math.exp(-(ms - atMs) / FADE_MS[source]);
      rest = plus(NONE, rest, fade);
      offset *= fade;
      if (from && left) {
        // They can come back anywhere, so nothing from before counts, nor what is still followed.
        next = undefined;
        shown = from;
        rest = NONE;
        recent = [];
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
        offset = rest[1];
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
      left = !from && (left || (!held && !!next && next[1] + offset < 0));
      const [only, ...more] = faces;
      const seen = only && !more.length ? placeOf(only.faceBox) : undefined;
      if (linked && (more.length || ms - linked.ms > LINK_MS)) linked = undefined;
      const sure = !!linked && linked.ms - linked.from >= LINK_MS;
      if (seen && linked && near(seen, linked.face, LINK) && (from || sure))
        linked = { face: seen, ms, from: sure ? -Infinity : linked.from };
      else if (seen && !sure) linked = from ? { face: seen, ms, from: ms } : undefined;
      const passed = ms - atMs;
      gone = !now || left || (!from && !held && (now[3] > largest || (gone && !near(now, shown))));
      if (!now || gone) {
        atMs = ms;
        return { box: null, covered: false };
      }
      show(now, ms);
      recent = recent.filter((r) => ms - r.ms <= MOVING_MS + ARRIVING_MS);
      recent.push({ place: shown, head: next, ms });

      if (seen && sure && linked?.face === seen && !held && near(seen, shown)) {
        const most = SIDEWAYS * Math.exp(shown[2]);
        const share = 1 - Math.exp(-passed / TURNED_MS);
        shift = [
          towards(shift[0], Math.min(most, Math.max(-most, seen[0] - shown[0])), share),
          towards(shift[1], seen[1] - shown[1], share),
        ];
      } else if (!held) {
        const kept = Math.exp(-passed / FADE_MS.head);
        shift = [shift[0] * kept, shift[1] * kept];
      }

      const box = boxOf(shown);
      return {
        box: found ? box : null,
        covered: !!held,
        around: from || held ? box : undefined,
        mark: boxOf([shown[0] + shift[0], shown[1] + shift[1], shown[2], shown[3]]),
      };
    },
  };
}
