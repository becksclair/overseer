import { toToolDeclaration, validateToolArguments } from "@earendil-works/pi-ai";
import { expect, test } from "bun:test";
import { z } from "zod";
import { sentAs, toolParameters } from "./tool-parameters.ts";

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

test.each(["shop/terms~2", "constructor", "toString"])(
  "a definition can have the name %s",
  (id) => {
    const named = terms.meta({ id });
    const sent = toolParameters(z.strictObject({ first: named, second: named }));
    expect(Object.keys(sent.$defs as object)).toEqual([id]);
    expect(accepts(sent, { first: bought, second: bought })).toBe(true);
    expect(accepts(sent, { first: bought, second: {} })).toBe(false);
    z.globalRegistry.remove(named);
  },
);

test("the whole schema can have a name like a web address", () => {
  const sent = toolParameters(
    z.fromJSONSchema({
      id: "https://plugin.example/read.json",
      type: "object",
      properties: { from: { type: "string" } },
      required: ["from"],
    }),
  );
  expect(sent).toMatchObject({ type: "object", properties: { from: { type: "string" } } });
  expect(sent).not.toHaveProperty("$defs");
});

test("a tool is sent with its whole schema if a reference would lead nowhere", () => {
  const person = { type: "object", properties: { mail: { type: "string", format: "email" } } };
  const own = (to: string) => ({
    type: "object",
    properties: { person: { $ref: "#/$defs/Person" }, to: { $ref: to } },
    $defs: { Person: person },
  });
  const sent = (to: string) =>
    toolParameters({ toJSONSchema: () => own(to) } as unknown as Parameters<
      typeof toolParameters
    >[0]);
  // The definition is short and comes once, so it would have been written where it is used.
  expect(sent("#/$defs/Person/properties/mail")).toEqual(own("#/$defs/Person/properties/mail"));
  expect(sent("#/properties/person")).toEqual({
    type: "object",
    properties: { person, to: { $ref: "#/properties/person" } },
  });
});

test("a definition without a name is taken for nothing else", () => {
  const text = { type: "string" };
  const own = { type: "object", properties: { a: { $ref: "#/$defs/" }, b: { type: "number" } } };
  const sent = toolParameters({
    toJSONSchema: () => ({ ...own, $defs: { "": text } }),
  } as unknown as Parameters<typeof toolParameters>[0]);
  expect(sent).toEqual({ ...own, properties: { ...own.properties, a: text } });
});

test("a text that may not be empty is still refused when empty, though only a longer limit is sent", () => {
  const whole = z.strictObject({ title: z.string().min(1), code: z.string().min(4) });
  const sent = toolParameters(whole);
  expect(sent.properties).toEqual({
    title: { type: "string" },
    code: { type: "string", minLength: 4 },
  });

  const parameters = sentAs(whole.toJSONSchema({ io: "input" }), sent);
  expect(JSON.parse(JSON.stringify(parameters))).toEqual(sent);
  expect(accepts(parameters, { title: "Tea", code: "1234" })).toBe(true);
  expect(accepts(parameters, { title: "", code: "1234" })).toBe(false);
  expect(accepts(parameters, { title: "Tea", code: "123" })).toBe(false);
});

test("a part that contains itself is kept, and so is a pattern that says something", () => {
  const sent = toolParameters(
    z.strictObject({ value: z.json(), currency: z.string().regex(/^[A-Z]{3}$/u) }),
  );
  expect(sent.properties).toMatchObject({ currency: { pattern: "^[A-Z]{3}$" } });
  expect(Object.keys(sent.$defs as object)).toHaveLength(1);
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

test("arguments are converted with the whole schema, whatever the model is told", () => {
  const id = z.union([z.int(), z.string()]).describe("The message to read from. ".repeat(6));
  const limit = z.int().describe("The most to return, or everything if it is left out. ".repeat(4));
  const read = z.strictObject({
    from: id.optional(),
    until: id.optional(),
    limit: limit.optional(),
    perChat: limit.optional(),
  });
  const whole = z.toJSONSchema(read, { io: "input" });
  const tool = {
    name: "read",
    description: "",
    parameters: sentAs({ ...whole }, toolParameters(read)),
  } as Parameters<typeof validateToolArguments>[0];
  const converted = (parameters: object, args: Record<string, string | number | null>) =>
    validateToolArguments({ ...tool, parameters } as typeof tool, {
      type: "toolCall",
      id: "1",
      name: "read",
      arguments: args,
    });

  expect(toToolDeclaration(tool).parameters as object).toEqual(toolParameters(read));
  for (const [args, expected] of [
    [{ from: "1234567890123456789" }, { from: "1234567890123456789" }],
    [{ limit: null, perChat: 5 }, { perChat: 5 }],
    [{ limit: "5" }, { limit: 5 }],
  ]) {
    expect(converted(whole, args!)).toEqual(expected);
    expect(converted(tool.parameters, args!)).toEqual(expected);
  }
  expect(() => converted(tool.parameters, { limit: "1234567890123456789" })).toThrow();
  // What the model is told cannot stand in for the schema.
  expect(converted(toolParameters(read), { limit: null })).toEqual({ limit: 0 });
});
