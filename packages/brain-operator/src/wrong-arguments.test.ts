import { expect, test } from "bun:test";
import { z } from "zod";
import { wrongArguments } from "./wrong-arguments.ts";

const schema = z.strictObject({
  observation: z.string().min(1),
  clicks: z.number().int().max(3, "clicks is at most 3").optional(),
  button: z.enum(["left", "right"]).optional(),
  steps: z.array(z.strictObject({ element: z.number(), key: z.string() })).optional(),
});
const wrong = (sent: unknown) => wrongArguments("desktop_click", schema, { arguments: sent });

test("a wrong argument is named with what the schema expects", () => {
  expect(wrong({ observation: "o" })).toBeUndefined();
  expect(wrong({ clicks: 9, button: "private" })).toEqual({
    tool: "desktop_click",
    arguments: ["observation", "clicks", "button"],
    expected:
      "desktop_click: observation: Invalid input: expected string, received undefined. " +
      'clicks: clicks is at most 3. button: Invalid option: expected one of "left"|"right".',
  });
});

test("an argument inside a list is named with its place", () => {
  expect(wrong({ observation: "o", steps: [{ element: 1, key: "a" }, { element: 2 }] })).toEqual({
    tool: "desktop_click",
    arguments: ["steps.1.key"],
    expected: "desktop_click: steps.1.key: Invalid input: expected string, received undefined.",
  });
});

test("a made-up name stays out, because it can quote the screen", () => {
  const result = wrong({ observation: "o", "private words": 1 });
  expect(result).toEqual({
    tool: "desktop_click",
    arguments: [],
    expected: "desktop_click: takes only observation, clicks, button, steps.",
  });
  expect(wrong({ observation: "o", steps: [{ element: 1, key: "a", private: 2 }] })).toEqual({
    tool: "desktop_click",
    arguments: ["steps.0"],
    expected: "desktop_click: steps.0: takes only element, key.",
  });
});

test("arguments that are not JSON have no names to give", () => {
  const sent = { arguments: {}, argumentsError: '{"private' };
  expect(wrongArguments("desktop_click", schema, sent)).toEqual({
    tool: "desktop_click",
    arguments: [],
    expected: "desktop_click: send one valid JSON object.",
  });
});
