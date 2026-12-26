import { expect, test } from "bun:test";
import { createRecords } from "./records.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
const row = (
  sessionId: string,
  sequence: number,
  minute: number,
  id = `${sessionId}${sequence}`,
) => ({
  id,
  role: "user" as const,
  text: `${id} at ${sequence}`,
  sessionId,
  sequence,
  createdAt: at(minute),
});
function setup(...rows: ReturnType<typeof row>[]) {
  const records = createRecords();
  for (const next of rows) records.add(next);
  return { records, ids: () => records.rows().map(({ id }) => id) };
}

test("rows go where their time is, in whatever order they arrive", () => {
  const { records, ids } = setup(row("a", 5, 50), row("b", 1, 40), row("a", 6, 60));
  expect(ids()).toEqual(["b1", "a5", "a6"]);
  records.add(row("a", 1, 10));
  records.add(row("b", 2, 55));
  expect(ids()).toEqual(["a1", "b1", "a5", "b2", "a6"]);
});

test("a wrong clock never changes the order within a leg", () => {
  const { ids } = setup(row("a", 1, 30), row("a", 2, 10), row("b", 1, 20), row("a", 3, 31));
  expect(ids()).toEqual(["b1", "a1", "a2", "a3"]);
});

test("a row stays where it began and keeps its newest words, also if the beginning comes last", () => {
  const { records, ids } = setup(row("a", 9, 50, "work"), row("b", 1, 40));
  expect(ids()).toEqual(["b1", "work"]);
  expect(records.add(row("a", 2, 10, "work"))).toMatchObject({ text: "work at 9" });
  expect(ids()).toEqual(["work", "b1"]);
  expect(records.get("work")).toMatchObject({ text: "work at 9", firstCreatedAt: at(10) });
});

test("a note without a place of its own comes after all that is there, and stays there", () => {
  const { records, ids } = setup({ ...row("a", 1, 0), createdAt: "2999-01-01T00:00:00.000Z" });
  records.add({ id: "note", role: "activity", text: "Connection lost" });
  expect(ids()).toEqual(["a1", "note"]);
  records.add(row("b", 1, 0));
  expect(ids()).toEqual(["b1", "a1", "note"]);
});

test("rows of a client without legs keep the order in which they came", () => {
  const records = createRecords();
  for (const [id, minute] of [
    ["late", 30],
    ["early", 10],
    ["last", 40],
  ] as const)
    records.add({ id, role: "user", text: id, createdAt: at(minute) });
  expect(records.rows().map(({ id }) => id)).toEqual(["late", "early", "last"]);
});

test("an event leads to the row it made, and otherwise to the closest one of its leg", () => {
  const { records } = setup(row("a", 1, 10, "work"), row("a", 3, 12), row("b", 1, 14));
  records.add(row("a", 6, 16, "work"));
  const place = { sessionId: "a", at: Date.parse(at(13)) };
  expect(records.at({ ...place, sequence: 3 })).toEqual({ id: "a3", isExact: true });
  expect(records.at({ ...place, sequence: 5 })).toEqual({ id: "work", isExact: true });
  expect(records.at({ ...place, sequence: 9 })).toEqual({ id: "a3", isExact: false });
  expect(records.at({ ...place, sessionId: "gone" })).toBeUndefined();
});
