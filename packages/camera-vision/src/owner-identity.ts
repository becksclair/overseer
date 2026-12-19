/**
 * Owner-identity contract and privacy-safe multi-person hinting.
 *
 * The wire shapes below are relocated from `@overseer/camera-affect` without changing any field
 * names, types, or semantics. Owner embeddings stay in memory/disk on the local device; hints
 * carry only coarse left/center/right placement and never include embeddings, landmarks, or
 * guesses about other people in frame.
 */
import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import type { SceneMs } from "./contract.ts";

/** Result of the local opt-in owner-only face gate. */
export type OwnerGateStatus =
  | "disabled"
  | "unenrolled"
  | "matched"
  | "non_owner"
  | "no_face"
  | "occluded";

export interface OwnerGateResult {
  status: OwnerGateStatus;
  /** Cosine similarity against the locally enrolled owner vector, in [-1, 1], when evaluated. */
  similarity?: number;
  faceCount: number;
  /** Index of the matched owner face among detected faces, if matched. */
  ownerFaceIndex?: number;
}

/**
 * Locally enrolled owner face reference vector.
 * Stored only on local disk with 0600 permissions when opted in; never logged or sent to any cloud service.
 */
export interface OwnerEmbedding {
  version: 1;
  model: string;
  dims: number;
  /** L2-normalized embedding vector. */
  vector: readonly number[];
  enrolledAt: string;
}

/** Axis-aligned face bounding box in normalized [0, 1] frame coordinates. */
export interface OwnerFaceBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export type OwnerFaceLabel = "left" | "center" | "right";

/** Coarse, log-safe hint for locating Bex among multiple people in frame. */
export interface OwnerIdentityHint {
  faceCount: number;
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  label?: OwnerFaceLabel;
  atMs: SceneMs;
}

export interface OwnerIdentityInput {
  faceCount: number;
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  atMs: SceneMs;
  locale?: VoiceLocale;
}

/** Hint plus a ready-to-inject silent context note in the selected locale. */
export interface OwnerIdentityNote extends OwnerIdentityHint {
  note: string;
}

interface OwnerIdentityPromptCatalog {
  readonly located: (faceCount: number, label: OwnerFaceLabel) => string;
  readonly matchedNoPosition: (faceCount: number) => string;
  readonly unidentified: (faceCount: number) => string;
}

const OWNER_IDENTITY_PROMPTS_BY_LOCALE = defineLocaleCatalog<OwnerIdentityPromptCatalog>({
  en: {
    located: (faceCount, label) =>
      `There are ${faceCount} people in frame. The user (Bex) is the person ${label === "center" ? "in the center" : `on the ${label}`}. Use silently to keep track of who is speaking; never announce recognition or mention cameras.`,
    matchedNoPosition: (faceCount) =>
      `There are ${faceCount} people in frame. The user (Bex) is among them, but their position in frame is unknown. Use silently; never announce recognition or mention cameras.`,
    unidentified: (faceCount) =>
      `There are ${faceCount} people in frame. It is not clear which person is the user (Bex); do not guess.`,
  },
  "es-ES": {
    located: (faceCount, label) =>
      `Hay ${faceCount} personas en el encuadre. La usuaria (Bex) es la persona ${label === "center" ? "del centro" : label === "left" ? "de la izquierda" : "de la derecha"}. Úsalo en silencio para saber quién habla; nunca anuncies que la reconociste ni menciones cámaras.`,
    matchedNoPosition: (faceCount) =>
      `Hay ${faceCount} personas en el encuadre. La usuaria (Bex) está entre ellas, pero no se sabe su posición en el encuadre. Úsalo en silencio; nunca anuncies que la reconociste ni menciones cámaras.`,
    unidentified: (faceCount) =>
      `Hay ${faceCount} personas en el encuadre. No está claro cuál es la usuaria (Bex); no adivines.`,
  },
});

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function isValidFaceBox(box: OwnerFaceBox | undefined): box is OwnerFaceBox {
  return (
    box !== undefined &&
    Number.isFinite(box.xMin) &&
    Number.isFinite(box.xMax) &&
    Number.isFinite(box.yMin) &&
    Number.isFinite(box.yMax)
  );
}

/** Derives left/center/right from a normalized box center x, or `undefined` if the box is unusable. */
export function ownerFaceLabelFromBox(box: OwnerFaceBox | undefined): OwnerFaceLabel | undefined {
  if (!isValidFaceBox(box)) return undefined;
  const xMin = clamp01(Math.min(box.xMin, box.xMax));
  const xMax = clamp01(Math.max(box.xMin, box.xMax));
  const centerX = (xMin + xMax) / 2;
  if (centerX < 0.38) return "left";
  if (centerX > 0.62) return "right";
  return "center";
}

/**
 * Builds a coarse owner-identity hint and localized silent context note.
 *
 * Returns `null` for zero or one face (and for invalid/negative counts) so single-person scenes
 * stay completely idle. Never includes embeddings, landmarks, or traits of other people.
 */
export function buildOwnerIdentityHint(input: OwnerIdentityInput): OwnerIdentityNote | null {
  if (!Number.isFinite(input.faceCount) || input.faceCount < 2) return null;
  const faceCount = Math.max(0, Math.trunc(input.faceCount));
  if (faceCount < 2) return null;

  const ownerFaceIndex =
    input.ownerFaceIndex !== undefined &&
    Number.isFinite(input.ownerFaceIndex) &&
    input.ownerFaceIndex >= 0 &&
    input.ownerFaceIndex < faceCount
      ? Math.trunc(input.ownerFaceIndex)
      : undefined;
  const ownerBox =
    ownerFaceIndex !== undefined && isValidFaceBox(input.ownerBox)
      ? {
          xMin: clamp01(Math.min(input.ownerBox.xMin, input.ownerBox.xMax)),
          yMin: clamp01(Math.min(input.ownerBox.yMin, input.ownerBox.yMax)),
          xMax: clamp01(Math.max(input.ownerBox.xMin, input.ownerBox.xMax)),
          yMax: clamp01(Math.max(input.ownerBox.yMin, input.ownerBox.yMax)),
        }
      : undefined;
  const label =
    ownerFaceIndex !== undefined && ownerBox !== undefined
      ? ownerFaceLabelFromBox(ownerBox)
      : undefined;

  const prompts = forLocale(OWNER_IDENTITY_PROMPTS_BY_LOCALE, input.locale);
  const note =
    label !== undefined
      ? prompts.located(faceCount, label)
      : ownerFaceIndex !== undefined
        ? prompts.matchedNoPosition(faceCount)
        : prompts.unidentified(faceCount);

  return {
    faceCount,
    ...(ownerFaceIndex !== undefined ? { ownerFaceIndex } : {}),
    ...(ownerBox !== undefined ? { ownerBox } : {}),
    ...(label !== undefined ? { label } : {}),
    atMs: input.atMs,
    note,
  };
}
