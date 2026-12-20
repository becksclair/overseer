import { expect, test } from "bun:test";
import { groundedReply } from "./cam-kontrol.ts";
test("score one unambiguous card description", () => {
  const red = { color: "red", shape: "circle" };
  expect(groundedReply("It’s a red circle.", red)).toBe(true);
  for (const text of [
    "Not a red circle.",
    "A red square or a blue circle.",
    "A red card. I saw a circle earlier.",
    "Blue square. Red circle.",
  ])
    expect(groundedReply(text, red)).toBe(false);
});
test("withdrawal requires a loss of view, not a directional phrase", () => {
  expect(groundedReply("I can’t see anything now—the camera’s off.")).toBe(true);
  for (const text of [
    "I can still see the blue square off to the left",
    "I cannot see clearly but I can see a cat",
    "I see a green circle.",
    "I lost my keys.",
  ])
    expect(groundedReply(text)).toBe(false);
});
