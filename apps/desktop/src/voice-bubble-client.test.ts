import { describe, expect, test } from "bun:test";
import { createVoiceBubbleClient } from "./voice-bubble-client.ts";

describe("voice bubble renderer client", () => {
  test("fences each entry with a new epoch and publishes only while active", async () => {
    const calls: unknown[] = [];
    const client = createVoiceBubbleClient({
      api: {
        enter: async (epoch) => (calls.push(["enter", epoch]), { available: true }),
        exit: async () => (calls.push(["exit"]), { available: true }),
        present: async (presentation) => (
          calls.push(["present", presentation]),
          { available: true }
        ),
      },
      now: () => 100,
      setTimer: () => 1,
      clearTimer: () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await client.setText("hidden");
    expect(calls).toEqual([]);
    await client.enter();
    await client.exit();
    await client.enter();
    expect(calls).toMatchObject([
      ["enter", 1],
      ["present", { epoch: 1, text: "hidden" }],
      ["exit"],
      ["enter", 3],
      ["present", { epoch: 3, text: "hidden" }],
    ]);
  });
});
