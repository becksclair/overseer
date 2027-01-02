import {
  DEFAULT_OWNER_MATCH_THRESHOLD,
  DEFAULT_OWNER_MATCH_MARGIN,
  cosineSimilarity,
  warpFaceCrop112,
  type OwnerFaceBox,
} from "@overseer/camera-vision";
import { brighten, finderInput, FINDER_SIZE, readFaces } from "@overseer/camera-vision/face-finder";
import * as ort from "onnxruntime-web/wasm";
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm" with { type: "file" };
import { PNG } from "pngjs";
import yunet from "../../desktop/assets/face_detection_yunet_2023mar.onnx" with { type: "file" };

const load = async (path: string) =>
  ort.InferenceSession.create(await Bun.file(path).bytes(), { logSeverityLevel: 3 });
async function models(paths: string[]) {
  ort.env.logLevel = "error";
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = await Bun.file(wasm).arrayBuffer();
  const finder = await load(yunet);
  let sface: ort.InferenceSession | undefined;
  async function find(bytes: Buffer) {
    const { width, height, data } = PNG.sync.read(
      await new Bun.Image(bytes).resize(FINDER_SIZE, FINDER_SIZE, { fit: "inside" }).png().buffer(),
    );
    const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
    brighten(pixels);
    const input = new ort.Tensor("float32", finderInput(pixels, width, height), [
      1,
      3,
      FINDER_SIZE,
      FINDER_SIZE,
    ]);
    const output = await finder.run({ input });
    const { faces, faint } = readFaces(
      output as Record<string, { data: Float32Array }>,
      width,
      height,
      Infinity,
    );
    return { faces, faint, pixels, width, height };
  }
  async function identify(bytes: Buffer) {
    const { faces, faint, pixels, width, height } = await find(bytes);
    const vectors = [];
    for (const { transform, faceBox } of faces.toSorted(
      (a, b) => a.faceBox.xMin - b.faceBox.xMin,
    )) {
      if (!sface) {
        for (const path of paths)
          if (await Bun.file(path).exists()) {
            sface = await load(path);
            break;
          }
        if (!sface) throw new Error("SFace is missing on this computer.");
      }
      const crop = warpFaceCrop112(pixels, width, height, transform, { normalize: "raw" });
      const result = await sface.run({
        [sface.inputNames[0]!]: new ort.Tensor("float32", crop, [1, 3, 112, 112]),
      });
      vectors.push({
        vector: result[sface.outputNames[0]!]!.data as Float32Array,
        x: (faceBox.xMin + faceBox.xMax) / 2,
        y: (faceBox.yMin + faceBox.yMax) / 2,
      });
    }
    return { vectors, faint: faint.length };
  }
  return { find, identify };
}

let detector: ReturnType<typeof models> | undefined;

// Same subjects scored 0.87–0.99 after flipping, relighting and JPEG compression.
// Comparing one person's crop with the other's scored -0.02. Warn well before the lower same-person score.
const LIKENESS = 0.6;
type Faces = { vectors: { x: number; y: number; vector: Float32Array }[]; faint: number };
export function compareFaces(before: Faces, after: Faces) {
  const remaining = new Set(after.vectors);
  const scores = before.vectors.map((face) => {
    const distance = (other: typeof face) => Math.hypot(face.x - other.x, face.y - other.y);
    const nearest = Array.from(remaining).toSorted((a, b) => distance(a) - distance(b))[0];
    if (!nearest) return null;
    remaining.delete(nearest);
    return cosineSimilarity(face.vector, nearest.vector);
  });
  const warning =
    remaining.size > 0 || scores.includes(null)
      ? "The face count changed. Compare with the original."
      : scores.some((score) => score !== null && score < LIKENESS)
        ? "A face looks different. Check the change against the requested edit."
        : before.faint || after.faint
          ? "Some faint faces could not be checked."
          : undefined;
  return { scores, warning };
}
export async function checkFaces(before: Buffer, after: Buffer, paths: string[]) {
  try {
    const { identify: detect } = await (detector ??= models(paths));
    return compareFaces(await detect(before), await detect(after));
  } catch (error) {
    return {
      warning:
        "Face comparison unavailable. " +
        (error instanceof Error ? error.message : "Check the models."),
    };
  }
}

// Use the same threshold and separation as the camera. Only the left-to-right
// number leaves the comparison, never a face vector.
export function ownerNumber(faces: Faces, owner: readonly number[]) {
  const ranked = faces.vectors
    .map(({ vector }, i) => ({ number: i + 1, score: cosineSimilarity(vector, owner) }))
    .toSorted((a, b) => b.score - a.score);
  const best = ranked[0];
  return best &&
    best.score >= DEFAULT_OWNER_MATCH_THRESHOLD &&
    (!ranked[1] || best.score - ranked[1].score >= DEFAULT_OWNER_MATCH_MARGIN)
    ? best.number
    : null;
}

export async function locateOwner(bytes: Buffer, paths: string[], owner: readonly number[]) {
  const { identify } = await (detector ??= models(paths));
  const faces = await identify(bytes);
  return { faces: faces.vectors.length, owner: ownerNumber(faces, owner) };
}

export async function faceRegions(bytes: Buffer, paths: string[]): Promise<FaceRegion[]> {
  const { find } = await (detector ??= models(paths));
  const { faces } = await find(bytes);
  const ordered = faces.map((f) => f.faceBox).toSorted((a, b) => a.xMin - b.xMin);
  return ordered.map((face) => Object.assign(paddedFace(face, ordered), { box: face }));
}

type FaceRegion = ReturnType<typeof paddedFace> & { box?: OwnerFaceBox };

export function selectFaceRegions(ordered: FaceRegion[], which: "all" | number[]) {
  if (!ordered.length) throw new Error("No faces found for this edit. Try a rectangle or a mask.");
  return which === "all"
    ? ordered
    : [...new Set(which)].map((index) => {
        const face = ordered[index - 1];
        if (!face)
          throw new Error("Only " + ordered.length + " faces found, counting from the left.");
        return face;
      });
}

// A changed face can be intentional. A missing face is a failed regional edit,
// even when SFace isn't installed or another face appeared elsewhere.
export function checkFaceRegions(before: FaceRegion[], after: FaceRegion[]) {
  const missing = before.some(
    ({ left, top, width, height }) =>
      !after.some((face) => {
        const x = face.left + face.width / 2,
          y = face.top + face.height / 2;
        return x >= left && x <= left + width && y >= top && y <= top + height;
      }),
  );
  if (missing || after.length < before.length)
    throw new Error(
      "A face could no longer be detected after the edit. The original is unchanged.",
    );
}

// Put the seam beyond the jaw. Split the gap to the nearest neighbour, including an
// unselected person, so a second render cannot paint over the first face.
export function paddedFace(face: OwnerFaceBox, others: OwnerFaceBox[]) {
  const { xMin, yMin, xMax, yMax } = face;
  const dx = (xMax - xMin) / 4,
    dy = (yMax - yMin) / 4;
  let left = Math.max(0, xMin - dx),
    right = Math.min(1, xMax + dx);
  let top = Math.max(0, yMin - dy),
    bottom = Math.min(1, yMax + dy);
  for (const other of others) {
    if (other === face) continue;
    const overlapX = Math.min(xMax, other.xMax) - Math.max(xMin, other.xMin);
    const overlapY = Math.min(yMax, other.yMax) - Math.max(yMin, other.yMin);
    if (overlapX < overlapY) {
      if (other.xMin > xMin) right = Math.min(right, (xMax + other.xMin) / 2);
      else left = Math.max(left, (xMin + other.xMax) / 2);
    } else {
      if (other.yMin > yMin) bottom = Math.min(bottom, (yMax + other.yMin) / 2);
      else top = Math.max(top, (yMin + other.yMax) / 2);
    }
  }
  return { left, top, width: right - left, height: bottom - top };
}
