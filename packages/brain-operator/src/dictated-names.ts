// File formats the operator recognizes. Never accept arbitrary dotted hosts or paths.
export const fileSuffix =
  /\.(?:png|jpe?g|gif|webp|svg|pdf|txt|csv|docx?|xlsx?|pptx?|md|rtf|excalidraw|drawio|swift|jsx?|tsx?|cpp|h|c|rb|go|kt)$/iu;

const end = String.raw`(?![\p{L}\p{M}\p{N}_'’-])`;
const gap = String.raw`[ \t]+`;
const mark = `(?:dash|hyphen|under ?score)${end}`;
const word = String.raw`(?!(?:[Dd]ash|[Hh]yphen|[Dd]ot|[Uu]nder ?score)${end})[\p{L}\p{N}][\p{L}\p{M}\p{N}]*${end}`;

// Single words, each joined to the next by a spoken mark, then a spoken dot and
// format. A capitalized mark may be part of a title, so it does not count.
const spokenName = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_.'’-])(${word}(?:${gap}${mark}${gap}${word})+)${gap}dot${gap}([A-Za-z]+)${end}` +
    String.raw`(?!\.[\p{L}\p{N}])(?!${gap}(?:dot|dash|hyphen|under ?score|or)${end})`,
  "gu",
);

// Quoted words are already exact. An unclosed double quote covers the rest.
const quoted = /"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘(?:[^’]|’(?=\p{L}))*’|«[^»]*»|`[^`]*`/gu;
const singleQuoted = /(?<![\p{L}\p{N}])'(?:[^']|(?<=\p{L})'(?=\p{L}))*'(?!\p{L})/gu;

// Keep every later index in place.
const hide = (text: string) => '"'.repeat(text.length);

// The owner is describing the spelling itself, so leave it to their words.
const spelling =
  /\b(?:literal|literally|verbatim|spell|spelled|spelt|spelling|quote|unquote|capitals?|capitalized|all caps|(?:upper|lower) ?case)\b|\bwith (?:an?|one|two) \p{L}(?:['’]?s)?(?!\p{L})/iu;
const aboutWords = /\b(?:word|words)\b/u;

const correction =
  /\b(?:actually|scratch that|strike that|change that|make (?:it|that)|wait|i mean|i meant|correction|rather|instead|sorry)\b|(?:^|[.,;!?])\s*no(?:[,.!]|\s+(?:wait|not|make|it|i)\b)/giu;
const excluded = /\b(?:not|never|without|avoid|exactly|dont)\b|n['’]t\b/iu;

// Only words that introduce a name fix where it starts. An earlier "as" or "to"
// nearby may have started it instead, as in "good as new" or "letter to mom".
const introduced =
  /\b(?:as|called|named|titled|(?:call|name|title) (?:it|this|that))$|\b(?:re)?name\b(?:(?!\bto\b).)*\bto$/iu;
const alreadyStarted = /\bas(?:\s+\S+){0,2}\s+as$/iu;

// In a request to open a file from a location, the verb and the source
// delimit the name. Don't interpret "open" inside a title or a longer phrase.
const opening = /^(?:in\s+[\p{L}\p{M}\p{N} -]+\s+)?(?:please\s+)?(?:re)?open$/iu;

/**
 * File names that dictated English spells out, such as "north dash east dot PNG".
 * Reads only the given text. Returns nothing for a name whose start, marks, format
 * or spelling is uncertain. These are optional readings, never authority to act.
 */
export function dictatedFileNames(request: string): string[] {
  const text = request.replaceAll(quoted, hide).replaceAll(singleQuoted, hide);
  if (spelling.test(text) || aboutWords.test(text)) return [];

  // A change of mind withdraws the names before it, not the ones after.
  const corrected = [...text.matchAll(correction)].at(-1)?.index ?? -1;
  const names = new Set<string>();
  for (const { index, 0: whole, 1: stem = "", 2: format = "" } of text.matchAll(spokenName)) {
    const suffix = "." + format.toLowerCase();
    const clause = text
      .slice(0, index)
      .split(/[.,;:!?](?=\s)|[\r\n"]/u)
      .at(-1)!
      .trimEnd();
    if (
      index < corrected ||
      !fileSuffix.test(suffix) ||
      excluded.test(clause) ||
      alreadyStarted.test(clause) ||
      (!introduced.test(clause) &&
        !(
          opening.test(clause.trimStart()) &&
          /^\s+from\s+\S/iu.test(text.slice(index + whole.length))
        )) ||
      // Still the old name, as in "rename the letter to mom … to Final".
      (/\bto$/iu.test(clause) && /^\s+to\b/iu.test(text.slice(index + whole.length)))
    )
      continue;
    names.add(
      stem
        .replaceAll(/[ \t]+(?:dash|hyphen)[ \t]+/gu, "-")
        .replaceAll(/[ \t]+under ?score[ \t]+/gu, "_") + suffix,
    );
  }
  return [...names];
}
