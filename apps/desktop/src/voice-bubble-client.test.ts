import { describe, expect, test } from "bun:test";
import { bubbleCaption, createVoiceBubbleClient } from "./voice-bubble-client.ts";

test("the bubble says what was said here, not what the daemon reports about a call", () => {
  expect(bubbleCaption({ role: "assistant", text: "At nine." })).toBe("At nine.");
  expect(bubbleCaption({ role: "user", text: "When?" })).toBe("When?");
  expect(bubbleCaption({ role: "activity", text: "Started working" })).toBeUndefined();
  expect(
    bubbleCaption({ role: "assistant", text: "Norte (Confirmed)", verbatim: true }),
  ).toBeUndefined();
});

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

  test("a question or caption covers the last message only until it clears", async () => {
    const shown: unknown[] = [];
    const client = createVoiceBubbleClient({
      api: {
        enter: async () => ({ available: true }),
        exit: async () => ({ available: true }),
        present: async ({ text, working }) => (shown.push([text, working]), { available: true }),
      },
      now: () => shown.length * 1000,
      setTimer: () => 1,
      clearTimer: () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await client.setText("Book a table");
    await client.enter();
    await client.setWork("Checking times", true);
    await client.setWork("Waiting for your answer", false);
    await client.setWork("", false);
    expect(shown).toEqual([
      ["Book a table", false],
      ["Checking times", true],
      ["Waiting for your answer", false],
      ["Book a table", false],
    ]);
  });

  test("enterOrDegrade returns entered true when enter and initial present succeed", async () => {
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

    await expect(client.enterOrDegrade()).resolves.toEqual({ entered: true });
    expect(client.active()).toBe(true);
    expect(calls).toMatchObject([
      ["enter", 1],
      ["present", { epoch: 1, text: "" }],
    ]);
  });

  test("enterOrDegrade degrades without throwing when enter is unavailable and suppresses present", async () => {
    const presentCalls: unknown[] = [];
    const exitCalls: unknown[] = [];
    const client = createVoiceBubbleClient({
      api: {
        enter: async () => ({ available: false, reason: "no wayland surface" }),
        exit: async () => (exitCalls.push("exit"), { available: true }),
        present: async (presentation) => (presentCalls.push(presentation), { available: true }),
      },
      now: () => 100,
      setTimer: () => 1,
      clearTimer: () => undefined,
      onError: (error) => {
        throw error;
      },
    });

    await expect(client.enterOrDegrade()).resolves.toEqual({
      entered: false,
      reason: "no wayland surface",
    });
    expect(client.active()).toBe(false);
    await client.setText("should stay hidden");
    expect(presentCalls).toEqual([]);
    expect(exitCalls).toEqual([]);
  });

  test("enterOrDegrade exits when initial present fails", async () => {
    const calls: unknown[] = [];
    const client = createVoiceBubbleClient({
      api: {
        enter: async (epoch) => (calls.push(["enter", epoch]), { available: true }),
        exit: async () => (calls.push(["exit"]), { available: true }),
        present: async (presentation) => (
          calls.push(["present", presentation]),
          { available: false, reason: "present failed" }
        ),
      },
      now: () => 100,
      setTimer: () => 1,
      clearTimer: () => undefined,
      onError: (error) => {
        throw error;
      },
    });

    await expect(client.enterOrDegrade()).resolves.toEqual({
      entered: false,
      reason: "present failed",
    });
    expect(client.active()).toBe(false);
    expect(calls).toMatchObject([["enter", 1], ["present", { epoch: 1 }], ["exit"]]);
  });

  test("enterOrDegrade captures restoreError when exit also fails", async () => {
    const calls: unknown[] = [];
    const client = createVoiceBubbleClient({
      api: {
        enter: async (epoch) => (calls.push(["enter", epoch]), { available: true }),
        exit: async () => (calls.push(["exit"]), { available: false, reason: "restore failed" }),
        present: async (presentation) => (
          calls.push(["present", presentation]),
          { available: false, reason: "present failed" }
        ),
      },
      now: () => 100,
      setTimer: () => 1,
      clearTimer: () => undefined,
      onError: (error) => {
        throw error;
      },
    });

    const result = await client.enterOrDegrade();
    expect(result).toMatchObject({ entered: false, reason: "present failed" });
    if (!result.entered) {
      expect(result.restoreError).toBeInstanceOf(Error);
      expect(result.restoreError?.message).toBe("restore failed");
    }
    expect(client.active()).toBe(false);
    expect(calls).toMatchObject([["enter", 1], ["present", { epoch: 1 }], ["exit"]]);
  });
});
