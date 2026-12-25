import { expect, spyOn, test } from "bun:test";
import { createSurfacedOutcomes } from "./surfaced-outcomes.ts";

function setUp(entries: Record<string, string> = {}) {
  const kept = new Map(Object.entries(entries));
  const phone = { isFull: false };
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    key: (index: number) => Array.from(kept.keys())[index] ?? null,
    get length() {
      return kept.size;
    },
    removeItem: (key: string) => void kept.delete(key),
    setItem(key: string, value: string) {
      if (phone.isFull) throw new DOMException("Full", "QuotaExceededError");
      kept.set(key, value);
    },
  };
  return { kept, phone, storage };
}

test("a late result is shown once, also after a restart, and is not stored", () => {
  const { kept, storage } = setUp({
    "overseer.lateOutcomeDelivery:old": '{"information":"The rent is paid"}',
    other: "stays",
  });
  const outcomes = createSurfacedOutcomes(storage);
  expect(outcomes.add("old")).toBe(false);
  expect(outcomes.add("new")).toBe(true);
  expect(createSurfacedOutcomes(storage).add("new")).toBe(false);
  expect(JSON.stringify(Array.from(kept))).not.toContain("rent");

  outcomes.clear();
  expect(Array.from(kept.keys())).toEqual(["other"]);
});

test("a full storage does not keep a late result from the chat", () => {
  const { phone, storage } = setUp();
  phone.isFull = true;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const outcomes = createSurfacedOutcomes(storage);
  expect(outcomes.add("new")).toBe(true);
  expect(outcomes.add("new")).toBe(false);
  errors.mockRestore();
});
