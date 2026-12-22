import { expect, test } from "bun:test";
import { createErrandJudge } from "./intent.ts";

test("one request selects an outcome and a real source turn, without tool access", async () => {
  const input = {
    goal: "Averigua si hay mesa",
    turns: [
      { speaker: "assistant" as const, text: "¿Hay mesa?" },
      { speaker: "venue" as const, text: "Queda una." },
    ],
  };
  let calls = 0;
  const judge = (choice: string, confidence: number, source: string) =>
    createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_url, opts) => {
        calls++;
        const body = JSON.parse(String(opts?.body));
        expect(body.questions).toHaveLength(3);
        expect(body.tools).toBeUndefined();
        return Response.json({
          answers: [
            { choice, confidence },
            { choice: source, confidence: 1 },
            { choice: "no", confidence: 1 },
          ],
        });
      }) as typeof fetch,
    })(input);
  expect(await judge("answered", 0.99, "turn_1")).toEqual({ verdict: "answered", evidence: 1 });
  expect(calls).toBe(1);
  expect(await judge("agreed", 0.4, "turn_1")).toBeUndefined();
  expect(await judge("agreed", 1, "turn_0")).toBeUndefined();
  expect(await judge("outside", 1, "turn_88")).toBeUndefined();
  expect(await judge("possible", 1, "turn_0")).toEqual({ verdict: "possible", evidence: 0 });
});

test("one review chooses a specific offer within a venue turn", async () => {
  const prices = [
    { turn: 0, value: "22 euros por persona", segment: "Marisco 22 euros por persona." },
    { turn: 0, value: "16 euros por persona", segment: "Valenciana 16 euros por persona." },
  ];
  let calls = 0;
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      calls++;
      const body = JSON.parse(String(opts?.body));
      expect(body.questions.map((q: { name: string }) => q.name)).toEqual([
        "outcome",
        "evidence",
        "quote",
      ]);
      return Response.json({
        answers: ["answered", "turn_0", "price_0"].map((choice) => ({ choice, confidence: 1 })),
      });
    }) as typeof fetch,
  });
  const result = await judge({
    goal: "Averigua a cómo sale la de marisco. Sin encargar.",
    turns: [{ speaker: "venue", text: prices.map((p) => p.segment).join(" ") }],
    prices,
  });
  expect(result?.price).toEqual(prices[0]);
  expect(calls).toBe(1);
});
test("one request selects the price and conditions independently of punctuation and broader plans", async () => {
  const segment =
    "Marisco 22 euros mínimo dos con una hora de aviso y valenciana 22 euros mínimo cuatro con tres horas de aviso";
  let calls = 0;
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      calls++;
      const body = JSON.parse(String(opts?.body));
      expect(body.questions.map((q: { name: string }) => q.name)).toEqual([
        "outcome",
        "evidence",
        "quote",
        "minimum",
        "notice",
        "objective",
      ]);
      return Response.json({
        answers: ["answered", "turn_0", "price_0", "term_0", "term_2", "continue"].map(
          (choice) => ({ choice, confidence: 1 }),
        ),
      });
    }) as typeof fetch,
  });
  const result = await judge({
    goal: "Averigua precio y condiciones de marisco",
    authority: "information",
    privateObjective: { objective: "Compare two venues", evidence: [] },
    turns: [{ speaker: "venue", text: segment }],
    prices: [
      { turn: 0, segment, value: "22 euros" },
      { turn: 0, segment, value: "22 euros" },
    ],
    conditions: [
      { turn: 0, kind: "minimum", value: "mínimo dos" },
      { turn: 0, kind: "minimum", value: "mínimo cuatro" },
      { turn: 0, kind: "notice", value: "con una hora de aviso" },
      { turn: 0, kind: "notice", value: "con tres horas de aviso" },
    ],
  });
  expect(calls).toBe(1);
  expect(result).toMatchObject({
    verdict: "answered",
    objectiveResolved: false,
    conditions: {
      minimum: { turn: 0, value: "mínimo dos" },
      notice: { turn: 0, value: "con una hora de aviso" },
    },
  });
});
test("an advance order can be required without a usable duration", async () => {
  const review = await createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const body = JSON.parse(String(opts?.body));
      expect(body.questions.map((q: { name: string }) => q.name)).toEqual([
        "outcome",
        "evidence",
        "notice",
      ]);
      return Response.json({
        answers: ["answered", "turn_0", "required"].map((choice) => ({ choice, confidence: 1 })),
      });
    }) as typeof fetch,
  })({
    goal: "¿Hay que encargarla?",
    noticeRequested: true,
    turns: [{ speaker: "venue", text: "Los encargos se cierran cuando cierra cocina la víspera." }],
  });
  expect(review).toMatchObject({ noticeRequired: true, conditions: { notice: null } });
});

test.each([0.4, 0.99])(
  "retain uncertain additional venue details at confidence %s",
  async (confidence) => {
    const review = await createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const body = JSON.parse(String(opts?.body));
        const selections: Record<string, string> = {
          outcome: "answered",
          evidence: "turn_0",
          quote: "price_0",
          include_0: "omit",
          include_1: "omit",
        };
        return Response.json({
          answers: body.questions.map(({ name }: { name: string }) => ({
            choice: selections[name],
            confidence: name === "include_1" ? confidence : 1,
          })),
        });
      }) as typeof fetch,
    })({
      goal: "Check repair cost and pickup",
      authority: "status",
      turns: [
        { speaker: "venue", text: "It costs 30 euros." },
        { speaker: "venue", text: "Bring your ticket." },
      ],
      prices: [{ turn: 0, value: "30 euros" }],
    });
    expect(review?.verdict).toBe("answered");
    expect(review?.supportingTurns ?? []).toEqual(confidence < 0.75 ? [1] : []);
  },
);

test.each(["price_1_each", "price_1_total", "none", "price_1"])(
  "bind the group basis to a selected price or abstain: %s",
  async (choice) => {
    const prices = [
      { turn: 0, value: "4 euros", segment: "El suplemento son 4 euros." },
      { turn: 0, value: "24 euros", segment: "El arroz son 24 euros." },
    ];
    const result = await createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const body = JSON.parse(String(opts?.body));
        expect(body.questions[2].choices.map((v: { value: string }) => v.value)).toEqual([
          "none",
          "price_0_each",
          "price_0_total",
          "price_1_each",
          "price_1_total",
        ]);
        return Response.json({
          answers: ["answered", "turn_0", choice].map((answer) => ({
            choice: answer,
            confidence: 1,
          })),
        });
      }) as typeof fetch,
    })({
      goal: "Consulta el precio para dos",
      partySize: 2,
      turns: [{ speaker: "venue", text: prices.map((p) => p.segment).join(" ") }],
      prices,
    });
    if (choice === "price_1_each" || choice === "price_1_total") {
      expect(result?.price).toEqual(prices[1]);
      expect(result?.priceBasis).toBe(choice === "price_1_each" ? "each" : "total");
    } else expect(result?.price ?? null).toBeNull();
  },
);

test.each([
  ["shorten", 1, "con cuatro horas de aviso"],
  ["shorten", 0.4, "con cuatro horas de aviso te la podemos preparar"],
  ["keep", 1, "con cuatro horas de aviso te la podemos preparar"],
] as const)(
  "notice display choice %s at %s cannot invalidate a confirmed term",
  async (choice, confidence, expected) => {
    const value = "con cuatro horas de aviso te la podemos preparar";
    const review = await createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const { questions } = JSON.parse(String(opts?.body));
        expect(questions.map((q: { name: string }) => q.name)).toEqual([
          "outcome",
          "evidence",
          "notice",
          "notice_excerpt_0",
          "objective",
        ]);
        return Response.json({
          answers: ["answered", "turn_0", "term_0", choice, "resolved"].map((item, i) => ({
            choice: item,
            confidence: i === 3 ? confidence : 1,
          })),
        });
      }) as typeof fetch,
    })({
      goal: "How much notice?",
      turns: [{ speaker: "venue", text: value }],
      conditions: [{ turn: 0, kind: "notice", value, excerpt: "con cuatro horas de aviso" }],
      privateObjective: { objective: "Get the lead time", evidence: [] },
    });
    expect(review?.conditions?.notice?.value).toBe(expected);
    expect(review?.objectiveResolved).toBe(true);
  },
);

test("repeated notice in one venue turn gives one choice without conflating different sources", async () => {
  const turns = [
    {
      speaker: "venue" as const,
      text: "Con cinco horas de antelación, eso, con cinco horas de antelación",
    },
    { speaker: "venue" as const, text: "Con cinco horas de antelación" },
  ];
  const value = "Con cinco horas de antelación";
  let ids: string[] = [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { questions } = JSON.parse(String(opts?.body));
      ids = questions
        .find((q: { name: string }) => q.name === "notice")
        .choices.map((c: { value: string }) => c.value);
      return Response.json({
        answers: ["answered", "turn_0", "term_0", "omit", "omit"].map((choice) => ({
          choice,
          confidence: 1,
        })),
      });
    }) as typeof fetch,
  });
  const result = await judge({
    goal: "Aviso necesario",
    turns,
    conditions: [
      { turn: 0, kind: "notice", value },
      { turn: 0, kind: "notice", value: value.toLowerCase() },
      { turn: 1, kind: "notice", value },
    ],
  });
  expect(ids).toEqual(["none", "required", "term_0", "term_1"]);
  expect(result?.conditions?.notice).toEqual({ turn: 0, value });
});
