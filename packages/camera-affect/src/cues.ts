/**
 * Layer 5 cue formatting, standing instructions, and privacy scrubbing markers.
 *
 * Rules:
 * - Feed observable, tentative, non-clinical cues (never diagnoses, scores, or facial metrics).
 * - Never narrate voice prosody back to GPT-Live (it already hears raw audio natively).
 * - Never let Kate announce mood detection or cite facial/acoustic measurements.
 */
import {
  SUPPORTED_VOICE_LOCALES,
  defineLocaleCatalog,
  forLocale,
  type VoiceLocale,
} from "@overseer/protocol";
import type {
  AffectDecision,
  AffectTriggerSnapshot,
  ContradictionFlag,
  PerceivedState,
} from "./contract.ts";

export interface AffectVoicePromptCatalog {
  readonly noteHeader: string;
  readonly standingInstruction: string;
  readonly attuneGuidance: Readonly<Partial<Record<PerceivedState, string>>>;
  readonly softInquireDefaults: Readonly<{
    tired: string;
    frustrated: string;
    default: string;
  }>;
  readonly contradictionHints: Readonly<
    Partial<
      Record<
        Extract<ContradictionFlag, "verbal_fine_visual_slump" | "smiling_while_venting">,
        string
      >
    >
  >;
  readonly softInquireTail: string;
  readonly directInquireDefault: string;
  readonly directInquireTail: string;
}

export const AFFECT_VOICE_PROMPTS_BY_LOCALE = defineLocaleCatalog<AffectVoicePromptCatalog>({
  en: {
    noteHeader:
      "Subtle visual attention note from the camera (tentative, observable only; never mention camera tracking, mood detection, or facial metrics):",
    standingInstruction:
      "Camera attention cues are active for this call. Treat any visual attention cue as a tentative, everyday observation—the way a friend across the table notices tired eyes or a quiet slump—never as a certainty or a clinical label. Never announce mood detection, never mention watching her face, and never cite facial, blink, gaze, or voice metrics. Shift warmth, pacing, and humor naturally. On a soft cue, wait for natural space in your next reply rather than interrupting. On an urgent distress check-in, check in warmly and simply like a person.",
    attuneGuidance: {
      tired:
        "She looks a bit worn out right now. Keep your pacing unhurried, warm, and easy, and skip high-energy riffing unless she brings it.",
      frustrated:
        "She looks tense and worn thin. Stay steady, sharp, and concrete; ease off teasing until things loosen up.",
      sad: "She looks low and quiet. Be gentle, warm, and unhurried; hold back jokes unless she leads there.",
      distressed: "She looks visibly shaken. Drop all banter and be calm, close, and gentle.",
      amused:
        "She looks genuinely amused and light right now. Feel free to match the warmth and playful energy.",
      focused:
        "She looks settled and focused. Keep things crisp and easy without breaking her flow.",
      relaxed: "She looks relaxed and at ease. Keep your natural warm, easygoing rhythm.",
    },
    softInquireDefaults: {
      tired: "eyes look heavy and blinks have slowed down lately",
      frustrated: "brow has stayed tense and shoulders look tight",
      default: "looks quieter and more weighed down than a couple of minutes ago",
    },
    contradictionHints: {
      verbal_fine_visual_slump:
        "She said she's fine, though she still looks weighed down—keep it light and give her room.",
      smiling_while_venting: "She smiled through it while venting, so read the room gently.",
    },
    softInquireTail:
      "Only weave a light, natural check-in into your next reply if space opens up; do not force it.",
    directInquireDefault:
      "she looks visibly upset and may be crying or holding her head in her hands",
    directInquireTail:
      'Check in warmly and gently right now in a brief, human line—like "Hey... what\'s going on?"—without mentioning cameras, faces, or mood detection.',
  },
  "es-ES": {
    noteHeader:
      "Nota sutil de atención visual desde la cámara (tentativa, solo observable; nunca menciones el seguimiento de cámara, la detección de ánimo ni métricas faciales):",
    standingInstruction:
      "Las señales de atención visual de la cámara están activas durante esta llamada. Trata cualquier señal visual como una observación cotidiana y tentativa—como la que hace alguien sentado enfrente cuando nota unos ojos cansados o una postura caída—, nunca como una certeza ni como una etiqueta clínica. Nunca anuncies detección de ánimo, nunca menciones que estás mirando su cara y nunca cites métricas faciales, de parpadeo, mirada ni voz. Ajusta con naturalidad la calidez, el ritmo y el humor. Ante una señal suave, espera a que se abra un hueco natural en tu próxima respuesta en lugar de interrumpir. Ante una comprobación urgente de malestar, pregunta con calidez y sencillez, como lo haría una persona.",
    attuneGuidance: {
      tired:
        "Se la ve un poco agotada ahora mismo. Mantén un ritmo tranquilo, cálido y sencillo, y evita bromas de mucha energía salvo que ella las proponga.",
      frustrated:
        "Se la ve tensa y con poco margen. Mantente serena, clara y concreta; suaviza las bromas hasta que el ambiente se relaje.",
      sad: "Se la ve baja y callada. Sé amable, cálida y sin prisas; guarda los chistes salvo que ella vaya por ahí.",
      distressed:
        "Se la ve claramente afectada. Deja de lado las bromas y mantente tranquila, cercana y amable.",
      amused:
        "Se la ve de verdad divertida y ligera ahora mismo. Puedes acompañar esa calidez y ese tono juguetón.",
      focused:
        "Se la ve centrada y atenta. Mantén las respuestas ágiles y fáciles sin cortarle el ritmo.",
      relaxed: "Se la ve relajada y a gusto. Mantén tu ritmo cálido y natural de siempre.",
    },
    softInquireDefaults: {
      tired: "se le ven los ojos pesados y los parpadeos se han ralentizado últimamente",
      frustrated: "el ceño lleva un rato tenso y los hombros se ven cargados",
      default: "se la ve más callada y con más peso encima que hace un par de minutos",
    },
    contradictionHints: {
      verbal_fine_visual_slump:
        "Ha dicho que está bien, aunque sigue teniéndolo encima; tómalo con calma y dale espacio.",
      smiling_while_venting:
        "Ha sonreído mientras lo soltaba, así que lee el ambiente con suavidad.",
    },
    softInquireTail:
      "Solo si se abre un hueco natural, integra una comprobación ligera y natural en tu próxima respuesta; no la fuerces.",
    directInquireDefault:
      "se la ve claramente afectada y puede que esté llorando o con la cabeza entre las manos",
    directInquireTail:
      'Comprueba con calidez y suavidad cómo está ahora mismo, en una frase breve y humana—como "Oye… ¿qué pasa?"—sin mencionar cámaras, caras ni detección de ánimo.',
  },
});

/** Delimiter used around camera affect notes so `diagnostic-sanitize.ts` can scrub echoed prompts. */
export const AFFECT_NOTE_START = "<<<affect";
export const AFFECT_NOTE_END = "affect>>>";

/** English defaults kept exported for backward compatibility. */
export const AFFECT_NOTE_HEADER = forLocale(AFFECT_VOICE_PROMPTS_BY_LOCALE, "en").noteHeader;
export const AFFECT_STANDING_INSTRUCTION = forLocale(
  AFFECT_VOICE_PROMPTS_BY_LOCALE,
  "en",
).standingInstruction;
export const AFFECT_ATTUNE_GUIDANCE = forLocale(
  AFFECT_VOICE_PROMPTS_BY_LOCALE,
  "en",
).attuneGuidance;

/** Every supported locale's affect note header, for diagnostic scrubbing. */
export const ALL_AFFECT_NOTE_HEADERS: readonly string[] = Object.freeze(
  SUPPORTED_VOICE_LOCALES.map(
    (locale) => forLocale(AFFECT_VOICE_PROMPTS_BY_LOCALE, locale).noteHeader,
  ),
);

export function affectNoteHeader(locale?: VoiceLocale): string {
  return forLocale(AFFECT_VOICE_PROMPTS_BY_LOCALE, locale).noteHeader;
}

export function affectStandingInstruction(locale?: VoiceLocale): string {
  return forLocale(AFFECT_VOICE_PROMPTS_BY_LOCALE, locale).standingInstruction;
}

/** Scrubs clinical labels or raw percentages/metrics from any cue string before delivery. */
const DISALLOWED_PATTERNS = [
  /\b(?:depress(?:ed|ion)|anxi(?:ety|ous disorder)|bipolar|panic attack|clinical|diagnos(?:is|ed)|score|probability|confidence|depresi[oó]n|deprimid[ao]s?|depresiv[ao]s?|ansiedad|ataque de p[aá]nico|cl[ií]nic[ao]s?|diagn[oó]stic[ao]s?|puntuaci(?:[oó]n|ones)|probabilidad(?:es)?|confianza|blendshape|perclos|rms|pitch\s*hz|f0)\b/giu,
  /\(\s*0?\.\d+\s*\)/gu,
  /\b\d+(?:\.\d+)?\s*%/gu,
];

const OBSERVABLE_CUE_ES_ES: Readonly<Record<string, string>> = {
  "face has eased back toward its usual resting look":
    "la expresión se ha suavizado y vuelve a su aspecto habitual",
  "head bowed with hands near eyes": "la cabeza baja y las manos cerca de los ojos",
  "brow pulled up and inner corners raised": "el entrecejo levantado con gesto de angustia",
  "mouth turned down": "las comisuras de la boca hacia abajo",
  "eyes squeezed shut or lowered": "los ojos cerrados con fuerza o bajados",
  "breathing looks uneven": "la respiración parece entrecortada",
  "face has looked strained and upset for several seconds":
    "lleva varios segundos con la cara tensa y afectada",
  "brow has stayed furrowed for several seconds": "lleva varios segundos con el ceño fruncido",
  "mouth turned down and eyes look heavy": "la boca caída y los ojos cansados",
  "smile has stayed warm and easy": "mantiene una sonrisa cálida y relajada",
  "eyes look heavy and blinking slowly": "los ojos se ven pesados y parpadea despacio",
  "head has been drooping": "la cabeza se le inclina hacia abajo",
  "yawning repeatedly": "ha bostezado varias veces",
  "smiling while talking about something frustrating":
    "sonríe mientras habla de algo que la frustra",
  "said things are fine while still looking weighed down":
    "ha dicho que está bien aunque sigue viéndose apagada",
  "eyes look heavy and quieter than a couple of minutes ago":
    "los ojos se ven cansados y está más callada que hace un par de minutos",
  "smiling with a tense brow": "sonríe pero tiene el ceño tenso",
  "a brief smile flickered across her face": "se le ha escapado una sonrisa breve",
  "brow briefly pinched": "ha fruncido el ceño un instante",
  "a brief wince crossed her face": "ha hecho una mueca breve",
  "eyebrows briefly lifted": "ha levantado las cejas un instante",
  "expression shifted slightly from her usual resting look":
    "la expresión le ha cambiado un poco respecto a su gesto habitual",
};

export function localizeObservableCue(raw: string, locale?: VoiceLocale): string {
  if (locale !== "es-ES") return raw;
  return OBSERVABLE_CUE_ES_ES[raw.trim()] ?? raw;
}

export function sanitizeObservableCue(raw: string): string {
  let clean = raw.replace(/>{3,}/gu, ">").replace(/\s+/gu, " ").trim();
  for (const pattern of DISALLOWED_PATTERNS) clean = clean.replace(pattern, "");
  clean = clean
    .replace(/\s+/gu, " ")
    .replace(/\s+([,.;!?])/gu, "$1")
    .trim();
  return clean.slice(0, 280);
}

/**
 * Formats an observable, non-clinical cue for the chosen `effectiveAction`.
 * Returns `undefined` when `effectiveAction === "remain_silent"`.
 */
export function formatAffectCue(
  decision: Pick<AffectDecision, "effectiveAction" | "perceivedState" | "directInquireVerified">,
  snapshot: Pick<AffectTriggerSnapshot, "observableCues" | "contradictions" | "persistenceMs">,
  locale?: VoiceLocale,
): string | undefined {
  if (decision.effectiveAction === "remain_silent") return undefined;
  const prompts = forLocale(AFFECT_VOICE_PROMPTS_BY_LOCALE, locale);

  const observations = snapshot.observableCues
    .map((cue) => localizeObservableCue(cue, locale))
    .map(sanitizeObservableCue)
    .filter((entry) => entry.length > 0)
    .slice(0, 3);
  const observedText = observations.join("; ");

  if (decision.effectiveAction === "attune") {
    const base = prompts.attuneGuidance[decision.perceivedState];
    if (!base) return undefined;
    return observedText ? `${base} (${observedText}.)` : base;
  }

  if (decision.effectiveAction === "soft_inquire") {
    const detail =
      observedText ||
      (decision.perceivedState === "tired"
        ? prompts.softInquireDefaults.tired
        : decision.perceivedState === "frustrated"
          ? prompts.softInquireDefaults.frustrated
          : prompts.softInquireDefaults.default);
    const contradictionHint = snapshot.contradictions.includes("verbal_fine_visual_slump")
      ? prompts.contradictionHints.verbal_fine_visual_slump
      : snapshot.contradictions.includes("smiling_while_venting")
        ? prompts.contradictionHints.smiling_while_venting
        : undefined;
    const hint = contradictionHint ? ` ${contradictionHint}` : "";
    return `${prompts.noteHeader}\n${AFFECT_NOTE_START}\n${sanitizeObservableCue(detail)}.${hint} ${prompts.softInquireTail}\n${AFFECT_NOTE_END}`;
  }

  // direct_inquire — only reached when verified by the two-stage safety lock.
  if (!decision.directInquireVerified) return undefined;
  const distressDetail = observedText || prompts.directInquireDefault;
  return `${prompts.noteHeader}\n${AFFECT_NOTE_START}\n${sanitizeObservableCue(distressDetail)}. ${prompts.directInquireTail}\n${AFFECT_NOTE_END}`;
}
