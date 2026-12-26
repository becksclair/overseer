import { expect, test } from "bun:test";
import { asCarried, ContextSources, joinSources, type SourceLabel } from "./source-labels.ts";

const chat: SourceLabel = { kind: "whatsapp", ref: "chat-1", name: "Climbing club" };
const mail: SourceLabel = { kind: "mail" };

test("a source read for an earlier turn stays, marked as carried, until it is read again", () => {
  const context = new ContextSources();
  expect(context.current).toEqual([]);
  context.add([chat]);
  context.carry();
  context.add([mail]);
  expect(context.current).toEqual([{ ...chat, isCarried: true }, mail]);

  context.add([{ ...chat, name: "Climbing club (Tuesday)" }]);
  expect(context.current).toEqual([mail, { ...chat, name: "Climbing club (Tuesday)" }]);
  // Something drawn from it later does not make it older.
  context.add([{ ...chat, isCarried: true }]);
  expect(context.current).toHaveLength(2);
  expect(context.current).not.toContainEqual(expect.objectContaining({ isCarried: true }));
});

test("of what an earlier turn read only the kind stays, apart from the turn just before", () => {
  const context = new ContextSources();
  context.add([chat, { ...chat, ref: "chat-2" }, { kind: "connector", ref: "orchard" }]);
  context.carry();
  expect(context.current).toHaveLength(3);
  expect(context.current).toEqual(Array(3).fill(expect.objectContaining({ isCarried: true })));
  context.carry();
  expect(context.current).toEqual([
    { kind: "whatsapp", isCarried: true },
    { kind: "connector", ref: "orchard", isCarried: true },
  ]);
});

test("chats are told apart by their ID, and by name only without one", () => {
  expect(joinSources([[chat], [{ ...chat, ref: "chat-2" }], [chat]])).toHaveLength(2);
  expect(
    joinSources([
      [{ kind: "notes", name: "Garden" }],
      [{ kind: "notes", name: "Boat" }],
      [{ kind: "notes", name: "Boat" }],
    ]),
  ).toHaveLength(2);
});

test("no text without named sources can pass for one that has none", () => {
  expect(joinSources([])).toEqual([]);
  expect(joinSources([[], [mail]])).toEqual([mail]);
  expect(joinSources([[mail], "unknown", []])).toBe("unknown");
  expect(joinSources([[mail], "kept-out", "unknown", []])).toBe("kept-out");
  expect(joinSources(["unknown", "kept-out"])).toBe("kept-out");
  expect(asCarried("kept-out")).toBe("kept-out");
  expect(asCarried("unknown")).toBe("unknown");
});
