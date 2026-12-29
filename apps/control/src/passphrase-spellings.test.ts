import { describe, expect, spyOn, test } from "bun:test";
import {
  type PassphraseSpelling,
  passphraseFinder,
  usableSpellings,
} from "./passphrase-spellings.ts";

const written = (spellings: Record<string, string[]>): PassphraseSpelling[] =>
  Object.entries(spellings).map(([part, others]) => ({ part, spellings: others }));

/** What stands around a passphrase that somebody says. */
const sentences = (words: string) => [
  words,
  `Hi, it's me. It's ${words}, thanks.`,
  `Hola, soy yo. Es ${words}, gracias.`,
];

/** Invented passphrases, what a model writes of them, the same words and other words. */
const CASES: [
  passphrase: string,
  spellings: Record<string, string[]>,
  same: string[],
  other: string[],
][] = [
  [
    "grey harbour",
    { grey: ["gray"], harbour: ["harbor"] },
    ["grey harbour", "Gray Harbor", "gray harbour", "grey-harbor", "grayharbor"],
    ["great harbour", "grey harbours", "harbour grey", "harbor gray", "grey", "gray big harbor"],
  ],
  [
    "forty two lanterns",
    { "forty two": ["42"] },
    ["42 lanterns", "forty-two lanterns", "fortytwo lanterns", "42 lan terns"],
    ["43 lanterns", "4 2 lanterns", "4.2 lanterns", "142 lanterns", "forty lanterns", "42"],
  ],
  [
    "the third knight",
    { third: ["3rd"] },
    ["the 3rd knight", "the 3 rd knight"],
    ["the third night", "the 3rd night", "the 3 knight", "the 23rd knight"],
  ],
  [
    "pilot 2047",
    { "2047": ["2,047", "twenty forty seven", "two zero four seven"] },
    ["pilot 2,047", "pilot twenty forty-seven", "pilot two zero four seven"],
    ["pilot 2074", "pilot 20 47", "pilot 204 7", "pilot twenty forty", "pilot 12047"],
  ],
  [
    "bluebird fireplace",
    {},
    ["blue bird fire place", "blue-bird fireplace", "bluebirdfireplace"],
    ["bluebirds fireplace", "blue fireplace", "fireplace bluebird", "bluebird fire"],
  ],
  ["an ice cube", {}, ["an icecube", "an ice cube"], ["a nice cube", "ice cube", "an ice tube"]],
  [
    "café mañana",
    {},
    ["cafe manana", "CAFÉ, MAÑANA", "cafe\u0301 man\u0303ana", "café-mañana"],
    ["mañana café", "café", "café mañanas"],
  ],
  [
    "cuarenta y dos faroles",
    { "cuarenta y dos": ["42", "cuarentaidós"] },
    ["42 faroles", "cuarentaidos faroles", "cuarenta y dos faroles"],
    ["43 faroles", "cuarenta dos faroles", "42 farolas", "cuarenta y tres faroles", "52 faroles"],
  ],
  [
    "psicología en septiembre",
    { psicología: ["sicología"], septiembre: ["setiembre"] },
    ["sicologia en setiembre", "psicologia en septiembre", "sicología en septiembre"],
    ["psicólogo en septiembre", "psicología en noviembre", "psicología septiembre"],
  ],
  [
    "la vaca del telesilla",
    {},
    ["la vaca del tele silla", "La vaca del tele-silla"],
    ["la baca del telesilla", "la vaca de la silla", "las vacas del telesilla"],
  ],
  [
    "dos mil gaviotas",
    { "dos mil": ["2000", "2.000"] },
    ["2000 gaviotas", "2.000 gaviotas", "dosmil gaviotas"],
    ["200 gaviotas", "2 gaviotas", "2.00 gaviotas", "doce mil gaviotas", "12.000 gaviotas"],
  ],
];

describe.each(CASES)("%s", (passphrase, spellings, same, other) => {
  const find = passphraseFinder(passphrase, written(spellings));

  test.each(same.flatMap(sentences))("is in: %s", (text) => {
    // Whatever opens the line is all there is to scrub: nothing of it stays, and nothing else goes.
    const spans = find(text);
    expect(spans).toHaveLength(1);
    const said = same.find((words) => text.includes(words))!;
    expect(text.slice(spans[0]!.start, spans[0]!.end)).toBe(said);
  });

  test.each(other.flatMap(sentences))("is not in: %s", (text) => {
    expect(find(text)).toEqual([]);
  });
});

test("finds each of several, in different spellings", () => {
  const find = passphraseFinder("grey harbour", written({ grey: ["gray"], harbour: ["harbor"] }));
  const text = "grey harbour, gray harbor and grayharbour";
  expect(find(text).map(({ start, end }) => text.slice(start, end))).toEqual([
    "grey harbour",
    "gray harbor",
    "grayharbour",
  ]);
});

test("a word that stands twice can be spelled differently each time", () => {
  const find = passphraseFinder("grey on grey", written({ grey: ["gray"] }));
  expect(find("gray on grey")).toHaveLength(1);
  expect(find("grey on gray")).toHaveLength(1);
});

test("takes all of the longest one", () => {
  const find = passphraseFinder("room nine", written({ nine: ["9", "nine nine"] }));
  expect(find("room nine nine")).toEqual([{ start: 0, end: 14 }]);
});

/** Two digits would be scrubbed from every price, and diagnostics register nothing that short. */
test("a spelling shorter than a passphrase may be does not count", () => {
  expect(passphraseFinder("forty two", written({ "forty two": ["42"] }))("42")).toEqual([]);
});

/** Every word of the passphrase that is tried within a heard word is one `startsWith`. */
function steps(passphrase: string, spellings: PassphraseSpelling[], text: string) {
  const find = passphraseFinder(passphrase, spellings);
  const compare = spyOn(String.prototype, "startsWith");
  try {
    expect(find(text)).toEqual([]);
    return compare.mock.calls.length;
  } finally {
    compare.mockRestore();
  }
}

describe("how much is compared", () => {
  test.each<[what: string, count: (times: number) => number]>([
    [
      "one long word",
      (times) => steps("a ".repeat(40), written({ a: ["a a", "aa"] }), `${"a".repeat(times)}b`),
    ],
    [
      "one long word of numbers",
      (times) =>
        steps(
          "42 ".repeat(24),
          written({ "42": ["forty two", "forty-two"] }),
          `${"fortytwo".repeat(times)}x`,
        ),
    ],
    [
      "many short words",
      (times) => steps("a ".repeat(200), written({ a: ["a a", "aa"] }), `${"a ".repeat(times)}b`),
    ],
  ])("grows with %s, not with the ways to read it", (_, count) => {
    const some = count(20);
    expect(some).toBeGreaterThan(20);
    // Each way of reading it doubled with a few more repeats before.
    expect(count(40)).toBeLessThan(5 * some);
  });
});

test("of a model's answer, keeps a spelling once, however it is written", () => {
  const answer = written({ "forty two": ["42", "Forty-Two", "42."], "Forty Two": ["42", "4 2"] });
  expect(usableSpellings("forty two lanterns", answer)).toEqual([
    { part: "forty two", spellings: ["42"] },
    { part: "Forty Two", spellings: ["4 2"] },
  ]);
});

test.each<[why: string, part: string, spelling: string]>([
  ["a part that is not in the passphrase", "blue", "bleu"],
  ["words of it that do not stand together", "rock roll", "rocknroll"],
  ["a symbol, which would be a missing word", "rock and roll", "rock & roll"],
  ["another number in digits", "12", "13"],
  ["what is no word at all", "rock", " - "],
  ["the part itself", "rock", "Rock"],
])("of a model's answer, leaves out %s", (_, part, spelling) => {
  const passphrase = "rock and roll 12";
  expect(usableSpellings(passphrase, [{ part, spellings: [spelling] }])).toEqual([]);
  const answer = [{ part: "12", spellings: [spelling, "twelve"] }];
  expect(usableSpellings(passphrase, answer).at(0)?.spellings).toContain("twelve");
});
