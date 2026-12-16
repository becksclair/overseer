/**
 * Short spoken commands that leave nothing to decide, so the host can run them without a Brain
 * turn. The idea comes from freefall's instant commands:
 * https://github.com/walidboulanouar/freefall/blob/9f629e4/src/freefall/instant.py (MIT).
 */
export type DesktopPhrase =
  | { kind: "scroll"; direction: "up" | "down"; amount: "step" | "half" | "page" }
  /** The scroll that came right before. */
  | { kind: "again" }
  | { kind: "key"; command: "next_tab" | "previous_tab" | "back" | "forward" | "reload" };

const amounts = {
  "": "step",
  " a page": "page",
  " one page": "page",
  " by a page": "page",
  " by one page": "page",
  " half a page": "half",
  " by half a page": "half",
} as const;

const phrases = new Map<string, DesktopPhrase>([
  ["next tab", { kind: "key", command: "next_tab" }],
  ["previous tab", { kind: "key", command: "previous_tab" }],
  ["back", { kind: "key", command: "back" }],
  ["go back", { kind: "key", command: "back" }],
  ["forward", { kind: "key", command: "forward" }],
  ["go forward", { kind: "key", command: "forward" }],
  ["reload", { kind: "key", command: "reload" }],
  ["reload the page", { kind: "key", command: "reload" }],
  ["again", { kind: "again" }],
]);
for (const direction of ["up", "down"] as const)
  for (const [suffix, amount] of Object.entries(amounts))
    phrases.set(`scroll ${direction}${suffix}`, { kind: "scroll", direction, amount });

const trim = (text: string) => text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");

/** Matches the whole utterance. Only case, outer punctuation, a name and "please" are ignored. */
export function desktopPhrase(text: string, assistantName = "Kate"): DesktopPhrase | undefined {
  const ignored = new Set(["please", assistantName.toLowerCase()]);
  const words = trim(text.toLowerCase()).split(/\s+/u);
  while (words.length && ignored.has(trim(words[0]!))) words.shift();
  while (words.length && ignored.has(trim(words.at(-1)!))) words.pop();
  return phrases.get(trim(words.join(" ")));
}
