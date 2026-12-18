/**
 * Deterministic Analysis Mode voice phrases. The whole utterance has to be an address to the
 * configured assistant followed by one exact trigger, so conversation about the phrases and
 * untrusted text quoting them never toggle the mode.
 *
 * Both English and Peninsular Spanish triggers are matched after folding accents and case.
 */
export type AnalysisModePhrase = { kind: "enter" } | { kind: "exit"; forget: boolean };

const enters = new Set([
  "enter analysis mode",
  "freeze all motor functions",
  "entra en modo analisis",
  "entrar en modo analisis",
  "activa el modo analisis",
  "activar el modo analisis",
  "modo analisis",
  "congela todas las funciones motoras",
  "congela todas tus funciones motoras",
]);

const exits: [string, boolean][] = [
  ["exit analysis mode", false],
  ["exit analysis mode and forget this", true],
  // Natural pause between the two commands.
  ["exit analysis mode forget this", true],
  ["sal del modo analisis", false],
  ["salir del modo analisis", false],
  ["desactiva el modo analisis", false],
  ["salir del modo analisis y olvida esto", true],
  ["salir del modo analisis olvida esto", true],
  ["sal del modo analisis y olvida esto", true],
  ["sal del modo analisis olvida esto", true],
  ["desactiva el modo analisis y olvida esto", true],
  ["desactiva el modo analisis olvida esto", true],
];

/**
 * Leading standalone affirmative sentence right before the command (e.g. replying
 * "Yes. Kate, freeze all motor functions" in the same turn window). Never matches
 * negations or comma-prefixed discourse markers like "Okay, Kate, ...".
 */
const LEADING_AFFIRMATIVE_SENTENCE_RE = /^[¡¿]?(?:yes|yeah|yup|s[ií]|vale)[.!]\s+/iu;

/**
 * Matches exact and common Realtime ASR co-articulations of "freeze all motor functions"
 * (for example "three solmotor functions" / "three solmatter functions" / "fries all motor
 * functions" / "freeze all your motor functions") while rejecting unrelated phrases such as
 * "three motor functions" or "three classic motor functions".
 */
const FREEZE_ALL_MOTOR_EXACT_STEMS = new Set([
  "freezemotor",
  "freezeallmotor",
  "freezeallyourmotor",
  "freezeallofyourmotor",
]);

const FREEZE_ALL_MOTOR_ASR_RE =
  /^(?:fr(?:ee|ie|i|ea)[zs]e?s?(?:a|o|au|aw|ou)l{1,2}d?|thr(?:ee|e)(?:[sz](?:a|o|au|aw|ou)l{0,2}|all)|(?:tr(?:ee|e)s|br(?:ee|i)[zs]e?)all)(?:ofyour|your)?m(?:o|a|u|or)(?:t{1,2}|d{1,2})(?:e|o|a)r$/u;

const KATE_HOMOPHONES = new Set(["kate", "cate", "kait"]);

const fold = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "");

const words = (text: string): string[] => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const LEADING_ADDRESS_WORDS = new Set(["hey", "oye", "eh"]);

const EXIT_TOKEN_LISTS = exits.map(([phrase]) => words(phrase));

function isFreezeAllMotorFunctionsTrigger(rest: readonly string[]): boolean {
  if (rest.length < 2 || rest.length > 6) return false;
  const last = rest.at(-1);
  if (last !== "function" && last !== "functions") return false;
  const stem = rest.slice(0, -1).join("");
  return FREEZE_ALL_MOTOR_EXACT_STEMS.has(stem) || FREEZE_ALL_MOTOR_ASR_RE.test(stem);
}

/**
 * True when the utterance is an in-progress exit phrase addressed to the assistant
 * (e.g. "Kate, exit", "Kate, exit analysis", "Kate, exit analysis mode and",
 * "Kate, exit analysis mode and forget", "Marta, sal", "Marta, sal del modo análisis y"),
 * so turn dispatch keeps the full pause window.
 */
export function isAnalysisExitPrefix(text: string, assistantName = "Kate"): boolean {
  const cleaned = text.trim().replace(LEADING_AFFIRMATIVE_SENTENCE_RE, "");
  const spoken = words(cleaned);
  const configured = words(assistantName);
  const name = configured.length ? configured : ["kate"];
  const isDefaultKate = name.length === 1 && name[0] === "kate";

  const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
  for (const start of starts) {
    const firstWord = spoken[start];
    if (!firstWord) continue;
    const exactNameMatch = name.every((word, index) => spoken[start + index] === word);
    const kateHomophoneMatch = isDefaultKate && KATE_HOMOPHONES.has(firstWord);
    if (!exactNameMatch && !kateHomophoneMatch) continue;

    const rest = spoken.slice(start + name.length);
    if (rest.length === 0) continue;
    for (const tokens of EXIT_TOKEN_LISTS) {
      if (rest.length < tokens.length && rest.every((word, index) => tokens[index] === word)) {
        return true;
      }
    }
  }
  return false;
}

/** Matches the whole utterance against the assistant's name and an exact trigger. */
export function analysisModePhrase(
  text: string,
  assistantName = "Kate",
): AnalysisModePhrase | undefined {
  const cleaned = text.trim().replace(LEADING_AFFIRMATIVE_SENTENCE_RE, "");
  const spoken = words(cleaned);
  const configured = words(assistantName);
  const name = configured.length ? configured : ["kate"];
  const isDefaultKate = name.length === 1 && name[0] === "kate";

  // "Hey" (and Spanish "oye"/"eh") is only dropped once, and only directly before the name.
  const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
  for (const start of starts) {
    const firstWord = spoken[start];
    if (!firstWord) continue;

    const exactNameMatch = name.every((word, index) => spoken[start + index] === word);
    const kateHomophoneMatch = isDefaultKate && KATE_HOMOPHONES.has(firstWord);
    // Clipped unreleased /t/ before consonant ("'kay, three solmatter functions") is only
    // accepted when paired with the distinctive motor-functions trigger.
    const kateClippedMatch = isDefaultKate && firstWord === "kay";
    if (!exactNameMatch && !kateHomophoneMatch && !kateClippedMatch) continue;

    const rest = spoken.slice(start + name.length);
    if (rest.at(-1) === "please") rest.pop();
    if (rest.length >= 2 && rest.at(-2) === "por" && rest.at(-1) === "favor") rest.splice(-2, 2);
    const trigger = rest.join(" ");

    if (isFreezeAllMotorFunctionsTrigger(rest)) return { kind: "enter" };
    if (kateClippedMatch) continue;
    if (enters.has(trigger)) return { kind: "enter" };
    for (const [phrase, forget] of exits)
      if (fold(phrase) === trigger) return { kind: "exit", forget };
  }

  return undefined;
}
