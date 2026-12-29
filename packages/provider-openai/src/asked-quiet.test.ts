import { expect, test } from "bun:test";
import { endReading, isQuietKnown, newQuiet, wishAfter } from "./asked-quiet.ts";

type Answer = boolean | undefined;
type Reading = { readAs: number; words: string; isAsked: Answer };

/** Every order in which these can end. */
const orders = <T>(all: readonly T[]): T[][] =>
  all.length
    ? all.flatMap((one, at) => orders(all.toSpliced(at, 1)).map((rest) => [one].concat(rest)))
    : [[]];

/** What has to be known once `ended` have ended, by all of them and with nothing left out. */
function expected(ended: readonly Reading[], open: readonly Reading[]) {
  const answered = ended
    .filter(({ isAsked }) => isAsked !== undefined)
    .toSorted((one, other) => one.readAs - other.readAs);
  const newest = answered.at(-1);
  const isKnown = open.every(({ readAs }) => readAs < (newest?.readAs ?? 0));
  const wishes = answered.slice(answered.findLastIndex(({ isAsked }) => isAsked === false) + 1);
  let words: string | undefined;
  for (const wish of wishes)
    if (words === undefined || wish.words.includes(words)) ({ words } = wish);
  return { isKnown, isAsked: newest?.isAsked === true, words };
}

test("it is as if they had ended in order, whatever order they end in and whatever they came to", () => {
  // The second goes on with the words of the first, and the fourth with those of the third.
  const said = ["Wait", "Wait, the door", "Hm", "Hm, hold on"];
  const answers: Answer[] = [true, false, undefined];
  const outcomes = said.reduce<Answer[][]>(
    (before) => before.flatMap((one) => answers.map((answer) => one.concat(answer))),
    [[]],
  );
  for (const outcome of outcomes)
    for (const order of orders(
      said.map((words, at): Reading => ({ readAs: at + 1, words, isAsked: outcome[at] })),
    )) {
      const quiet = newQuiet();
      for (const { readAs } of order) quiet.open.add(readAs);
      for (const [at, { isAsked, ...wish }] of order.entries()) {
        endReading(quiet, wish, isAsked);
        const now = {
          isKnown: isQuietKnown(quiet),
          isAsked: quiet.wishes.length > 0,
          words: wishAfter(quiet, 0)?.words,
        };
        expect(now).toEqual(expected(order.slice(0, at + 1), order.slice(at + 1)));
      }
    }
});

test("only what can still count is kept of a long quiet", () => {
  const quiet = newQuiet();
  const ends = (readAs: number, words: string, isAsked: Answer) => {
    quiet.open.add(readAs);
    endReading(quiet, { readAs, words }, isAsked);
  };
  ends(1, "Hold on, the door.", true);
  // This one is slow. If it finds that they were back, the first wish after it counts.
  quiet.open.add(2);
  for (let readAs = 3; readAs <= 52; readAs++) ends(readAs, `[hum ${readAs}]`, true);
  expect(quiet.wishes.map(({ words }) => words)).toEqual(["Hold on, the door.", "[hum 3]"]);
  endReading(quiet, { readAs: 2, words: "Hm." }, undefined);
  expect(quiet.wishes.map(({ words }) => words)).toEqual(["Hold on, the door."]);
  ends(53, "I am back.", false);
  expect(quiet).toMatchObject({ wishes: [], answered: 53 });
  expect(quiet.open.size).toBe(0);
});
