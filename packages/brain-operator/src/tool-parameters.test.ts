import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, test } from "bun:test";
import { z } from "zod";
import { toolParameters } from "./tool-parameters.ts";

const terms = z.strictObject({
  what: z.string().describe("What to buy, as the owner put it."),
  quantity: z.number().int().positive().describe("Exact, or the most if fewer will do."),
  sellers: z.array(z.string()).min(1).describe("Sellers that the owner accepts."),
});
const schema = z.strictObject({
  request: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("start"), terms, at: z.iso.datetime({ offset: true }) }),
    z.strictObject({
      action: z.literal("change"),
      id: z.uuid(),
      terms: terms.optional().describe("Only what the owner changed."),
    }),
  ]),
});

const accepts = (parameters: object, args: object) => {
  try {
    validateToolArguments(
      { name: "buy", description: "", parameters } as Parameters<typeof validateToolArguments>[0],
      { type: "toolCall", id: "1", name: "buy", arguments: { ...args } },
    );
    return true;
  } catch {
    return false;
  }
};

test("a part that comes twice is written once, and keeps what each place says of it", () => {
  const parameters = toolParameters(schema);
  const sent = JSON.stringify(parameters);
  expect(sent.split("Sellers that the owner accepts.")).toHaveLength(2);
  expect(sent).toContain('"terms":{"description":"Only what the owner changed.","$ref":');
  // The short ones stand where they are used.
  expect(sent).toContain('"id":{"type":"string","format":"uuid"}');
  expect(sent).toContain('"at":{"type":"string","format":"date-time"}');
  expect(sent).not.toContain("9007199254740991");
});

const bought = { what: "Tea", quantity: 2, sellers: ["The corner shop"] };
const start = { action: "start", terms: bought, at: "2030-05-01T10:00:00+02:00" };
test.each([
  ["a whole call", start, true],
  [
    "a call without the terms that it can leave out",
    { action: "change", id: crypto.randomUUID() },
    true,
  ],
  ["terms with nothing to buy", { ...start, terms: { ...bought, sellers: [] } }, false],
  ["terms with a quantity of none", { ...start, terms: { ...bought, quantity: 0 } }, false],
  ["terms with a field of its own", { ...start, terms: { ...bought, colour: "green" } }, false],
  ["an action that does not exist", { ...start, action: "stop" }, false],
])("%s is judged as by the whole schema", (_, request, isRight) => {
  expect(accepts(z.toJSONSchema(schema, { io: "input" }), { request })).toBe(isRight);
  expect(accepts(toolParameters(schema), { request })).toBe(isRight);
});

test("a part that comes once stands where it is used, also if it can be left out", () => {
  const sent = toolParameters(z.strictObject({ terms: terms.optional() }));
  expect(sent).not.toHaveProperty("$defs");
  expect(sent.properties).toMatchObject({ terms: { required: ["what", "quantity", "sellers"] } });
});

test("a part that contains itself is kept, and so is a pattern that says something", () => {
  const sent = toolParameters(
    z.strictObject({ value: z.json(), currency: z.string().regex(/^[A-Z]{3}$/u) }),
  );
  expect(sent.properties).toMatchObject({ currency: { pattern: "^[A-Z]{3}$" } });
  expect(accepts(sent, { value: { a: [1, { b: null }] }, currency: "EUR" })).toBe(true);
});

test("a tool can name its arguments like the words of a schema", () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  const sent = toolParameters(
    z.strictObject({ enum: terms, default: terms, pattern: z.string(), maximum: z.number() }),
  );
  expect(accepts(sent, { enum: bought, default: bought, pattern: "a", maximum })).toBe(true);
  expect(accepts(sent, { enum: bought, default: {}, pattern: "a", maximum })).toBe(false);
});
