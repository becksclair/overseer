/**
 * Deterministic Analysis Mode voice phrases. The whole utterance has to be an address to the
 * configured assistant followed by one exact trigger, so conversation about the phrases and
 * untrusted text quoting them never toggle the mode.
 */
export type AnalysisModePhrase = { kind: "enter" } | { kind: "exit"; forget: boolean };

const enters = new Set(["enter analysis mode", "freeze all motor functions"]);

const exits: [string, boolean][] = [
  ["exit analysis mode", false],
  ["exit analysis mode and forget this", true],
  // Natural pause between the two commands.
  ["exit analysis mode forget this", true],
];

/**
 * Leading standalone affirmative sentence right before the command (e.g. replying
 * "Yes. Kate, freeze all motor functions" in the same turn window). Never matches
 * negations or comma-prefixed discourse markers like "Okay, Kate, ...".
 */
const LEADING_AFFIRMATIVE_SENTENCE_RE = /^(?:yes|yeah|yup)[.!]\s+/iu;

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
  /^(?:fr(?:ee|ie|i|ea)z?e?s?|thr(?:ee|e)s?|tr(?:ee|e)s?|pl(?:ea|ee)s?e?|br(?:ee|i)z?e?)(?:(?:s|z)?(?:a|o|au|aw|ou)l+d?|(?:s|z)(?:aw|o))(?:ofyour|your)?m(?:o|a|u|or)(?:t+|d+|th)(?:e|o|a)r$/u;

const KATE_HOMOPHONES = new Set(["kate", "cate", "kait"]);

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function isFreezeAllMotorFunctionsTrigger(rest: readonly string[]): boolean {
  if (rest.length < 2 || rest.length > 6) return false;
  const last = rest.at(-1);
  if (last !== "function" && last !== "functions") return false;
  const stem = rest.slice(0, -1).join("");
  return FREEZE_ALL_MOTOR_EXACT_STEMS.has(stem) || FREEZE_ALL_MOTOR_ASR_RE.test(stem);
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

  // "Hey" is only dropped once, and only directly before the name at the very start.
  const starts = spoken[0] === "hey" ? [0, 1] : [0];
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
    const trigger = rest.join(" ");

    if (isFreezeAllMotorFunctionsTrigger(rest)) return { kind: "enter" };
    if (kateClippedMatch) continue;
    if (enters.has(trigger)) return { kind: "enter" };
    for (const [phrase, forget] of exits) if (phrase === trigger) return { kind: "exit", forget };
  }

  return undefined;
}
