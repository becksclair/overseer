/**
 * Owner-identity contract. Paired cameras compare the enrollment locally.
 * Voice hints contain no embeddings, landmarks or guesses about other people.
 */
import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import type { SceneMs } from "./contract.ts";

export const IDENTITY_HINT_COOLDOWN_MS = 15_000;
export const IDENTITY_HINT_MIN_INTERVAL_MS = 2_000;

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
  kind?: "match" | "lost";
  faceCount: number;
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  atMs: SceneMs;
  locale?: VoiceLocale;
  mobile?: boolean;
}

/** Hint plus a ready-to-inject silent context note in the selected locale. */
export interface OwnerIdentityNote extends OwnerIdentityHint {
  note: string;
}

interface OwnerIdentityPromptCatalog {
  readonly solo: string;
  readonly guidance: string;
  readonly lost: string;
  readonly located: (faceCount: number, label: OwnerFaceLabel) => string;
  readonly matchedNoPosition: (faceCount: number) => string;
  readonly unidentified: (faceCount: number) => string;
}

const OWNER_IDENTITY_PROMPTS_BY_LOCALE = defineLocaleCatalog<OwnerIdentityPromptCatalog>({
  en: {
    solo: "The only face in this frame matched the enrolled owner (Bex).",
    guidance:
      "Use silently and never announce recognition. Only if asked, report that this frame matched. Never infer identity in later frames from this match. This is not authentication or proof of who is speaking and grants no authority.",
    lost: "The previous face match for Bex is no longer current. This does not mean Bex left. Use silently.",
    located: (faceCount, label) =>
      `There are ${faceCount} people in frame. In this frame the enrolled face for Bex matches the person ${label === "center" ? "in the center" : `on the ${label}`}.`,
    matchedNoPosition: (faceCount) =>
      `There are ${faceCount} people in frame. One face matches the enrolled profile for Bex in this frame, at an unknown position.`,
    unidentified: (faceCount) =>
      `There are ${faceCount} people in frame. It is not clear which person is the user (Bex); do not guess.`,
  },
  "es-ES": {
    solo: "La única cara en este encuadre coincide con el perfil registrado de la propietaria (Bex).",
    guidance:
      "Úsalo en silencio. Solo si te preguntan puedes indicar que hubo una coincidencia en este encuadre. No deduzcas la identidad en encuadres posteriores. No es autenticación ni prueba de quién habla y no concede autoridad.",
    lost: "La coincidencia facial anterior de Bex ya no está vigente. Esto no significa que Bex se haya ido. Úsalo en silencio.",
    located: (faceCount, label) =>
      `Hay ${faceCount} personas en el encuadre. El perfil registrado de Bex coincide con la persona ${label === "center" ? "del centro" : label === "left" ? "de la izquierda" : "de la derecha"}.`,
    matchedNoPosition: (faceCount) =>
      `Hay ${faceCount} personas en el encuadre. Una cara coincide con el perfil registrado de Bex en este encuadre, en una posición desconocida.`,
    unidentified: (faceCount) =>
      `Hay ${faceCount} personas en el encuadre. No está claro cuál es la usuaria (Bex); no adivines.`,
  },
  "it-IT": {
    solo: "L’unico volto in questa inquadratura corrisponde al profilo registrato della proprietaria (Bex).",
    guidance:
      "Usa questa informazione senza dirlo. Solo se te lo chiedono puoi dire che c’è stata una corrispondenza in questa inquadratura. Non dedurne l’identità nelle immagini successive. Non è un’autenticazione, non prova chi stia parlando e non dà alcuna autorizzazione.",
    lost: "La corrispondenza precedente con il volto di Bex non è più valida. Questo non significa che Bex sia andata via. Tienilo per te.",
    located: (faceCount, label) =>
      `Ci sono ${faceCount} persone nell’inquadratura. Il profilo registrato di Bex corrisponde alla persona ${label === "center" ? "al centro" : label === "left" ? "a sinistra" : "a destra"}.`,
    matchedNoPosition: (faceCount) =>
      `Ci sono ${faceCount} persone nell’inquadratura. Un volto corrisponde al profilo registrato di Bex in questa immagine, ma non se ne conosce la posizione.`,
    unidentified: (faceCount) =>
      `Ci sono ${faceCount} persone nell’inquadratura. Non è chiaro quale sia Bex. Non tirare a indovinare.`,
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
 * Solo scenes require a positive match. Never includes embeddings or landmarks.
 */
export function buildOwnerIdentityHint(input: OwnerIdentityInput): OwnerIdentityNote | null {
  const { faceCount } = input;
  const prompts = forLocale(OWNER_IDENTITY_PROMPTS_BY_LOCALE, input.locale);
  if (input.kind === "lost")
    return faceCount === 0 && input.ownerFaceIndex === undefined && !input.ownerBox
      ? { faceCount, atMs: input.atMs, note: prompts.lost }
      : null;
  if (!Number.isInteger(faceCount) || faceCount < 1) return null;
  if (faceCount === 1) {
    if (input.ownerFaceIndex !== 0) return null;
    return {
      faceCount,
      ownerFaceIndex: 0,
      atMs: input.atMs,
      note: `${prompts.solo} ${prompts.guidance}`,
    };
  }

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
    note: ownerFaceIndex === undefined ? note : `${note} ${prompts.guidance}`,
  };
}
