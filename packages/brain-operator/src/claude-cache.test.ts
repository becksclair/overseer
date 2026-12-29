import { expect, test } from "bun:test";
import { claudeCacheMarks } from "./claude-cache.ts";

const cache_control = { type: "ephemeral" };
const text = (words: string, more = {}) => ({ type: "text", text: words, ...more });
const user = (...content: object[]) => ({ role: "user", content });
const called = { role: "assistant", content: [{ type: "tool_use", id: "a", name: "look" }] };
const returned = user({ type: "tool_result", tool_use_id: "a", content: "found" });
const answered = { role: "assistant", content: [text("ok")] };
const effort = { role: "system", content: [], output_config: { effort: "high" } };
const last = user(text("now", { cache_control }));

const marksOf = (messages: object[], more: object = {}) =>
  (
    claudeCacheMarks({ messages, ...more }) as { messages: { content: unknown }[] }
  ).messages.flatMap(({ content }, index) =>
    JSON.stringify(content).includes("cache_control") ? [index] : [],
  );

test("a request with many tools keeps the mark at its beginning", () => {
  const steps = Array.from({ length: 30 }, () => [called, returned]).flat();
  const before = [user(text("one")), effort, answered];
  const run = [user(text("two")), effort, ...steps, answered];
  expect(marksOf([...before, ...run, last, effort])).toEqual([3, before.length + run.length]);
});

test("text and blocks are marked alike, at the last block", () => {
  for (const content of ["one", [text("zero"), text("one")]]) {
    const messages = [{ role: "user", content }, answered, last];
    const marked = claudeCacheMarks({ messages }) as { messages: { content: object[] }[] };
    expect(marked.messages[0]!.content.at(-1)).toEqual(text("one", { cache_control }));
    expect(marked.messages.slice(1)).toEqual([answered, last]);
  }
});

test("nothing is marked without a place for it, or beyond the four that Anthropic takes", () => {
  expect(marksOf([last])).toEqual([0]);
  expect(marksOf([user(text("one")), answered, user(text("now"))])).toEqual([]);
  expect(marksOf([returned, answered, last])).toEqual([2]);
  const system = Array.from({ length: 3 }, () => text("s", { cache_control }));
  expect(marksOf([user(text("one")), answered, last], { system })).toEqual([2]);
});
