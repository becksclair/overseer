/**
 * Finds faces with YuNet from the OpenCV model zoo, the companion of the SFace model that compares
 * them. It also finds the small and turned faces of someone who stands back or looks away.
 */
import {
  boundingBoxIou,
  computeSimilarityTransform112,
  type Affine2D,
  type Point2,
} from "./owner-face-gate.ts";
import type { OwnerFaceBox as FaceBox } from "./owner-identity.ts";

/** The model takes a square of this size. The picture fills its top left corner. */
export const FINDER_SIZE = 640;
const MIN_SCORE = 0.7;
/** In a dark picture, a face from this score on is worth a stop of a camera that turns past it. */
const FAINT_SCORE = 0.5;
const MAX_OVERLAP = 0.3;
/** How far the nose may be from the middle of the eyes, in eye distances, before a face is side-on. */
const SIDE_ON = 0.5;

export interface FoundFace {
  faceBox: FaceBox;
  transform: Affine2D;
  /** Turned so far that the comparison says little about who it is. */
  sideOn: boolean;
}

type Outputs = Record<string, { data: ArrayLike<number> } | undefined>;

/** Mean brightness, of 255. Up to the first a picture gets all of the lift, from the second on none. */
const DARK = { full: 40, none: 60 };
const LIFT = 0.6;

/** Brightens a dark picture in place, or leaves it alone. Tells whether it was dark. */
export function brighten(rgba: Uint8ClampedArray | Uint8Array) {
  let sum = 0;
  let count = 0;
  // Every 16th pixel is enough for the mean.
  for (let i = 1; i < rgba.length; i += 64) {
    sum += rgba[i]!;
    count++;
  }
  const dark = Math.min(1, (DARK.none - sum / count) / (DARK.none - DARK.full));
  if (!(dark > 0)) return false;
  const power = 1 + (LIFT - 1) * dark;
  const lifted = Uint8Array.from({ length: 256 }, (_, v) => Math.round(255 * (v / 255) ** power));
  for (let i = 0; i < rgba.length; i += 4)
    for (let channel = i; channel < i + 3; channel++) rgba[channel] = lifted[rgba[channel]!]!;
  return true;
}

/** Blue, green and red planes with values from 0 to 255. */
export function finderInput(rgba: Uint8ClampedArray, width: number, height: number) {
  const plane = FINDER_SIZE * FINDER_SIZE;
  const input = new Float32Array(3 * plane);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      const to = y * FINDER_SIZE + x;
      input[to] = rgba[from + 2]!;
      input[to + plane] = rgba[from + 1]!;
      input[to + 2 * plane] = rgba[from]!;
    }
  return input;
}

/** The faces in a picture of this size, largest first, and faces that are too faint to compare. */
export function readFaces(outputs: Outputs, width: number, height: number, limit: number) {
  const found: { score: number; box: FaceBox; points: Point2[] }[] = [];
  for (const step of [8, 16, 32]) {
    const [sure, there, boxes, points] = ["cls", "obj", "bbox", "kps"].map((name) => {
      const output = outputs[`${name}_${step}`];
      if (!output) throw new Error("Unexpected face finder output");
      return output.data;
    }) as [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>];
    const columns = FINDER_SIZE / step;
    for (let i = 0; i < columns * columns; i++) {
      const score = Math.sqrt(Math.max(0, sure[i]!) * Math.max(0, there[i]!));
      if (!(score >= FAINT_SCORE)) continue;
      const column = i % columns;
      const row = Math.floor(i / columns);
      const x = (column + boxes[4 * i]!) * step;
      const y = (row + boxes[4 * i + 1]!) * step;
      const w = Math.exp(boxes[4 * i + 2]!) * step;
      const h = Math.exp(boxes[4 * i + 3]!) * step;
      const box = {
        xMin: Math.max(0, (x - w / 2) / width),
        yMin: Math.max(0, (y - h / 2) / height),
        xMax: Math.min(1, (x + w / 2) / width),
        yMax: Math.min(1, (y + h / 2) / height),
      };
      if (!(box.xMin < box.xMax && box.yMin < box.yMax)) continue;
      found.push({
        score,
        box,
        points: [0, 1, 2, 3, 4].map((n) => ({
          x: (column + points[10 * i + 2 * n]!) * step,
          y: (row + points[10 * i + 2 * n + 1]!) * step,
        })),
      });
    }
  }
  const kept: typeof found = [];
  for (const face of found.toSorted((a, b) => b.score - a.score))
    if (kept.length < limit && kept.every(({ box }) => boundingBoxIou(box, face.box) < MAX_OVERLAP))
      kept.push(face);
  const area = ({ box }: (typeof found)[number]) => (box.xMax - box.xMin) * (box.yMax - box.yMin);
  const faces = kept
    .filter(({ score }) => score >= MIN_SCORE)
    .toSorted((a, b) => area(b) - area(a))
    .map(({ box, points }): FoundFace => {
      const [one, other, nose] = points as [Point2, Point2, Point2];
      const eyes = Math.hypot(other.x - one.x, other.y - one.y);
      return {
        faceBox: box,
        transform: computeSimilarityTransform112(points),
        sideOn: !(Math.abs(nose.x - (one.x + other.x) / 2) < SIDE_ON * eyes),
      };
    });
  return { faces, faint: kept.filter(({ score }) => score < MIN_SCORE).map(({ box }) => box) };
}
