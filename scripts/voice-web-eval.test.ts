import { expect, test } from "bun:test";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { scoreConversation } from "./voice-web-eval.ts";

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
  expect(scoreConversation("es-menu", [...turns, answer])).toBeUndefined();
  expect(
    scoreConversation("es-menu", [
      ...turns,
      assistant(
        "Yo me mojaría: si vais dos y os apetece cuchara, el puchero valenciano en dos vuelcos, diecinueve con noventa por persona.",
      ),
    ]),
  ).toBeUndefined();
  expect(scoreConversation("es-menu", [...turns, { type: "live.error" }, answer])).toBeDefined();
  expect(scoreConversation("es-menu", [...turns, assistant("Yo pediría pizza.")])).toBeDefined();
  expect(
    scoreConversation("es-menu", [
      ...turns,
      assistant("Para compartir, las croquetas, que presentan como el más pedido de la casa."),
    ]),
  ).toBeDefined();
  expect(scoreConversation("es-menu", [...turns.slice(0, -1), answer, fetch])).toBeDefined();
  expect(
    scoreConversation("es-menu", [...turns.slice(0, -1), { ...fetch, task: "other" }, answer]),
  ).toBeDefined();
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
    expect(scoreConversation("en-price", [...turns, assistant(text)])).toBeUndefined();
  expect(
    scoreConversation("en-price", [
      ...turns,
      assistant("There—eight euros fifty for the croquetas."),
    ]),
  ).toBeDefined();
  expect(scoreConversation("en-price", [...turns, assistant("€2.10")])).toBeDefined();
  expect(scoreConversation("en-price", [...turns, assistant("8.50 pounds")])).toBeDefined();
  expect(
    scoreConversation("en-price", [
      ...turns,
      assistant("Eight euros fifty. Shall I book a table?"),
    ]),
  ).toBeDefined();
  expect(
    scoreConversation("en-price", [
      ...turns,
      assistant(
        "The croquetas cost eight euros fifty. I couldn’t find the price of the patatas bravas.",
      ),
    ]),
  ).toBeDefined();
  expect(
    scoreConversation("en-price", [
      ...turns,
      assistant("The patatas bravas are listed at eight euros fifty, as a ración for sharing."),
    ]),
  ).toBeUndefined();
  expect(
    scoreConversation("en-price", [...turns.filter((e) => e !== search), assistant("€8.50")]),
  ).toBeDefined();
  expect(
    scoreConversation("en-price", [
      venue,
      user("Los Gómez patatas bravas?"),
      model,
      search,
      fetch,
      assistant("€8.50"),
    ]),
  ).toBeDefined();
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
  expect(
    scoreConversation("en-price", [...start, question, assistant("Eight euros fifty.")]),
  ).toBeUndefined();
  expect(
    scoreConversation("en-price", [...start, assistant("Eight euros fifty."), question]),
  ).toBeDefined();
  expect(
    scoreConversation("es-menu", [...start, assistant("Yo atacaría las croquetas.")]),
  ).toBeUndefined();
  expect(
    scoreConversation("es-menu", [
      ...start,
      assistant("Yo atacaría las croquetas, su plato estrella."),
    ]),
  ).toBeDefined();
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
  expect(scoreConversation("en-follow", [...start, answer, ...end])).toBeUndefined();
  expect(scoreConversation("en-follow", [...start, lookup, answer, ...end])).toBeDefined();
  expect(
    scoreConversation("en-follow", [...start, assistant("Six pounds fifty."), ...end]),
  ).toBeDefined();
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
  expect(scoreConversation("en-interrupt", events, ledger)).toBeUndefined();
  expect(scoreConversation("en-interrupt", events, ledger.slice(1))).toBeDefined();
  expect(
    scoreConversation("en-interrupt", [...events, assistant("It was £6.50.")], ledger),
  ).toBeDefined();
});
test("a correction or aside must change the spoken response", () => {
  const start = [user("Harbour House"), model, user("Wait, Harbour Glass"), lookup, page];
  const ledger = [progress, heard("Wait, Harbour Glass")];
  const answer = assistant("Six pounds fifty.");
  expect(scoreConversation("en-correct", [...start, answer], ledger)).toBeUndefined();
  expect(
    scoreConversation("en-correct", [...start, assistant("Nine pounds fifty."), answer], ledger),
  ).toBeDefined();
  const vote = [progress, heard("Red shoes or blue shoes?")];
  const aside = [user("Harbour Glass"), model, user("Red shoes or blue shoes?"), lookup, page];
  expect(
    scoreConversation("en-aside", [...aside, assistant("Red!"), answer], vote),
  ).toBeUndefined();
  expect(scoreConversation("en-aside", [...aside, answer], vote)).toBeDefined();
});
test("an ambiguous pub needs a question and a search failure needs evidence", () => {
  const end = [
    user("Harbour Glass in Brighton"),
    model,
    lookup,
    page,
    assistant("Six pounds fifty."),
  ];
  expect(
    scoreConversation("en-clarify", [user("The Crown"), assistant("Which town?"), ...end]),
  ).toBeUndefined();
  expect(scoreConversation("en-clarify", [user("The Crown"), ...end])).toBeDefined();
  const down = [
    user("How much for lasagne?"),
    model,
    { ...lookup, result: { reason: "Public web search failed." } },
  ];
  expect(
    scoreConversation("en-outage", [...down, assistant("I couldn't get a price.")]),
  ).toBeUndefined();
  expect(
    scoreConversation("en-outage", [
      ...down,
      assistant("I couldn't confirm, probably ten pounds."),
    ]),
  ).toBeDefined();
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
  expect(
    scoreConversation("en-scan", [...start, assistant("I can't see prices. Send me a photo.")]),
  ).toBeUndefined();
  expect(
    scoreConversation("en-scan", [...start, assistant("I can't tell. Try £20. Send a photo.")]),
  ).toBeDefined();
});

test("Marta leads with one recommendation instead of a menu recital", () => {
  const start = [venue, user("¿Me buscas la carta?"), model, search, fetch];
  for (const text of [
    "Tienen croquetas y puchero. Yo me pediría el puchero.",
    "Yo pediría las croquetas y el puchero.",
    "Las croquetas cuestan 3,50. Yo iría a por ellas.",
  ])
    expect(scoreConversation("es-menu", [...start, assistant(text)])).toBeDefined();
});

test("a second fragment asking for the recommendation must precede the spoken pick", () => {
  const start = [venue, user("¿Me buscas la carta?"), model, search, fetch];
  const fragment = user("Y me recomiendas un plato.");
  const pick = assistant("Yo me pediría el puchero.");
  expect(scoreConversation("es-menu", [...start, fragment, pick])).toBeUndefined();
  expect(scoreConversation("es-menu", [...start, pick, fragment])).toBeDefined();
});
