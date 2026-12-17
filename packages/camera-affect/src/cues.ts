/**
 * Layer 5 cue formatting, standing instructions, and privacy scrubbing markers.
 *
 * Rules:
 * - Feed observable, tentative, non-clinical cues (never diagnoses, scores, or facial metrics).
 * - Never narrate voice prosody back to GPT-Live (it already hears raw audio natively).
 * - Never let Kate announce mood detection or cite facial/acoustic measurements.
 */
import type { AffectDecision, AffectTriggerSnapshot, PerceivedState } from "./contract.ts";

/** Delimiter used around camera affect notes so `diagnostic-sanitize.ts` can scrub echoed prompts. */
export const AFFECT_NOTE_HEADER =
  "Subtle visual attention note from the camera (tentative, observable only; never mention camera tracking, mood detection, or facial metrics):";

export const AFFECT_NOTE_START = "<<<affect";
export const AFFECT_NOTE_END = "affect>>>";

/** Standing instruction injected once when opt-in camera affect awareness is active on a call. */
export const AFFECT_STANDING_INSTRUCTION = [
  "Camera attention cues are active for this call.",
  "Treat any visual attention cue as a tentative, everyday observation—the way a friend across the table notices tired eyes or a quiet slump—never as a certainty or a clinical label.",
  "Never announce mood detection, never mention watching her face, and never cite facial, blink, gaze, or voice metrics.",
  "Shift warmth, pacing, and humor naturally. On a soft cue, wait for natural space in your next reply rather than interrupting. On an urgent distress check-in, check in warmly and simply like a person.",
].join(" ");

/** Tone guidance lines for `attune` (replaces earlier tone guidance via `session.instructions.append`). */
export const AFFECT_ATTUNE_GUIDANCE: Partial<Record<PerceivedState, string>> = {
  tired:
    "She looks a bit worn out right now. Keep your pacing unhurried, warm, and easy, and skip high-energy riffing unless she brings it.",
  frustrated:
    "She looks tense and worn thin. Stay steady, sharp, and concrete; ease off teasing until things loosen up.",
  sad: "She looks low and quiet. Be gentle, warm, and unhurried; hold back jokes unless she leads there.",
  distressed: "She looks visibly shaken. Drop all banter and be calm, close, and gentle.",
  amused:
    "She looks genuinely amused and light right now. Feel free to match the warmth and playful energy.",
  focused: "She looks settled and focused. Keep things crisp and easy without breaking her flow.",
  relaxed: "She looks relaxed and at ease. Keep your natural warm, easygoing rhythm.",
};

/** Scrubs clinical labels or raw percentages/metrics from any cue string before delivery. */
const DISALLOWED_PATTERNS = [
  /\b(?:depress(?:ed|ion)|anxi(?:ety|ous disorder)|bipolar|panic attack|clinical|diagnos(?:is|ed)|score|probability|confidence|blendshape|perclos|rms|pitch\s*hz|f0)\b/giu,
  /\(\s*0?\.\d+\s*\)/gu,
  /\b\d+(?:\.\d+)?\s*%/gu,
];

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
): string | undefined {
  if (decision.effectiveAction === "remain_silent") return undefined;

  const observations = snapshot.observableCues
    .map(sanitizeObservableCue)
    .filter((entry) => entry.length > 0)
    .slice(0, 3);
  const observedText = observations.join("; ");

  if (decision.effectiveAction === "attune") {
    const base = AFFECT_ATTUNE_GUIDANCE[decision.perceivedState];
    if (!base) return undefined;
    return observedText ? `${base} (${observedText}.)` : base;
  }

  if (decision.effectiveAction === "soft_inquire") {
    const detail =
      observedText ||
      (decision.perceivedState === "tired"
        ? "eyes look heavy and blinks have slowed down lately"
        : decision.perceivedState === "frustrated"
          ? "brow has stayed tense and shoulders look tight"
          : "looks quieter and more weighed down than a couple of minutes ago");
    const contradictionHint = snapshot.contradictions.includes("verbal_fine_visual_slump")
      ? " She said she's fine, though she still looks weighed down—keep it light and give her room."
      : snapshot.contradictions.includes("smiling_while_venting")
        ? " She smiled through it while venting, so read the room gently."
        : "";
    return `${AFFECT_NOTE_HEADER}\n${AFFECT_NOTE_START}\n${sanitizeObservableCue(detail)}.${contradictionHint} Only weave a light, natural check-in into your next reply if space opens up; do not force it.\n${AFFECT_NOTE_END}`;
  }

  // direct_inquire — only reached when verified by the two-stage safety lock.
  if (!decision.directInquireVerified) return undefined;
  const distressDetail =
    observedText || "she looks visibly upset and may be crying or holding her head in her hands";
  return `${AFFECT_NOTE_HEADER}\n${AFFECT_NOTE_START}\n${sanitizeObservableCue(distressDetail)}. Check in warmly and gently right now in a brief, human line—like "Hey... what's going on?"—without mentioning cameras, faces, or mood detection.\n${AFFECT_NOTE_END}`;
}
