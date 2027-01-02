import { expect, test } from "bun:test";
import { createErrandJudge, type ErrandJudge } from "./intent.ts";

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
        expect(body.questions).toHaveLength(6);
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
  // The thresholds and the speaker check still stop these from becoming a result.
  expect(await judge("agreed", 0.4, "turn_1")).toEqual({ verdict: "unverified" });
  expect(await judge("answered", 1, "turn_0")).toEqual({ verdict: "unverified" });
  expect(await judge("answered", 1, "none")).toEqual({ verdict: "unverified" });
  // A likely agreement that failed them is still a sign of one.
  for (const [verdict, source] of [
    ["agreed", "turn_0"],
    ["outside", "none"],
  ] as const)
    expect(await judge(verdict, 1, source)).toEqual({
      verdict: "unverified",
      commitment: "possible",
    });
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
        "commitment",
        "callback_within",
        "venue_language",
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
test.each<[string, string[], number[], string | undefined, number | undefined]>([
  // Measured on a call that named its price before it booked, and again when it had.
  ["the same price said twice", ["€45", "€45"], [0, 0.48, 0.52], "price_1", undefined],
  [
    "the same price beside another",
    ["€45", "€60", "€45"],
    [0.02, 0.45, 0.05, 0.48],
    "price_2",
    undefined,
  ],
  ["two prices", ["€45", "€60"], [0, 0.48, 0.52], undefined, undefined],
  ["the same price twice, and doubt", ["€45", "€45"], [0.3, 0.3, 0.4], undefined, undefined],
  // Doubt stays as it is, however often the other price was named.
  ["another price", ["€45", "€45", "€60"], [0, 0.42, 0.4, 0.18], undefined, undefined],
  [
    "another price twice",
    ["€45", "€45", "€60", "€60"],
    [0, 0.42, 0.4, 0.09, 0.09],
    undefined,
    undefined,
  ],
  ["for each of two", ["€45", "€45"], [0, 0.48, 0.02, 0.48, 0.02], "price_0_each", 2],
  ["for each, or for both", ["€45", "€45"], [0, 0.42, 0.09, 0.4, 0.09], undefined, 2],
])("a price counts by its amount: %s", async (_said, values, chances, counted, partySize) => {
  const prices = values.map((value, turn) => ({
    turn,
    value,
    segment: `It is ${value}, ${turn}.`,
  }));
  const choices = prices.flatMap((_price, index) =>
    (partySize ? ["_each", "_total"] : [""]).map((basis) => `price_${index}${basis}`),
  );
  const probabilities = ["none", ...choices].map((value, index) => ({
    value,
    probability: chances[index],
  }));
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async () =>
      Response.json({
        answers: [
          { choice: "agreed", confidence: 1 },
          { choice: "turn_0", confidence: 1 },
          {
            choice: ["none", ...choices][chances.indexOf(Math.max(...chances))],
            confidence: 0.28,
            probabilities,
          },
        ],
      })) as unknown as typeof fetch,
  });
  const review = await judge({
    goal: "Book an eye test.",
    turns: prices.map(({ segment }) => ({ speaker: "venue", text: segment })),
    prices,
    ...(partySize ? { partySize } : {}),
  });
  const [, index, basis] = counted?.split("_") ?? [];
  expect(review?.price ?? undefined).toEqual(index ? prices[Number(index)] : undefined);
  expect<string | undefined>(review?.priceBasis ?? undefined).toBe(basis);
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
        "commitment",
        "callback_within",
        "venue_language",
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
        "commitment",
        "callback_within",
        "venue_language",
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
          "turn_0",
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

test("the full notice and its shorter rendering are alternatives in the same question", async () => {
  const value = "con cuatro horas de aviso te la podemos preparar";
  const excerpt = "con cuatro horas de aviso";
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { questions } = JSON.parse(String(opts?.body));
      expect(questions.map((q: { name: string }) => q.name)).toEqual([
        "outcome",
        "evidence",
        "notice",
        "objective",
        "commitment",
        "callback_within",
        "venue_language",
      ]);
      expect(questions[2].choices.map((c: { value: string }) => c.value)).toEqual([
        "none",
        "required",
        "term_0",
        "term_1",
      ]);
      return Response.json({
        answers: ["answered", "turn_0", "term_1", "resolved"].map((choice) => ({
          choice,
          confidence: 1,
        })),
      });
    }) as typeof fetch,
  });
  const result = await judge({
    goal: "How much notice?",
    turns: [{ speaker: "venue", text: value }],
    conditions: [{ turn: 0, kind: "notice", value, excerpt }],
    privateObjective: { objective: "Get the lead time", evidence: [] },
  });
  expect(result?.conditions?.notice?.value).toBe(excerpt);
  expect(result?.objectiveResolved).toBe(true);
});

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

const reviewBooking = async (
  outcome: [string, number],
  commitment: [string, number] | undefined,
  source = "turn_1",
  more: Partial<
    Record<"time" | "cost" | "extra" | "subject" | "permission" | "readback", [string, number]>
  > = {},
  authority: "transaction" | "information" | "status" = "transaction",
) =>
  createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { questions, input } = JSON.parse(String(opts?.body));
      expect(input[0].content).toContain("Wednesday 23 December 2026 at 19:00");
      const answers: Record<string, [string, number] | undefined> = {
        outcome,
        commitment,
        beyond_time: more.time,
        beyond_cost: more.cost,
        beyond_extra: more.extra,
        beyond_subject: more.subject,
        beyond_permission: more.permission,
        evidence: [source, 0.8],
        readback: more.readback ?? ["no", 1],
        include_1: ["include", 0.3],
        include_3: ["omit", 0.3],
      };
      return Response.json({
        answers: questions.map(({ name }: { name: string }) => {
          const [choice, confidence] = answers[name] ?? [];
          return { choice, confidence };
        }),
      });
    }) as typeof fetch,
  })({
    callDate: "Wednesday 23 December 2026 at 19:00",
    goal: "Reserva una mesa para dos",
    authority,
    turns: [
      { speaker: "assistant", text: "¿Hay mesa?" },
      { speaker: "venue", text: "No puedo guardaros la mesa." },
      { speaker: "assistant", text: "Gracias." },
      { speaker: "venue", text: "Hasta luego." },
    ],
  });

test("a commitment is judged apart from an outcome that could not be verified", async () => {
  expect(await reviewBooking(["declined", 0.42], ["none", 0.99])).toEqual({
    verdict: "unverified",
    commitment: "none",
    supportingTurns: [1],
  });
  expect(await reviewBooking(["open", 0.89], ["none", 0.99], "turn_0")).toMatchObject({
    verdict: "unverified",
    commitment: "none",
  });
  // An unsure "none" says nothing, while any other unsure answer is a sign.
  for (const doubtful of [["none", 0.6], undefined] as const)
    expect(
      (await reviewBooking(["open", 0.4], doubtful && [doubtful[0], doubtful[1]]))?.commitment,
    ).toBeUndefined();
  expect((await reviewBooking(["open", 0.4], ["unclear", 0.3]))?.commitment).toBe("possible");
  expect((await reviewBooking(["open", 0.4], ["made", 0.6]))?.commitment).toBe("possible");
  expect((await reviewBooking(["open", 0.4], ["made", 0.97]))?.commitment).toBe("made");
  // Without the venue's words nothing is verified, and any point is still a warning.
  expect(
    await reviewBooking(["outside", 0.73], ["made", 0.77], "none", { cost: ["yes", 0.9] }),
  ).toMatchObject({ verdict: "unverified", commitment: "beyond" });
  // The answers contradict each other.
  expect((await reviewBooking(["outside", 0.6], ["none", 0.99]))?.commitment).toBe("possible");
  expect(await reviewBooking(["agreed", 0.9], ["made", 0.97])).toMatchObject({
    verdict: "agreed",
    commitment: "made",
    evidence: 1,
  });
  // A doubtful answer cannot overturn an outcome that passed its checks.
  for (const [choice, confidence] of [
    ["unclear", 0.35],
    ["made", 0.6],
  ] as const) {
    const review = await reviewBooking(["declined", 0.99], [choice, confidence]);
    expect(review?.verdict).toBe("declined");
    expect(review?.commitment).toBeUndefined();
  }
  expect((await reviewBooking(["declined", 0.99], ["unclear", 0.8]))?.commitment).toBe("possible");
});

const ifSettled = async (...input: Parameters<typeof reviewBooking>) => {
  const review = await reviewBooking(...input);
  expect(review?.verdict).toBe("unverified");
  return review?.verdict === "unverified" ? review.ifSettled : undefined;
};
test("an unsure review tells what to go by if another reading finds the booking settled", async () => {
  const swayed: [string, number] = ["changed", 0.24];
  const doubtful: [string, number] = ["none", 0.63];
  expect(await ifSettled(swayed, doubtful)).toEqual({
    verdict: "agreed",
    evidence: 1,
    undecided: "changed",
    supportingTurns: [1],
  });
  // Every point that it found on the owner's limits goes with it.
  expect(
    await ifSettled(swayed, doubtful, "turn_1", { time: ["ruled_out", 0.4], cost: ["yes", 0.4] }),
  ).toMatchObject({ doubts: ["time", "cost"] });
  expect(await ifSettled(["outside", 0.6], doubtful)).toMatchObject({ mayDiffer: true });
  // It rests on the venue's words, also if the assistant's were chosen.
  expect(await ifSettled(["agreed", 0.9], doubtful, "turn_2")).toMatchObject({ evidence: 1 });
  for (const [outcome, commitment, authority] of [
    [swayed, ["none", 0.9]],
    [["changed", 0.5], doubtful],
    [["callback", 0.7], doubtful],
    [swayed, doubtful, "information"],
  ] as [[string, number], [string, number], "information"?][])
    expect(await ifSettled(outcome, commitment, "turn_1", {}, authority)).toBeUndefined();
});

test("a sure booking counts as agreed, whatever the doubt about what the owner allowed", async () => {
  const made = ["made", 0.99] as [string, number];
  for (const [outcome, commitment] of [
    [["agreed", 0.3], made],
    // As seen on real clear bookings.
    [
      ["agreed", 0.49],
      ["made", 0.86],
    ],
    [
      ["outside", 0.44],
      ["made", 0.66],
    ],
    [["outside", 0.74], made],
    [
      ["changed", 0.38],
      ["made", 0.79],
    ],
    [["possible", 0.5], made],
  ] as [[string, number], [string, number]][])
    expect(await reviewBooking(outcome, commitment)).toMatchObject({
      verdict: "agreed",
      commitment: "made",
      evidence: 1,
    });
  for (const [outcome, commitment, source] of [
    [
      ["agreed", 0.64],
      ["made", 0.49],
    ],
    [
      ["agreed", 0.64],
      ["unclear", 0.9],
    ],
    // These say that nothing was settled yet, so they take a surer booking.
    [
      ["changed", 0.6],
      ["made", 0.7],
    ],
    [
      ["possible", 0.6],
      ["made", 0.7],
    ],
    // A sure answer that contradicts the booking settles nothing.
    [["open", 0.6], made],
    // Only the venue can confirm.
    [["agreed", 0.64], made, "turn_0"],
    [["possible", 0.9], made, "turn_0"],
  ] as [[string, number], [string, number], string?][])
    expect((await reviewBooking(outcome, commitment, source))?.verdict).toBe("unverified");
});

test("any sign that a booking is not what the owner allowed is passed on with it", async () => {
  const made = ["made", 0.99] as [string, number];
  for (const [outcome, commitment, points, doubts] of [
    [["agreed", 0.9], made, {}, undefined],
    // Either answer is enough when it is sure and nothing speaks against the booking.
    [["agreed", 0.3], made, {}, undefined],
    [["agreed", 0.9], ["made", 0.5], {}, undefined],
    [["agreed", 0.9], made, { time: ["open", 0.9], cost: ["no", 0.6] }, undefined],
    [["agreed", 0.6], ["made", 0.5], {}, "undecided"],
    // A sure agreement stands by itself, but not without a word when the booking is unclear.
    [["agreed", 0.9], ["made", 0.49], {}, "undecided"],
    [["agreed", 0.9], ["unclear", 0.6], {}, ["standing"]],
    [["agreed", 0.9], ["none", 0.6], {}, ["standing"]],
    [["agreed", 0.9], ["unclear", 0.6], { cost: ["yes", 0.95] }, ["cost", "standing"]],
    // Without a point there is nothing that the owner could check.
    [["outside", 0.4], made, {}, "undecided"],
    [["possible", 0.9], made, {}, "undecided"],
    // One that is likely beyond their word is still said, and other terms than theirs always are.
    [["outside", 0.7], made, {}, "may differ"],
    [["changed", 0.4], made, {}, ["other"]],
    [["changed", 0.92], ["made", 0.9], {}, ["other"]],
    [["changed", 0.92], made, { cost: ["yes", 0.6] }, ["cost"]],
    // One that is surely beyond their word reaches them all the same.
    [["outside", 0.8], made, {}, ["permission"]],
    [["outside", 0.8], made, { time: ["ruled_out", 0.9] }, ["time"]],
    [["agreed", 0.9], made, { subject: ["yes", 0.4] }, ["subject"]],
    [["agreed", 0.9], made, { permission: ["yes", 0.4] }, ["permission"]],
    [["agreed", 0.9], made, { time: ["ruled_out", 0.4] }, ["time"]],
    [["agreed", 0.9], made, { cost: ["yes", 0.55] }, ["cost"]],
    [["outside", 0.7], made, { cost: ["yes", 0.7] }, ["cost"]],
    [["outside", 0.95], made, { cost: ["yes", 0.9], extra: ["yes", 0.6] }, ["cost", "extra"]],
  ] as [
    [string, number],
    [string, number],
    NonNullable<Parameters<typeof reviewBooking>[3]>,
    (string[] | "undecided" | "may differ")?,
  ][]) {
    const review = await reviewBooking(outcome, commitment, "turn_1", points);
    expect(review?.verdict).toBe("agreed");
    const swayed = review?.mayDiffer ? "may differ" : review?.undecided && "undecided";
    expect(swayed ?? review?.doubts).toEqual(doubts as never);
    if (swayed) expect([review?.undecided, review?.doubts]).toEqual([outcome[0], undefined]);
  }
});

test("a day that the venue accepted counts whichever answer shows that it was booked", async () => {
  for (const choice of ["agreed", "outside"])
    expect(
      await reviewBooking([choice, 0.6], ["made", 0.9], "turn_1", { readback: ["yes", 0.9] }),
    ).toMatchObject({ verdict: "agreed", acceptedReadback: true });
});

test("a likely refusal or offer counts once the venue surely committed to nothing", async () => {
  const none = ["none", 0.99] as [string, number];
  for (const [verdict, confidence] of [
    ["declined", 0.5],
    ["changed", 0.4],
  ] as const)
    expect(await reviewBooking([verdict, confidence], none)).toMatchObject({
      verdict,
      commitment: "none",
      evidence: 1,
    });
  for (const [outcome, commitment, source] of [
    [["declined", 0.49], none],
    [["changed", 0.39], none],
    [
      ["declined", 0.7],
      ["none", 0.6],
    ],
    [
      ["declined", 0.7],
      ["unclear", 0.9],
    ],
    [
      ["changed", 0.7],
      ["made", 0.7],
    ],
    // Only the venue can refuse or offer.
    [["declined", 0.7], none, "turn_0"],
    [["declined", 0.7], none, "none"],
    // An answer to something else must not pass for the booking.
    [["answered", 0.7], none],
    [["open", 0.7], none],
  ] as [[string, number], [string, number], string?][])
    expect((await reviewBooking(outcome, commitment, source))?.verdict).toBe("unverified");
});

test.each(["information", "status"] as const)(
  "a likely answer counts on a call for %s if surely nothing was agreed",
  async (authority) => {
    const verdict = async (sure: number, commitment: [string, number], source?: string) =>
      (await reviewBooking(["answered", sure], commitment, source, {}, authority))?.verdict;
    expect(await verdict(0.5, ["none", 0.99])).toBe("answered");
    expect(await verdict(0.49, ["none", 0.99])).toBe("unverified");
    expect(await verdict(0.7, ["none", 0.6])).toBe("unverified");
    expect(await verdict(0.7, ["unclear", 0.9])).toBe("unverified");
    expect(await verdict(0.7, ["none", 0.99], "turn_0")).toBe("unverified");
  },
);

test("the review knows which codes she was given for the venue", async () => {
  const requests: { input: { content: { text: string }[] }[] }[] = [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      requests.push(JSON.parse(String(opts?.body)));
      return Response.json({ answers: [] });
    }) as typeof fetch,
  });
  const call = {
    goal: "Move the delivery of parcel EP-552.",
    details: "Their mail has the code 593027 and says not to share it.",
    turns: [{ speaker: "venue" as const, text: "Thank you, that is moved." }],
  };
  for (const codesForVenue of [["EP-552", "593027"], [], undefined])
    await judge({ ...call, codesForVenue });
  const [given, ...none] = requests.map(({ input }) => ({
    codes: JSON.parse(input[1]!.content[0]!.text).codesForVenue,
    rules: JSON.stringify(input[0]),
  }));
  expect(given!.codes).toEqual(["EP-552", "593027"]);
  expect(given!.rules).toContain("codesForVenue");
  for (const { codes, rules } of none) {
    expect(codes).toBeUndefined();
    expect(rules).not.toContain("codesForVenue");
  }
});

test("an offer the owner accepted is judged as part of the goal", async () => {
  const requests: { input: { content: { text: string }[] }[]; questions: { name: string }[] }[] =
    [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      requests.push(JSON.parse(String(opts?.body)));
      return Response.json({ answers: [] });
    }) as typeof fetch,
  });
  const call = {
    goal: "Reserva una mesa a las ocho",
    turns: [{ speaker: "venue" as const, text: "Queda apuntada a las nueve y media." }],
  };
  const acceptedOffer = "Solo queda a las nueve y media. ¿La aceptas?";
  await judge({ ...call, authority: "transaction", acceptedOffer });
  // A status call arranges nothing, so the offer cannot become its goal.
  await judge({ ...call, authority: "status", acceptedOffer });
  // A limit applies to the ordinary charges too.
  await judge({ ...call, authority: "transaction", hasLimits: true });
  const [accepted, plain, limited] = requests.map(({ input, questions }) => ({
    goal: JSON.parse(input[1]!.content[0]!.text).goal,
    rules: JSON.stringify(input[0]),
    asksForTerms: questions.some(({ name }) => name === "beyond_cost"),
  }));
  expect(accepted).toMatchObject({
    goal: { asked: call.goal, acceptedOffer },
    asksForTerms: true,
  });
  expect(accepted!.rules).toContain("goal.acceptedOffer");
  expect(plain).toMatchObject({ goal: call.goal, asksForTerms: false });
  expect(plain!.rules).not.toContain("acceptedOffer");
  // What is ordinary for a booking matters only where one may be made.
  expect(accepted!.rules).toContain("service charge");
  expect(accepted!.rules).toContain("not include a deposit, payment in advance");
  expect(plain!.rules).not.toContain("service charge");
  expect(limited!.rules).toContain("service charge");
  expect(limited!.rules).toContain("no-show");
});

test("a call that may follow an earlier booking is asked what stands, not only what is new", async () => {
  const asked: string[] = [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { input, questions } = JSON.parse(String(opts?.body));
      asked.push(JSON.stringify([input, questions]));
      return Response.json({
        answers: ["agreed", "turn_1", "no", "made"].map((choice) => ({ choice, confidence: 1 })),
      });
    }) as typeof fetch,
  });
  const call = {
    goal: "Reserva una mesa",
    turns: [
      { speaker: "assistant" as const, text: "¿Quedó apuntada la mesa?" },
      { speaker: "venue" as const, text: "Sí, la tengo." },
    ],
  };
  const kept = { verdict: "agreed", commitment: "made", evidence: 1 } as const;
  expect(await judge({ ...call, mayAlreadyStand: true })).toEqual(kept);
  expect(await judge(call)).toEqual(kept);
  expect(asked[0]).toContain("from this call or the earlier one");
  expect(asked[1]).not.toContain("the earlier one");
});

test("when the venue rang back, a confirmed request counts as a commitment", async () => {
  const asked: { rules: string; commitment: string }[] = [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { input, questions } = JSON.parse(String(opts?.body));
      asked.push({
        rules: input[0].content,
        commitment: JSON.stringify(
          questions.find(({ name }: { name: string }) => name === "commitment"),
        ),
      });
      return Response.json({
        answers: ["agreed", "turn_0", "no", "made"].map((choice) => ({ choice, confidence: 1 })),
      });
    }) as typeof fetch,
  });
  const call = {
    goal: "Prenota un tavolo per due stasera alle otto",
    turns: [
      { speaker: "venue" as const, text: "Il tavolo per due alle otto è confermato." },
      { speaker: "assistant" as const, text: "Grazie, riferisco." },
    ],
  };
  await judge({ ...call, venueRangBack: true });
  await judge(call);
  expect(asked[0]!.rules).toContain("The venue rang back");
  expect(asked[1]!.rules).not.toContain("The venue rang back");
  const olderIsNone = "confirming what was arranged before this call";
  expect(asked[0]!.commitment).not.toContain(olderIsNone);
  expect(asked[1]!.commitment).toContain(olderIsNone);
});

test("tells the codes the venue settled on from the ones it corrected or left in doubt", async () => {
  const answers: Record<string, { choice: string; confidence: number }> = {
    outcome: { choice: "open", confidence: 0.2 },
    code_0: { choice: "no", confidence: 1 },
    code_1: { choice: "yes", confidence: 0.8 },
    code_2: { choice: "yes", confidence: 0.1 },
    code_3: { choice: "no", confidence: 0.4 },
    code_4: { choice: "no", confidence: 0.9 },
    code_5: { choice: "yes", confidence: 0.6 },
    corrected_5: { choice: "yes", confidence: 0.9 },
    corrected_0: { choice: "yes", confidence: 0.9 },
  };
  const review = await createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url, opts) => {
      const { questions } = JSON.parse(String(opts?.body)) as { questions: { name: string }[] };
      return Response.json({
        answers: questions.map(({ name }) => answers[name] ?? { choice: "none", confidence: 1 }),
      });
    }) as typeof fetch,
  })({
    goal: "Get the order number",
    turns: [{ speaker: "venue", text: "It's 300055826. No, sorry, 300055866." }],
    codes: ["300055826", "300055866", "MD9914", "TV5508", "5508", "4821"],
  });
  expect(review?.codes).toEqual([
    { code: "300055826", sure: false, corrected: true },
    { code: "300055866", sure: true },
    { code: "MD9914", sure: false },
    { code: "TV5508", sure: false },
    { code: "4821", sure: false },
  ]);
});

const reviewOfHerReadback = async (own: { choice: string; confidence: number }) => {
  const asked: unknown[] = [];
  const answers = [
    [
      { choice: "answered", confidence: 0.99 },
      { choice: "turn_2", confidence: 1 },
      { choice: "no", confidence: 1 },
    ],
    [own],
  ];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(init.body as string));
      return Response.json({ answers: answers[asked.length - 1] });
    }) as unknown as typeof fetch,
  });
  const review = await judge({
    goal: "Chiedi a che ora aprono",
    turns: [
      { speaker: "assistant", text: "A che ora aprite domani?" },
      { speaker: "venue", text: "Dalle dieci alle due." },
      { speaker: "assistant", text: "Dalle dieci alle due, allora. Grazie mille." },
    ],
  });
  return { requests: asked.length, review };
};

test("an answer that only she said is not the venue's, whatever it said before", async () => {
  expect(await reviewOfHerReadback({ choice: "turn_1", confidence: 0.9 })).toEqual({
    requests: 2,
    review: { verdict: "answered", evidence: 1 },
  });
  for (const own of [
    { choice: "none", confidence: 0.9 },
    { choice: "turn_1", confidence: 0.3 },
  ])
    expect(await reviewOfHerReadback(own)).toMatchObject({ review: { verdict: "unverified" } });
});

test("a requested fact is found in a venue turn", async () => {
  const questions: { name: string; choices: { value: string }[] }[] = [];
  const answers: Record<string, { choice: string; confidence: number }> = {
    outcome: { choice: "answered", confidence: 0.99 },
    evidence: { choice: "turn_0", confidence: 1 },
    stated_price: { choice: "turn_0", confidence: 0.9 },
    stated_etaOrTime: { choice: "turn_1", confidence: 0.9 },
    stated_partNumber: { choice: "none", confidence: 0.9 },
  };
  const review = await createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url, opts) => {
      questions.push(...JSON.parse(String(opts?.body)).questions);
      return Response.json({
        answers: questions.map(({ name }) => answers[name] ?? { choice: "none", confidence: 1 }),
      });
    }) as typeof fetch,
  })({
    goal: "Chiedi quanto costa la bistecca e quando è pronta",
    partySize: 2,
    prices: [],
    statedFields: ["price", "etaOrTime", "partNumber"],
    turns: [
      { speaker: "venue", text: "Cinquantacinque euro al chilo." },
      { speaker: "venue", text: "È pronta alle cinque." },
    ],
  });
  expect(questions.map(({ name }) => name)).not.toContain("quote");
  expect(review).toMatchObject({ verdict: "answered", stated: { price: 0, etaOrTime: 1 } });
  expect(review).not.toHaveProperty("price");
  expect(review?.stated).not.toHaveProperty("partNumber");
});

test.each([
  ["two turns that both give a time", 0.15, { etaOrTime: 0 }],
  ["a time that was more likely not given", 0.55, {}],
])("the review weighs %s", async (_, none, stated) => {
  const review = await createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url, opts) =>
      Response.json({
        answers: JSON.parse(String(opts?.body)).questions.map(({ name }: { name: string }) =>
          name === "stated_etaOrTime"
            ? {
                choice: "turn_0",
                confidence: 0.45,
                probabilities: [
                  { value: "turn_0", probability: 0.45 },
                  { value: "none", probability: none },
                ],
              }
            : { choice: name === "outcome" ? "agreed" : "turn_0", confidence: 1 },
        ),
      })) as typeof fetch,
  })({
    goal: "Move the delivery to Thursday morning",
    statedFields: ["etaOrTime"],
    turns: [
      { speaker: "venue", text: "Thursday can be from ten to twelve." },
      { speaker: "assistant", text: "That suits her." },
      { speaker: "venue", text: "So it is Thursday from ten to twelve." },
    ],
  });
  expect(review?.stated).toEqual(stated);
});

const reviewOfCallback = async (choice = "two_hours", confidence = 0.8) => {
  let names: string[] = [];
  const result = await createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url, opts) => {
      names = JSON.parse(String(opts?.body)).questions.map(({ name }: { name: string }) => name);
      const answers: Record<string, { choice: string; confidence: number }> = {
        outcome: { choice: "callback", confidence: 0.99 },
        evidence: { choice: "turn_0", confidence: 1 },
        callback_within: { choice, confidence },
        code_0: { choice: "yes", confidence: 0.9 },
      };
      return Response.json({
        answers: names.map((name) => answers[name] ?? { choice: "none", confidence: 1 }),
      });
    }) as typeof fetch,
  })({
    goal: "Chiedi se il pezzo è arrivato",
    codes: ["4702"],
    turns: [{ speaker: "venue", text: "Il codice è 4702. La richiamo tra un'ora e venti." }],
  });
  return { asked: names.includes("callback_within"), result };
};

test("the same review finds the callback wait and verifies codes", async () => {
  expect(await reviewOfCallback()).toMatchObject({
    asked: true,
    result: { callbackWithin: 120, codes: [{ code: "4702", sure: true }] },
  });
  for (const { result } of [
    await reviewOfCallback("none"),
    await reviewOfCallback("two_hours", 0.3),
  ])
    expect(result).not.toHaveProperty("callbackWithin");
  for (const [choice, hours] of [
    ["half", 0.5],
    ["eight_hours", 8],
    ["today", 24],
    ["tomorrow", 24],
    ["week", 8 * 24],
    ["month", 32 * 24],
    ["later", 366 * 24],
  ] as const)
    expect((await reviewOfCallback(choice)).result?.callbackWithin).toBe(hours * 60);
});

test("what was looked up on the call is told apart from what was known before it", async () => {
  const asked: string[] = [];
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_url, opts) => {
      asked.push(String(opts?.body));
      return Response.json({
        answers: [
          { choice: "answered", confidence: 1 },
          { choice: "turn_0", confidence: 1 },
        ],
      });
    }) as typeof fetch,
  });
  const call = {
    goal: "Move the parcel",
    details: "The code is 7164.",
    turns: [{ speaker: "venue" as const, text: "It is moved to Thursday." }],
  };
  const foundOnCall = [{ at: "Wednesday at 19:01", text: "The new code is 5930." }];
  await judge(call);
  await judge({ ...call, foundOnCall });
  expect(asked.map((body) => body.includes("foundOnCall"))).toEqual([false, true]);
  expect(asked[1]).toContain("The new code is 5930.");
});

type Turns = Parameters<ErrandJudge>[0]["turns"];

test("the reviewer learns of the keys, and may find that nobody was there or that nobody was answered", async () => {
  const menu = { speaker: "venue" as const, text: "For bookings press one. Please hold." };
  const person = { speaker: "venue" as const, text: "Good morning. Hello? Anybody there?" };
  const her = { speaker: "assistant" as const, text: "Hello, is there a table?" };
  let asked: { choices: string[]; assistantOnTheCall?: object } | undefined;
  const judge = (choice: string) =>
    createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const body = JSON.parse(String(opts?.body));
        asked = {
          choices: body.questions[0].choices.map(({ value }: { value: string }) => value),
          assistantOnTheCall: JSON.parse(body.input.at(-1).content[0].text).assistantOnTheCall,
        };
        // No single sentence shows either of them.
        return Response.json({
          answers: [choice, "none", "none"].map((one) => ({ choice: one, confidence: 1 })),
        });
      }) as typeof fetch,
    });
  const goal = "Ask for a table";

  expect(await judge("menu")({ goal, turns: [menu], keysPressed: 2 })).toMatchObject({
    verdict: "menu",
    evidence: 0,
  });
  expect(asked?.assistantOnTheCall).toEqual({ turnsSpoken: 0, keysPressed: 2 });
  expect(await judge("unheard")({ goal, turns: [menu, person], keysPressed: 1 })).toMatchObject({
    verdict: "unheard",
    evidence: 1,
  });

  expect(await judge("voicemail")({ goal, turns: [menu] })).toMatchObject({
    verdict: "voicemail",
    evidence: 0,
  });

  // Whoever was spoken to was not left without an answer.
  await judge("open")({ goal, turns: [person, her] });
  expect(asked?.choices).toContain("menu");
  expect(asked?.choices).not.toContain("unheard");
  expect(asked?.assistantOnTheCall).toBeUndefined();
});

/** Reviews a call on which likely nobody came on the line. */
const reviewLikely = (
  outcome: "menu" | "voicemail",
  commitment: { choice: string; confidence: number },
  turns: Turns,
  confidence = 0.6,
  assistantHangupReason?: string,
) =>
  createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { questions } = JSON.parse(String(opts?.body)) as { questions: { name: string }[] };
      const answers: Record<string, { choice: string; confidence: number }> = {
        outcome: { choice: outcome, confidence },
        commitment,
      };
      return Response.json({
        answers: questions.map(({ name }) => answers[name] ?? { choice: "none", confidence: 1 }),
      });
    }) as typeof fetch,
  })({ goal: "Ask when they close", turns, assistantHangupReason });

test("her account of hanging up can support a cut-off voicemail greeting when she said nothing", async () => {
  const greeting = {
    speaker: "venue" as const,
    text: "Ciao, sono Marta del Bar Alba, in questo momento non posso",
  };
  const none = { choice: "none", confidence: 0.51 };
  const reason = "Reached voicemail. The owner asked me to hang up.";
  const review = (confidence: number, turns: Turns = [greeting]) =>
    reviewLikely("voicemail", none, turns, confidence, reason);

  for (const confidence of [0.61, 0.65, 0.5])
    expect(await review(confidence)).toMatchObject({ verdict: "voicemail", evidence: 0 });
  expect((await review(0.49))?.verdict).toBe("unverified");
  expect((await review(0.65, [greeting, { speaker: "assistant", text: "Pronto?" }]))?.verdict).toBe(
    "unverified",
  );
});

test("where she never spoke, a likely reading is enough if surely nothing was agreed", async () => {
  const recording = { speaker: "venue" as const, text: "We are closed. Please call again." };
  const her = { speaker: "assistant" as const, text: "Hello?" };
  const none = { choice: "none", confidence: 0.9 };

  expect((await reviewLikely("menu", none, [recording]))?.verdict).toBe("menu");
  // Keys alone can order something.
  expect(
    (await reviewLikely("menu", { choice: "made", confidence: 0.9 }, [recording]))?.verdict,
  ).toBe("unverified");
  expect((await reviewLikely("menu", { ...none, confidence: 0.6 }, [recording]))?.verdict).toBe(
    "unverified",
  );
  expect((await reviewLikely("menu", none, [recording, her]))?.verdict).toBe("unverified");
  // A person or an answer must not pass for a voicemail.
  expect((await reviewLikely("voicemail", none, [recording]))?.verdict).toBe("unverified");
});

test.each([
  ["yes", 0.9, "yes"],
  ["no", 0.9, "no"],
  ["unclear", 0.9, "unclear"],
  ["yes", 0.6, "unclear"],
  ["no", 0.6, "unclear"],
] as const)(
  "a status call reports whether the venue holds a booking (%s at %s -> %s)",
  async (choice, confidence, expected) => {
    const asked: string[] = [];
    const judge = createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const { questions } = JSON.parse(String(opts?.body)) as { questions: { name: string }[] };
        asked.push(...questions.map(({ name }) => name));
        const answers: Record<string, { choice: string; confidence: number }> = {
          outcome: { choice: "answered", confidence: 0.95 },
          evidence: { choice: "turn_1", confidence: 0.95 },
          readback: { choice: "no", confidence: 0.95 },
          commitment: { choice: "none", confidence: 0.95 },
          venue_holds: { choice, confidence },
        };
        return Response.json({
          answers: questions.map(({ name }) => answers[name] ?? { choice: "none", confidence: 1 }),
        });
      }) as typeof fetch,
    });
    const call = {
      goal: "Reserva una mesa para dos mañana a las ocho.",
      authority: "status" as const,
      turns: [
        { speaker: "assistant" as const, text: "¿Tienen apuntada la mesa para mañana a las ocho?" },
        { speaker: "venue" as const, text: "Lo compruebo ahora mismo." },
      ],
    };
    const result = await judge(call);
    expect(asked).toContain("venue_holds");
    expect(result).toMatchObject({ verdict: "answered", venueHolds: expected });

    // Non-status calls do not ask venue_holds.
    asked.length = 0;
    await judge({ ...call, authority: "transaction" });
    expect(asked).not.toContain("venue_holds");
  },
);

test("the review can cite phone actions without making a venue agreement out of them", async () => {
  const goal = "Try the keypad and hang up.";
  const review = async (
    result: string,
    sent: boolean,
    standing = "none",
    task = "keypad",
    navigation = "no",
  ) => {
    const actions = {
      endedBy: "assistant",
      hangup: "completed",
      keypad: [
        {
          count: 3,
          purpose: "number",
          result: sent ? "sent" : "failed",
          sentAs: sent ? "network_key" : undefined,
        },
      ],
    } as const;
    return createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const body = JSON.parse(String(opts?.body));
        expect(JSON.parse(body.input.at(-1).content[0].text).actions).toEqual(actions);
        const choices = ["open", "none", standing, task, result, navigation];
        return Response.json({ answers: choices.map((choice) => ({ choice, confidence: 1 })) });
      }) as typeof fetch,
    })({ goal, turns: [], actions, keysPressed: sent ? 3 : 0 });
  };
  expect(await review("no", true, "none", "navigate", "yes")).toMatchObject({
    verdict: "not_performed",
  });
  expect(await review("yes", true, "none", "navigate")).toMatchObject({ verdict: "not_performed" });
  expect(await review("yes", true)).toEqual({ verdict: "performed", commitment: "none" });
  expect(await review("no", true)).toEqual({ verdict: "not_performed", commitment: "none" });
  expect(await review("yes", false)).toMatchObject({ verdict: "unverified" });
  expect(await review("yes", true, "made")).toMatchObject({
    verdict: "unverified",
    commitment: "made",
  });
});
