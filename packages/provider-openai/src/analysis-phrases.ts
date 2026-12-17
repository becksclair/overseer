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

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Matches the whole utterance against the assistant's name and an exact trigger. */
export function analysisModePhrase(
  text: string,
  assistantName = "Kate",
): AnalysisModePhrase | undefined {
  const spoken = words(text);
  const configured = words(assistantName);
  const name = configured.length ? configured : ["kate"];

  // "Hey" is only dropped once, and only directly before the name at the very start.
  const starts = spoken[0] === "hey" ? [0, 1] : [0];
  for (const start of starts) {
    if (!name.every((word, index) => spoken[start + index] === word)) continue;

    const rest = spoken.slice(start + name.length);
    if (rest.at(-1) === "please") rest.pop();
    const trigger = rest.join(" ");

    if (enters.has(trigger)) return { kind: "enter" };
    for (const [phrase, forget] of exits) if (phrase === trigger) return { kind: "exit", forget };
  }

  return undefined;
}
