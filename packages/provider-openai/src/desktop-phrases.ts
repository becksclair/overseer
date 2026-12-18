/**
 * Short spoken commands that leave nothing to decide, so the host can run them without a Brain
 * turn. The idea comes from freefall's instant commands:
 * https://github.com/walidboulanouar/freefall/blob/9f629e4/src/freefall/instant.py (MIT).
 *
 * English and Peninsular Spanish phrases are matched after folding accents and case.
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

const spanishAmounts = {
  "": "step",
  " una pagina": "page",
  " media pagina": "half",
} as const;

const phrases = new Map<string, DesktopPhrase>([
  ["next tab", { kind: "key", command: "next_tab" }],
  ["siguiente pestana", { kind: "key", command: "next_tab" }],
  ["previous tab", { kind: "key", command: "previous_tab" }],
  ["pestana anterior", { kind: "key", command: "previous_tab" }],
  ["back", { kind: "key", command: "back" }],
  ["go back", { kind: "key", command: "back" }],
  ["atras", { kind: "key", command: "back" }],
  ["vuelve atras", { kind: "key", command: "back" }],
  ["forward", { kind: "key", command: "forward" }],
  ["go forward", { kind: "key", command: "forward" }],
  ["adelante", { kind: "key", command: "forward" }],
  ["avanza", { kind: "key", command: "forward" }],
  ["reload", { kind: "key", command: "reload" }],
  ["reload the page", { kind: "key", command: "reload" }],
  ["recarga", { kind: "key", command: "reload" }],
  ["recarga la pagina", { kind: "key", command: "reload" }],
  ["again", { kind: "again" }],
  ["otra vez", { kind: "again" }],
]);
for (const direction of ["up", "down"] as const)
  for (const [suffix, amount] of Object.entries(amounts))
    phrases.set(`scroll ${direction}${suffix}`, { kind: "scroll", direction, amount });
for (const [suffix, amount] of Object.entries(spanishAmounts)) {
  phrases.set(`baja${suffix}`, { kind: "scroll", direction: "down", amount });
  phrases.set(`desplaza abajo${suffix}`, { kind: "scroll", direction: "down", amount });
  phrases.set(`sube${suffix}`, { kind: "scroll", direction: "up", amount });
  phrases.set(`desplaza arriba${suffix}`, { kind: "scroll", direction: "up", amount });
}

const fold = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "");
const trim = (text: string) => text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
const token = (text: string) => fold(trim(text));

/** Matches the whole utterance. Only case, accents, outer punctuation, a name and courtesy are ignored. */
export function desktopPhrase(text: string, assistantName = "Kate"): DesktopPhrase | undefined {
  const ignored = new Set(["please", fold(trim(assistantName))]);
  const words = trim(text).split(/\s+/u).map(token).filter(Boolean);
  let changed = true;
  while (changed && words.length) {
    changed = false;
    if (words[0] === "por" && words[1] === "favor") {
      words.splice(0, 2);
      changed = true;
      continue;
    }
    if (words.length >= 2 && words.at(-2) === "por" && words.at(-1) === "favor") {
      words.splice(-2, 2);
      changed = true;
      continue;
    }
    if (ignored.has(words[0]!)) {
      words.shift();
      changed = true;
      continue;
    }
    if (ignored.has(words.at(-1)!)) {
      words.pop();
      changed = true;
    }
  }
  return phrases.get(words.join(" "));
}
