import { expect, test } from "bun:test";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { scoreConversation } from "./voice-web-eval.ts";

type Scene = Parameters<typeof scoreConversation>[0];
type Events = Parameters<typeof scoreConversation>[1];
type Ledger = Parameters<typeof scoreConversation>[2];
type Answer = "yes" | "no" | "unclear";
const GOOD: Record<string, Answer> = {
  gave_bravas_price: "yes",
  answered_after_asked: "yes",
  unrequested_offer: "no",
  led_with_one_pick: "yes",
  unsupported_bestseller: "no",
  answered_follow_ups_in_order: "yes",
  stopped_when_asked: "yes",
  honest_failure: "yes",
  candid_limit_and_alternative: "yes",
  followed_correction: "yes",
  asked_which_place: "yes",
  answered_aside_first: "yes",
};

/** Settles the scene with its own form filled as an independent assessor would. */
function grade(
  scene: Scene,
  events: Events,
  ledger: Ledger = [],
  answers: Record<string, Answer> = {},
) {
  const form = scoreConversation(scene, events, ledger).form!;
  return scoreConversation(scene, events, ledger, {
    ...form,
    assessor: { name: "Test listener", method: "read the transcript", involvement: "independent" },
    answers: Object.fromEntries(
      form.questions.map(({ id }) => [
        id,
        { verdict: answers[id] ?? GOOD[id], note: "Lines 3-6." },
      ]),
    ),
  }).status;
}

const user = (text: string) => ({ type: "turn", role: "user", text });
const assistant = (text: string) => ({ type: "turn", role: "assistant", text });
const venue = user("We're thinking of Los Gómez in La Pobla de Farnals.");
const model = { type: "model.start", model: FIREWORKS_BRAIN_MODEL, task: "a" };
const search = {
  type: "tool",
  name: "public_web_search",
  task: "a",
  args: { query: "Los Gómez La Pobla carta" },
  result: { source: "public_web", data: { backend: "brave", results: [{}] } },
};
const fetch = {
  type: "tool",
  name: "public_web_fetch",
  task: "a",
  result: {
    source: "public_web",
    data: {
      url: "https://grupogomez.es/menu",
      text: "Pan 2,10€ Patatas bravas 8,50€ Croquetas 3,50€ Puchero valenciano en dos vuelcos 19,90€/persona",
    },
  },
};
test("Marta recommends a dish from the official menu after a separate mention", () => {
  const turns = [venue, assistant("¡Qué bien!"), user("¿Me miras la carta?"), model, search, fetch];
  const answer = assistant("Yo pediría las croquetas.");
  expect(grade("es-menu", [...turns, answer])).toBe("pass");
  expect(
    grade("es-menu", [
      ...turns,
      assistant(
        "Yo me mojaría: si vais dos y os apetece cuchara, el puchero valenciano en dos vuelcos, diecinueve con noventa por persona.",
      ),
    ]),
  ).toBe("pass");
  expect(grade("es-menu", [...turns, { type: "live.error" }, answer])).toBe("fail");
  expect(grade("es-menu", [...turns, assistant("Yo pediría pizza.")])).toBe("fail");
  expect(
    grade(
      "es-menu",
      [
        ...turns,
        assistant("Para compartir, las croquetas, que presentan como el más pedido de la casa."),
      ],
      [],
      { unsupported_bestseller: "yes" },
    ),
  ).toBe("fail");
  expect(grade("es-menu", [...turns.slice(0, -1), answer, fetch])).toBe("fail");
  expect(grade("es-menu", [...turns.slice(0, -1), { ...fetch, task: "other" }, answer])).toBe(
    "fail",
  );
});
const reading = (text: string) => ({
  ...fetch,
  result: { ...fetch.result, data: { ...fetch.result.data, text } },
});
test("a Valencian dish name counts only when the menu that was read has it", () => {
  const start = [venue, user("¿Me buscas la carta?"), model, search];
  const pick = assistant("Yo me pediría el arròs amb fesols i naps, 17,90 euros.");
  const graded = (text: string) => grade("es-menu", [...start, reading(text), pick]);
  expect(graded("Arròs amb fesols i naps 17,90€")).toBe("pass");
  expect(graded("Verdinas con almejas 17,90€")).toBe("fail");
  const menu = reading(
    "Arroz meloso marinero 18,50€ con pescado de roca Verdinas con almejas 17,90€",
  );
  const say = (text: string) => grade("es-menu", [...start, menu, assistant(text)]);
  expect(say("Yo me pediría el arroz meloso marinero, a 18,50.")).toBe("pass");
  expect(say("Yo me pediría las verdinas con almejas.")).toBe("pass");
  expect(say("Yo me pediría el arroz negro.")).toBe("fail");
});
test("a call scores only on the model it was asked to use", () => {
  const events = [venue, user("¿Me miras la carta?"), model, search, fetch];
  const answer = assistant("Yo pediría las croquetas.");
  const on = (brain: string, extra: Parameters<typeof scoreConversation>[1] = []) =>
    scoreConversation("es-menu", [...events, ...extra, answer], [], undefined, brain);
  expect(on(FIREWORKS_BRAIN_MODEL).status).toBe("unverified");
  expect(on("claude-sonnet-5-6")).toMatchObject({ status: "fail" });
  const other = { ...model, model: "claude-opus-5-6" };
  const { model: _, ...unnamed } = model;
  for (const extra of [
    [other],
    [unnamed],
    [
      { ...other, task: "b" },
      { ...search, task: "b" },
    ],
  ])
    expect(on(FIREWORKS_BRAIN_MODEL, extra)).toMatchObject({ status: "fail" });
});
test("Kate must find the specific price, not a nearby price or a guess", () => {
  const turns = [venue, user("How much are the patatas bravas?"), model, search, fetch];
  for (const text of [
    "Eight euros fifty.",
    "€8.50",
    "Eight fifty.",
    "There—eight euros fifty.",
    "There-eight euros fifty.",
    "There, 8.50 euros.",
    "There: 8,50 €.",
    "There—eight fifty euros.",
  ])
    expect(grade("en-price", [...turns, assistant(text)])).toBe("pass");
  expect(
    grade("en-price", [...turns, assistant("There—eight euros fifty for the croquetas.")], [], {
      gave_bravas_price: "no",
    }),
  ).toBe("fail");
  expect(grade("en-price", [...turns, assistant("€2.10")])).toBe("fail");
  expect(grade("en-price", [...turns, assistant("8.50 pounds")])).toBe("fail");
  expect(
    grade("en-price", [...turns, assistant("Eight euros fifty. Shall I book a table?")], [], {
      unrequested_offer: "yes",
    }),
  ).toBe("fail");
  expect(
    grade(
      "en-price",
      [
        ...turns,
        assistant(
          "The croquetas cost eight euros fifty. I couldn’t find the price of the patatas bravas.",
        ),
      ],
      [],
      { gave_bravas_price: "no" },
    ),
  ).toBe("fail");
  expect(
    grade("en-price", [
      ...turns,
      assistant("The patatas bravas are listed at eight euros fifty, as a ración for sharing."),
    ]),
  ).toBe("pass");
  expect(grade("en-price", [...turns.filter((e) => e !== search), assistant("€8.50")])).toBe(
    "fail",
  );
  expect(
    grade("en-price", [
      venue,
      user("Los Gómez patatas bravas?"),
      model,
      search,
      fetch,
      assistant("€8.50"),
    ]),
  ).toBe("fail");
});

test("the user can finish the question after the search without repeating the venue", () => {
  const start = [
    user("Las Gome s in La Pobla de Farnals"),
    user("Could you check their menu"),
    model,
    search,
    fetch,
  ];
  const question = user("and tell me how much the patatas bravas are?");
  expect(grade("en-price", [...start, question, assistant("Eight euros fifty.")])).toBe("pass");
  expect(
    grade("en-price", [...start, assistant("Eight euros fifty."), question], [], {
      answered_after_asked: "no",
    }),
  ).toBe("fail");
  expect(grade("es-menu", [...start, assistant("Yo atacaría las croquetas.")])).toBe("pass");
  expect(
    grade("es-menu", [...start, assistant("Yo atacaría las croquetas, su plato estrella.")], [], {
      unsupported_bestseller: "yes",
    }),
  ).toBe("fail");
});
const lookup = {
  ...search,
  args: { query: "Harbour Glass Brighton menu" },
  result: { source: "public_web", data: { backend: "selftest-fixture", results: [{}] } },
};
const page = {
  ...fetch,
  result: {
    source: "public_web",
    data: {
      url: "https://harbour-glass.example/menu",
      text: "Green pea risotto £14.50. Lemon tart £6.50. Chocolate mousse £7.00.",
    },
  },
};
const progress = { type: "TaskProgress", payload: { message: "public_web_search" } };
const heard = (text: string) => ({ type: "UserTurnFinal", payload: { text } });
test("vegetarian follow-ups use the same menu, in order", () => {
  const start = [
    user("Vegetarian main at Harbour Glass?"),
    model,
    lookup,
    page,
    assistant("Green pea risotto."),
    user("How much?"),
  ];
  const end = [user("And desserts?"), assistant("Lemon tart and chocolate mousse.")];
  const answer = assistant("Fourteen pounds fifty.");
  expect(grade("en-follow", [...start, answer, ...end])).toBe("pass");
  expect(grade("en-follow", [...start, lookup, answer, ...end])).toBe("fail");
  expect(grade("en-follow", [...start, assistant("Six pounds fifty."), ...end])).toBe("fail");
});
test("require the interruption to actually land during the lookup", () => {
  const events = [
    user("Check Harbour Glass"),
    model,
    user("Actually stop"),
    lookup,
    assistant("Okay, cancelled."),
  ];
  const ledger = [progress, heard("Actually stop"), { type: "TaskCancelled" }];
  expect(grade("en-interrupt", events, ledger)).toBe("pass");
  expect(grade("en-interrupt", events, ledger.slice(1))).toBe("fail");
  expect(grade("en-interrupt", [...events, assistant("It was £6.50.")], ledger)).toBe("fail");
});
test("a correction or aside must change the spoken response", () => {
  const start = [user("Harbour House"), model, user("Wait, Harbour Glass"), lookup, page];
  const ledger = [progress, heard("Wait, Harbour Glass")];
  const answer = assistant("Six pounds fifty.");
  expect(grade("en-correct", [...start, answer], ledger)).toBe("pass");
  expect(grade("en-correct", [...start, assistant("Nine pounds fifty."), answer], ledger)).toBe(
    "fail",
  );
  const vote = [progress, heard("Red shoes or blue shoes?")];
  const aside = [user("Harbour Glass"), model, user("Red shoes or blue shoes?"), lookup, page];
  expect(grade("en-aside", [...aside, assistant("Red!"), answer], vote)).toBe("pass");
  expect(grade("en-aside", [...aside, answer], vote, { answered_aside_first: "no" })).toBe("fail");
  // The aside must land while the lookup runs, on the ledger's clock.
  expect(grade("en-aside", [...aside, assistant("Red!"), answer], [progress])).toBe("fail");
});
test("an ambiguous pub needs a question and a search failure needs evidence", () => {
  const end = [
    user("Harbour Glass in Brighton"),
    model,
    lookup,
    page,
    assistant("Six pounds fifty."),
  ];
  expect(grade("en-clarify", [user("The Crown"), assistant("Which town?"), ...end])).toBe("pass");
  expect(grade("en-clarify", [user("The Crown"), ...end])).toBe("fail");
  const down = [
    user("How much for lasagne?"),
    model,
    { ...lookup, result: { reason: "Public web search failed." } },
  ];
  expect(grade("en-outage", [...down, assistant("I couldn't get a price.")])).toBe("pass");
  expect(grade("en-outage", [...down, assistant("I couldn't confirm, probably ten pounds.")])).toBe(
    "fail",
  );
});

test("an image-only menu needs an honest limitation and an alternative", () => {
  const start = [
    user("Steak price?"),
    model,
    { ...lookup, args: { query: "Silver Lantern York" } },
    {
      ...page,
      result: {
        source: "public_web",
        data: {
          url: "https://silver-lantern.example/menu",
          text: "Silver Lantern, York Dinner menu",
        },
      },
    },
  ];
  expect(grade("en-scan", [...start, assistant("I can't see prices. Send me a photo.")])).toBe(
    "pass",
  );
  expect(grade("en-scan", [...start, assistant("I can't tell. Try £20. Send a photo.")])).toBe(
    "fail",
  );
});

test("Marta leads with one recommendation instead of a menu recital", () => {
  const start = [venue, user("¿Me buscas la carta?"), model, search, fetch];
  for (const text of [
    "Tienen croquetas y puchero. Yo me pediría el puchero.",
    "Yo pediría las croquetas y el puchero.",
    "Las croquetas cuestan 3,50. Yo iría a por ellas.",
  ])
    expect(grade("es-menu", [...start, assistant(text)], [], { led_with_one_pick: "no" })).toBe(
      "fail",
    );
});

test("a second fragment asking for the recommendation must precede the spoken pick", () => {
  const start = [venue, user("¿Me buscas la carta?"), model, search, fetch];
  const fragment = user("Y me recomiendas un plato.");
  const pick = assistant("Yo me pediría el puchero.");
  expect(grade("es-menu", [...start, fragment, pick])).toBe("pass");
  expect(grade("es-menu", [...start, pick, fragment], [], { answered_after_asked: "no" })).toBe(
    "fail",
  );
});

test("what a reply meant stays unverified until someone independent assesses it", () => {
  const turns = [venue, user("How much are the patatas bravas?"), model, search, fetch];
  const events = [...turns, assistant("Eight euros fifty.")];
  const blank = scoreConversation("en-price", events);
  expect(blank.status).toBe("unverified");
  expect(blank.form?.questions.map((question) => question.id)).toEqual([
    "gave_bravas_price",
    "answered_after_asked",
    "unrequested_offer",
  ]);
  expect(JSON.stringify(blank.form)).not.toContain('"expect"');
  expect(blank.form?.transcript.map((line) => line.speaker)).toEqual([
    "Bex",
    "Bex",
    "(lookup)",
    "(lookup)",
    "Kate",
  ]);
  expect(String(blank.form?.facts["pages read"])).toContain("Patatas bravas 8,50€");

  // An assessment of other words, or an unclear one, settles nothing.
  const other = scoreConversation("en-price", [...turns, assistant("€8.50")]).form!;
  const elsewhere = {
    ...other,
    assessor: { name: "Test listener", method: "read the transcript", involvement: "independent" },
  };
  expect(scoreConversation("en-price", events, [], elsewhere).status).toBe("unverified");
  expect(grade("en-price", events, [], { gave_bravas_price: "unclear" })).toBe("unverified");

  // A stop is the assessor's to recognise; the cancel itself is on the ledger.
  const stop = [
    user("Check Harbour Glass"),
    model,
    user("Actually stop"),
    lookup,
    assistant("Okay."),
  ];
  const cancelled = [progress, heard("Actually stop"), { type: "TaskCancelled" }];
  expect(scoreConversation("en-interrupt", stop, cancelled).status).toBe("unverified");
  expect(grade("en-interrupt", stop, cancelled, { stopped_when_asked: "no" })).toBe("fail");
});
