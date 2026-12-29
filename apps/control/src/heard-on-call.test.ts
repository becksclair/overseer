import { expect, test } from "bun:test";
import { readHeard } from "./heard-on-call.ts";

const TOLD = {
  eventId: "told",
  sequence: 1,
  createdAt: "2026-12-29T09:00:00.000Z",
  text: "He asks whether Friday at six is fine.",
  isTalkedOver: false,
};

test.each([
  ["perhaps heard", ["told"], "unsure"],
  ["perhaps heard, as nobody could read their goodbye", undefined, "unsure"],
])(
  "what the call found told is still read for what it asks them: %s",
  async (_, late, standing) => {
    const heard = await readHeard({
      count: 1,
      isFound: () => true,
      said: [TOLD],
      asked: [],
      read: () => ({ told: true, stands: "needs_decision" }),
      readLate: async () => {
        if (!late) throw new Error("It cannot be read");
        return new Set(late);
      },
      isReadable: () => true,
    });
    expect(heard).toMatchObject({ standings: [standing], asksThem: true });
  },
);

test.each<[string, () => { told: boolean }, string]>([
  ["finds it in her words as well", () => ({ told: true }), "heard"],
  ["does not find it there", () => ({ told: false }), "unsure"],
  [
    "failed",
    () => {
      throw new Error("The judge gave no answer");
    },
    "unsure",
  ],
])(
  "what the call found told, with no word after it, is let go only if the reading %s",
  async (_, read, standing) => {
    const { standings } = await readHeard({
      count: 1,
      isFound: () => true,
      said: [TOLD],
      asked: [],
      read: () => ({ ...read(), stands: "done" }),
      readLate: async () => new Set(),
      isReadable: () => true,
    });
    expect(standings).toEqual([standing] as typeof standings);
  },
);
