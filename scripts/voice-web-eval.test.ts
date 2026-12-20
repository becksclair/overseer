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
  for (const text of ["Eight euros fifty.", "€8.50", "Eight fifty."])
    expect(scoreConversation("en-price", [...turns, assistant(text)])).toBeUndefined();
  expect(scoreConversation("en-price", [...turns, assistant("€2.10")])).toBeDefined();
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
