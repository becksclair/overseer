/**
 * Follows one head from picture to picture by its looks, with ViTTrack from the OpenCV model zoo.
 * It keeps hold of someone who turns their back, where no face can be found.
 */
import type { FaceBox } from "./face-detection.ts";

/** What the head looks like, and the wider area to look for it in, as squares of this size. */
export const LOOKS_SIZE = 128;
export const SEARCH_SIZE = 256;
const LOOKS_AREA = 2;
const SEARCH_AREA = 4;
const CELLS = 16;
/** Someone moving fast still scores 0.36. A place they left scores under 0.2. */
export const SAME_HEAD = 0.3;
const MEAN = [0.485, 0.456, 0.406] as const;
const DEVIATION = [0.229, 0.224, 0.225] as const;

/** In pixels, from the top left corner. */
export interface HeadBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Picture {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

type Outputs = Record<string, { data: ArrayLike<number> } | undefined>;

const DRIFT = 0.1;

/** Near the last place is likelier than far from it. */
const nearness = Array.from(
  { length: CELLS },
  (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * (i + 1)) / (CELLS + 1))),
);

function area(box: HeadBox, factor: number) {
  const side = Math.sqrt(box.width * box.height) * factor;
  return { x: box.x + (box.width - side) / 2, y: box.y + (box.height - side) / 2, side };
}

/** The head with its hair, around a face. */
export function headAround(face: FaceBox, { width, height }: Picture): HeadBox {
  const w = (face.xMax - face.xMin) * width;
  const h = (face.yMax - face.yMin) * height;
  const side = 1.5 * Math.max(w, h);
  return {
    x: ((face.xMin + face.xMax) / 2) * width - side / 2,
    y: ((face.yMin + face.yMax) / 2) * height - 0.1 * h - side / 2,
    width: side,
    height: side,
  };
}

/** Where the face is on a head, seen from any side. Measured against the boxes of the face finder. */
export function faceOn(
  head: HeadBox,
  { width, height }: { width: number; height: number },
): FaceBox {
  const x = head.x + head.width / 2;
  const y = head.y + 0.58 * head.height;
  return {
    xMin: (x - 0.34 * head.width) / width,
    xMax: (x + 0.34 * head.width) / width,
    yMin: (y - 0.32 * head.height) / height,
    yMax: (y + 0.32 * head.height) / height,
  };
}

/** The head that has its face here. */
export function headWith(
  face: FaceBox,
  { width, height }: { width: number; height: number },
): HeadBox {
  const w = ((face.xMax - face.xMin) * width) / 0.68;
  const h = ((face.yMax - face.yMin) * height) / 0.64;
  return {
    x: ((face.xMin + face.xMax) / 2) * width - w / 2,
    y: ((face.yMin + face.yMax) / 2) * height - 0.58 * h,
    width: w,
    height: h,
  };
}

function cut({ rgba, width, height }: Picture, box: HeadBox, factor: number, size: number) {
  const { x, y, side } = area(box, factor);
  const plane = size * size;
  const input = new Float32Array(3 * plane);
  const step = side / size;
  for (let row = 0; row < size; row++) {
    const fromY = y + (row + 0.5) * step - 0.5;
    const top = Math.floor(fromY);
    const down = fromY - top;
    for (let column = 0; column < size; column++) {
      const fromX = x + (column + 0.5) * step - 0.5;
      const left = Math.floor(fromX);
      const right = fromX - left;
      const to = row * size + column;
      // Outside the picture is black.
      const inside = left >= 0 && top >= 0 && left + 1 < width && top + 1 < height;
      const at = (top * width + left) * 4;
      for (let color = 0; color < 3; color++) {
        let value = 0;
        if (inside) {
          const a = rgba[at + color]!;
          const b = rgba[at + 4 + color]!;
          const c = rgba[at + 4 * width + color]!;
          const d = rgba[at + 4 * width + 4 + color]!;
          value = (a + (b - a) * right) * (1 - down) + (c + (d - c) * right) * down;
        }
        input[to + color * plane] = (value / 255 - MEAN[color]!) / DEVIATION[color]!;
      }
    }
  }
  return input;
}

export const looksInput = (picture: Picture, head: HeadBox) =>
  cut(picture, head, LOOKS_AREA, LOOKS_SIZE);

export const searchInput = (picture: Picture, last: HeadBox) =>
  cut(picture, last, SEARCH_AREA, SEARCH_SIZE);

/**
 * The place to search around next. Searching right around every answer makes the next one swing
 * back, so the place only drifts after a small move. A real move takes it along at once.
 */
export function searchAround(last: HeadBox, head: HeadBox): HeadBox {
  const size = Math.sqrt(last.width * last.height);
  const x = head.x + head.width / 2 - last.x - last.width / 2;
  const y = head.y + head.height / 2 - last.y - last.height / 2;
  const share = Math.min(1, DRIFT + Math.hypot(x, y) / (0.5 * size));
  const width = last.width + (head.width - last.width) * share;
  const height = last.height + (head.height - last.height) * share;
  return {
    x: last.x + last.width / 2 + x * share - width / 2,
    y: last.y + last.height / 2 + y * share - height / 2,
    width,
    height,
  };
}

/** Where the head went, and how much it looks like it from 0 to 1. */
export function readHead(outputs: Outputs, last: HeadBox): { head: HeadBox; score: number } {
  const [sure, sizes, offsets] = ["output1", "output2", "output3"].map((name) => {
    const output = outputs[name];
    if (!output) throw new Error("Unexpected head follower output");
    return output.data;
  }) as [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>];
  const cells = CELLS * CELLS;
  let best = 0;
  let score = -Infinity;
  for (let i = 0; i < cells; i++) {
    const here = sure[i]! * nearness[Math.floor(i / CELLS)]! * nearness[i % CELLS]!;
    if (here > score) [best, score] = [i, here];
  }
  const { x, y, side } = area(last, SEARCH_AREA);
  const width = sizes[best]! * side;
  const height = sizes[best + cells]! * side;
  return {
    score,
    head: {
      x: x + ((best % CELLS) + offsets[best]!) * (side / CELLS) - width / 2,
      y: y + (Math.floor(best / CELLS) + offsets[best + cells]!) * (side / CELLS) - height / 2,
      width,
      height,
    },
  };
}
