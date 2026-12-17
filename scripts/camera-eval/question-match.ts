/**
 * Decides whether words the caller said are one of the clip's questions, allowing paraphrase.
 *
 * A question is its interrogative ("where", "how many") and its important words: the objects and
 * whatever narrows them ("red", "before", "open"). Verbs that only mean "it went somewhere" are
 * free to change. It cannot tell that a word was added that changes the object ("pasta sauce" for
 * "pasta"), so receipts keep the words heard for whoever scores the call.
 */

/** Words that carry none of a question's meaning, or that a paraphrase swaps freely. */
const FILLER = new Set(
  (
    "a am an and any are around as at be been being but by can could d did do does doing done end " +
    "ended for from get gets go goes going gone got had has have having he her here hers him his " +
    "how i if in into is it its just kate keep kept know last leave leaves left ll m may maybe me " +
    "might mine must my no not now of off oh ok okay on or our ours out over place placed please " +
    "put puts re really remember s saw say see seeing seen set she should so some stuff t tell " +
    "that the their them then there these they thing things this those to told uh um up us ve " +
    "very was we went were what when where which while who why will with would yeah yes you your " +
    "did idea any anywhere somewhere thanks hey happen happened happening count many much number"
  ).split(" "),
);

/** Spellings and near-synonyms that mean the same thing in a question about a scene. */
const SAME: Record<string, string> = {
  earlier: "before",
  previously: "before",
  beforehand: "before",
  firstly: "first",
  originally: "first",
  initially: "first",
  afterwards: "after",
  afterward: "after",
  knives: "knife",
  one: "1",
  two: "2",
  three: "3",
};

function stem(word: string) {
  const same = SAME[word] ?? word;
  let root = same.length > 4 ? same.replace(/(?:ing|ed|es)$/u, "") : same;
  if (root === same && root.length > 3) root = root.replace(/(?<!s)s$/u, "");
  if (root !== same) root = root.replace(/([b-df-hj-np-rtv-z])\1$/u, "$1");
  return root.length > 3 ? root.replace(/e$/u, "") : root;
}

const tokens = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/n['’]t\b/gu, " not")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);

type Kind = "where" | "count" | "what" | "when" | "who" | "yes-no";

const KINDS: Array<[Kind, RegExp]> = [
  ["count", /\bhow (?:many|much)\b|\bnumber of\b|\bcount\b/iu],
  ["where", /\bwhere(?:s|d)?\b|\bwhat (?:spot|place)\b/iu],
  ["when", /\bwhen\b/iu],
  ["who", /\bwho(?:s|m)?\b/iu],
  ["what", /\b(?:what(?:s|d)?|which)\b/iu],
];

const kindOf = (question: string): Kind =>
  KINDS.find(([, pattern]) => pattern.test(question.replaceAll(/['’]/gu, "")))?.[0] ?? "yes-no";

const hasKind = (kind: Kind, heard: string) => {
  if (kind === "yes-no") return asks(heard);
  const plain = heard.replaceAll(/['’]/gu, "");
  return KINDS.some(([name, pattern]) => name === kind && pattern.test(plain));
};

/** Whether a sentence reads as a question or a request to be told something. */
export function asks(sentence: string): boolean {
  return (
    /\?["'”’)]*\s*$/u.test(sentence) ||
    /\b(?:where|what|which|who|when|how many|how much|tell me)\b/iu.test(sentence) ||
    /^\W*(?:(?:so|and|hey|kate|oh|okay|ok)\W+)*(?:did|do|does|is|are|was|were|have|has|can|could)\b/iu.test(
      sentence,
    )
  );
}

export function keyWords(question: string): string[] {
  return [
    ...new Set(
      tokens(question)
        .filter((word) => !FILLER.has(word))
        .map(stem),
    ),
  ];
}

/** Whether a sentence refers to something by a pronoun instead of naming it. */
export const points = (sentence: string) =>
  /\b(?:it|them|they|that|those|these)\b/iu.test(sentence);

export type Match = "full" | "partial" | "none";

/**
 * `full`: the interrogative and every important word are there. `partial`: it is a question that
 * could be this one but drops a word, changes the interrogative or does not name the object.
 */
export function matchQuestion(question: string, heard: string): Match {
  if (!asks(heard)) return "none";
  const words = new Set(tokens(heard).map(stem));
  const keys = keyWords(question);
  const found = keys.filter((key) => words.has(key)).length;
  const kind = hasKind(kindOf(question), heard);
  if (kind && found === keys.length && keys.length > 0) return "full";
  if (found > 0 && (kind || found === keys.length)) return "partial";
  return kind && points(heard) ? "partial" : "none";
}
