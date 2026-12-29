import { italianNumbers } from "@overseer/provider-openai";

/** Italian measures, in the words of the owner's report. */
const PER: [RegExp, string][] = [
  [/\s+(?:a|per)\s+(?:testa|persona)(?!\p{L})/giu, " per person"],
  [/\s+(?:al|a|il|per)\s+(?:chilo|kilo|kg|chilogrammo)(?!\p{L})/giu, " per kilo"],
  [/\s+(?:(?:al)?l['’]\s?|(?:un|per)\s+)etto(?!\p{L})/giu, " per 100 g"],
];

/** "Mille", "duemila" and "milleduecento", but not the thousand of "grazie mille". */
const THOUSANDS = /(?<!\p{L}|grazie )(?:(\p{L}+?)mila|mille)(\p{L}*)(?!\p{L})/giu;

/**
 * The amounts in what an Italian venue said, as `quoteCandidates` can find them: "ventiquattro e
 * cinquanta a testa" becomes "24,50 euro per person". A price by weight keeps its measure, since a
 * bistecca at 55 euros a kilo is not a dish at 55 euros.
 */
export function italianAmounts(text: string): string {
  let said = italianNumbers(
    text.replace(THOUSANDS, (word: string, thousands?: string, rest?: string) => {
      const value =
        (thousands ? Number(italianNumbers(thousands)) : 1) * 1_000 +
        (rest ? Number(italianNumbers(rest)) : 0);
      return Number.isNaN(value) ? word : String(value);
    }),
  );
  for (const [measure, per] of PER) said = said.replace(measure, per);
  return (
    said
      // "Cento venti" is 120.
      .replace(/(?<![\d.,])([1-9])00 (\d{1,2})(?= euro\b)/gu, (_, hundreds: string, rest: string) =>
        String(Number(hundreds) * 100 + Number(rest)),
      )
      // "Mille e duecento" is 1200, and never 200.
      .replace(
        /(?<![\d.,])(\d{1,3}000) (?:e )?(\d{1,3})(?= euro\b| per (?:person|kilo|100 g))/gu,
        (_, thousands: string, rest: string) => String(Number(thousands) + Number(rest)),
      )
      // "45 euro e 50" ends there. "45 euro e 10 coperti" goes on to count something else.
      .replace(
        /(?<![\d.,])(\d+) euro e (?:(\d{1,2}) centesimi|(\d{2})(?=\s*(?:$|[.,;:!?]|per |in |al |all['’]|a )))/gu,
        (_, euros: string, cents?: string, bare?: string) =>
          `${euros},${(cents ?? bare)!.padStart(2, "0")} euro`,
      )
      .replace(/(?<![\d.,])(\d+) e (\d{2})(?= euro\b| per (?:person|kilo|100 g))/gu, "$1,$2")
      .replace(/(?<![€\d.,])(\d+(?:,\d{1,2})?)(?= per (?:person|kilo|100 g))/gu, "$1 euro")
  );
}
