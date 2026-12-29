import { readableSigns } from "@overseer/provider-openai";

/** Italian measures, in the words of the owner's report. */
const PER: [RegExp, string][] = [
  [/\s+(?:a|per)\s+(?:testa|persona)(?!\p{L})/giu, " per person"],
  [/\s+al\s+(?:chilo|kilo|kg|chilogrammo)(?!\p{L})/giu, " per kilo"],
  [/\s+all['’]\s?etto(?!\p{L})/giu, " per 100 g"],
];

/**
 * The amounts in what an Italian venue said, as `quoteCandidates` can find them: "ventiquattro e
 * cinquanta a testa" becomes "24,50 euro per person". A price by weight keeps its measure, since a
 * bistecca at 55 euros a kilo is not a dish at 55 euros.
 */
export function italianAmounts(text: string): string {
  let said = readableSigns(text, "it-IT");
  for (const [measure, per] of PER) said = said.replace(measure, per);
  return (
    said
      // "Cento venti" is 120. What comes after a thousand is only part of the amount.
      .replace(/(?<![\d.,])([1-9])00 (\d{1,2})(?= euro\b)/gu, (_, hundreds: string, rest: string) =>
        String(Number(hundreds) * 100 + Number(rest)),
      )
      .replace(/(?<!\p{L})(?:mille|\p{L}*mila)\s+(?:e\s+)?\d+(?:[.,]\d+)?/giu, " ")
      .replace(
        /(?<![\d.,])(\d+) euro e (\d{1,2})(?: centesimi)?(?!\d| euro)/gu,
        (_, euros: string, cents: string) => `${euros},${cents.padStart(2, "0")} euro`,
      )
      .replace(/(?<![\d.,])(\d+) e (\d{2})(?= euro\b| per (?:person|kilo|100 g))/gu, "$1,$2")
      .replace(/(?<![€\d.,])(\d+(?:,\d{1,2})?)(?= per (?:person|kilo|100 g))/gu, "$1 euro")
  );
}

/** When an Italian venue says it will ring back, in the words `parseCallbackDeadline` knows. */
export function italianWait(text: string): string {
  return readableSigns(text, "it-IT")
    .replace(/(?<!\p{L})(?:tra|fra)\s+/giu, "in ")
    .replace(/un['’]\s?ora/giu, "an hour")
    .replace(/mezz['’]\s?ora/giu, "30 minutes")
    .replace(/un paio d['’]\s?ore/giu, "a couple of hours")
    .replace(/(?<=\d )ore(?!\p{L})/giu, "hours")
    .replace(/(?<=\d )(?:minuti|minutini)(?!\p{L})/giu, "minutes")
    .replace(/(?<!\p{L})domani(?!\p{L})/giu, "tomorrow");
}
