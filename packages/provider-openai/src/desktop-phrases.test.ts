import { expect, test } from "bun:test";
import { DESKTOP_PHRASES, type DesktopPhrase } from "./desktop-phrases.ts";
import { createDecisionsClassifier } from "./intent.ts";

const judge = (answers: unknown[]) => {
  const bodies: Array<{ questions: Array<{ name: string; choices: Array<{ value: string }> }> }> =
    [];
  const fetcher = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ answers });
  }) as unknown as typeof fetch;
  return { bodies, classify: createDecisionsClassifier({ apiKey: "dummy-key", fetch: fetcher }) };
};

const request = (onDesktopPhrase: (phrase: DesktopPhrase) => void) => ({
  dialogue: [{ role: "user" as const, text: "Could you take it down a bit?" }],
  desktopMode: "on" as const,
  desktopPhrases: true,
  onDesktopPhrase,
});

test("the turn judge names a simple command in the same request as the intent", async () => {
  const named: DesktopPhrase[] = [];
  const { bodies, classify } = judge([
    { choice: "desktop", confidence: 0.95 },
    { choice: "scroll_down", confidence: 0.9 },
  ]);
  expect(await classify(request((phrase) => named.push(phrase)))).toBe("desktop");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]!.questions.map(({ name }) => name)).toEqual(["intent", "instant", "called_off"]);
  expect(bodies[0]!.questions[1]!.choices.map(({ value }) => value)).toEqual([
    "none",
    ...Object.keys(DESKTOP_PHRASES),
  ]);
  expect(named).toEqual([{ kind: "scroll", direction: "down", amount: "step" }]);
});

test.each([
  ["a doubtful command", "desktop", "reload", 0.6],
  ["no command", "desktop", "none", 0.99],
  ["a command without a desktop verdict", "visual", "back", 0.99],
  ["an unknown name", "desktop", "format_disk", 0.99],
])("%s runs nothing", async (_name, intent, instant, confidence) => {
  const named: DesktopPhrase[] = [];
  const { classify } = judge([
    { choice: intent, confidence: 0.95 },
    { choice: instant, confidence },
  ]);
  await classify(request((phrase) => named.push(phrase)));
  expect(named).toEqual([]);
});

test("commands are only asked about when the host can run them", async () => {
  const { bodies, classify } = judge([{ choice: "desktop", confidence: 0.95 }]);
  await classify({ dialogue: [{ role: "user", text: "Scroll down." }], desktopMode: "on" });
  await classify({
    dialogue: [{ role: "user", text: "Scroll down." }],
    desktopMode: "read",
    desktopPhrases: true,
  });
  expect(bodies.map(({ questions }) => questions.map(({ name }) => name))).toEqual([
    ["intent", "called_off"],
    ["intent", "called_off"],
  ]);
});
test.each(["ordinary", "fresh", "poll"] as const)(
  "the turn classifier supplies desktop lookup mode %s without a second request",
  async (mode) => {
    const { bodies, classify } = judge([
      { choice: "desktop", confidence: 0.99 },
      { choice: "none", confidence: 1 },
      { choice: mode, confidence: 0.97 },
    ]);
    const modes: string[] = [];
    await classify({ ...request(() => {}), onLookupMode: (choice) => modes.push(choice) });
    expect(modes).toEqual([mode]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.questions.map((q) => q.name)).toEqual([
      "intent",
      "instant",
      "lookup",
      "called_off",
    ]);
  },
);
