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

/** Parts of an hour. "Alle tre e mezza" is a time on the clock, so a bare half needs its hour. */
const PARTS: [RegExp, number][] = [
  [/(?:tre|3) quarti d['’]\s?ora|(?<=\d or[ae] e )(?:tre|3) quarti/giu, 45],
  [/(?:un |1 )?quarto d['’]\s?ora|(?<=\d or[ae] e )(?:un|1) quarto/giu, 15],
  [/mezz['’]\s?or(?:a|etta)|(?<=\d or[ae] e )mezz[ao](?!\p{L})/giu, 30],
];

/**
 * When an Italian venue says it will ring back, in the words `parseCallbackDeadline` knows. Of
 * several times, as in "ten minutes, no, twenty", the latest counts, and so does a number without a
 * unit. It can be too late that way, but nobody is rung before the time they gave.
 */
export function italianWait(text: string): string {
  let said = italianNumbers(text)
    .replace(/(?:un|1) paio d['’]\s?ore/giu, "2 ore")
    .replace(/(?:un['’]\s?|una )or(?:a|etta)/giu, "1 ora");
  if (/(?<!\p{L})domani(?!\p{L})/iu.test(said)) return "tomorrow";
  for (const [part, minutes] of PARTS) said = said.replace(part, `${minutes} minuti`);
  const isInHours = /\d or[ae](?!\p{L})/iu.test(said);
  if (!isInHours && !/\d minut/iu.test(said)) return "";
  // "1 ora e 45 minuti", "2 ore e 10".
  const waits = [...said.matchAll(/(\d+) or[ae](?!\p{L})(?: e (\d+))?/giu)].map(
    ([, hours, rest]) => Number(hours) * 60 + Number(rest ?? 0),
  );
  for (const [, n, unit] of said.matchAll(/(\d+)( minut| or[ae](?!\p{L}))?/giu))
    waits.push(Number(n) * (isInHours && !unit?.includes("minut") ? 60 : 1));
  const latest = Math.max(...waits);
  return latest % 60 && latest < 100
    ? `in ${latest} minutes`
    : `in ${Math.ceil(latest / 60)} hours`;
}
