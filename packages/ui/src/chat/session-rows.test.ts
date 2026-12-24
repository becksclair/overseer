import { expect, test } from "bun:test";
import { catalogItem as item } from "@overseer/test-support";
import { libraryRowText, resumeCandidate } from "./session-rows.ts";

test("Resume last skips quarantined selections and fallback rows", () => {
  const archived = item("legacy", { quarantineReason: "by outstanding operator work" });
  const active = item("active");
  expect(resumeCandidate([archived, active], archived)).toBe(active);
  expect(resumeCandidate([archived])).toBeUndefined();
  expect(resumeCandidate([active], archived)).toBe(active);
});

test("a session row leads with its title and reports what it needs", () => {
  const library = { title: "Plan the weekend", state: "question" as const };
  expect(libraryRowText(item("titled", { library }))).toMatchObject({
    title: "Plan the weekend",
    detail: expect.stringContaining("Needs your answer · "),
  });
  expect(libraryRowText(item("plain")).title).toStartWith("Conversation with ");
  expect(
    libraryRowText(item("legacy", { quarantineReason: "by outstanding operator work" })).detail,
  ).toStartWith("Read-only history · ");
});
