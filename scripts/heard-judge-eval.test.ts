import { expect, test } from "bun:test";
import { createHeardJudge } from "../packages/provider-openai/src/intent.ts";
import { basisOf, counted, DATES, differing, planned, type Row } from "./heard-judge-eval.ts";
import { HEARD_CASES } from "./heard-judge-set.ts";

/** What the judge would be sent, without asking anybody. */
async function sent({ asked, date }: ReturnType<typeof planned>[number]): Promise<string> {
  let body = "";
  const judge = createHeardJudge({
    apiKey: "invented",
    today: () => date,
    fetch: (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json({ answers: [] });
    }) as typeof fetch,
  });
  const results = asked.results.map(({ text, known }) => ({ text, ...known }));
  await judge({ dialogue: asked.dialogue, results, isSilent: false });
  return body;
}

test("no request is planned twice, and every date that the judge is told is asked on", async () => {
  const [first] = DATES;
  for (const asked of HEARD_CASES) {
    const asks = planned([asked], DATES);
    const bodies = await Promise.all(asks.map(sent));
    expect(new Set(bodies).size).toBe(asks.length);

    const isDayRead = (await sent({ asked, date: "a day of its own", isOnAll: true })).includes(
      "a day of its own",
    );
    expect(asks).toHaveLength(isDayRead && !asked.today ? DATES.length : 1);
    // One date asks each once, on the day that it has always been asked on.
    expect(planned([asked], [first])).toMatchObject([{ asked, date: asked.today ?? first }]);
  }
});

test("a moment that is asked on every date names none", () => {
  const month =
    /\d (?:de )?(?:january|february|march|april|may|june|july|august|september|october|november|december|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/iu;
  const asked = planned(HEARD_CASES, DATES).filter(({ isOnAll }) => !isOnAll);
  expect(asked.length).toBeGreaterThan(DATES.length);
  for (const { asked: moment } of asked)
    for (const { text } of [...moment.dialogue, ...moment.results]) expect(text).not.toMatch(month);
});

test("every moment has a name of its own, so that its dates are not mixed up with others", () => {
  const names = HEARD_CASES.map(({ group, language, name }) => `${group} ${language} ${name}`);
  expect(new Set(names).size).toBe(names.length);
});

test("the dates are fixed, real and on days of their own", () => {
  const days = DATES.map((date) => {
    const [weekday] = date.split(",");
    expect(new Date(`${date} 12:00 UTC`).toLocaleDateString("en-US", LONG)).toBe(date);
    return weekday!;
  });
  expect(new Set(days).size).toBe(DATES.length);
  expect(days).not.toContain("Friday");
});
const LONG = {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
} as const;

const [one, two, three] = DATES;
const row = (
  of: string,
  effect: string,
  date?: string,
  closed?: number,
): Row & { closed?: number } => ({
  of,
  expected: "left told",
  effect,
  ...(date && { date }),
  ...(closed !== undefined && { closed }),
});
const ROWS = [
  row("the vet", "right"),
  row("the choir", "right", one, 0.9),
  row("the choir", "REPEATED", two, 0.41),
  row("the choir", "right", three, 0.85),
  row("the ferry", "right", one, 0.9),
  row("the ferry", "right", two, 0.8),
  row("the ferry", "right", three, 0.9),
];

test("a count is the least and the most on any date, with what holds for all of them", () => {
  expect(counted(ROWS, ["right", "REPEATED", "LOST"], [one, two, three])).toEqual({
    "left told": { right: "2–3", REPEATED: "0–1", LOST: "0" },
  });
});

test("on one date it is one number, and it says so", () => {
  const rows = ROWS.filter(({ date }) => date === undefined || date === one);
  expect(counted(rows, ["right", "REPEATED"], [one])).toEqual({
    "left told": { right: "3", REPEATED: "0" },
  });
  expect(basisOf([one])).toContain(`ON ONE DATE ONLY, ${one}`);
  expect(basisOf([one])).toContain("--dates");
  expect(basisOf(DATES)).toContain("Over 5 dates");
});

test("what came out differently is named, with its spread", () => {
  expect(differing(ROWS)).toEqual({
    asked: 2,
    lines: ["the choir: right 2, REPEATED 1, closed 0.41–0.90"],
  });
});
