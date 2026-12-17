import { expect, test } from "bun:test";
import { requestedModel } from "./requested-model.ts";

test("reads the latest configuration_update even when unchanged follow-up items trail it", () => {
  const body = {
    model: "gpt-6.1-terra",
    reasoning: { effort: "high" },
    input: [
      { role: "user", content: "first" },
      { type: "configuration_update", reasoning: { effort: "low" } },
      { role: "user", content: "second" },
      { role: "user", content: "third" },
    ],
  };

  expect(requestedModel(body, "gpt-6.1-terra")).toEqual({
    model: "gpt-6.1-terra",
    effort: "low",
  });
});

test("falls back to top-level reasoning when no configuration_update is present and fails closed on malformed updates", () => {
  expect(
    requestedModel(
      {
        model: "gpt-6.1-terra",
        reasoning: { effort: "medium" },
        input: [{ role: "user", content: "only" }],
      },
      "gpt-6.1-terra",
    ),
  ).toEqual({ model: "gpt-6.1-terra", effort: "medium" });

  expect(
    requestedModel(
      {
        model: "gpt-6.1-terra",
        reasoning: { effort: "high" },
        input: [{ type: "configuration_update" }, { role: "user", content: "follow-up" }],
      },
      "gpt-6.1-terra",
    ),
  ).toBeUndefined();
});
