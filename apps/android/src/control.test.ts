import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createAndroidCommand,
  AndroidCommandReceipts,
  PendingCleanup,
  VoiceStartupFence,
} from "./control.ts";

ownClock();

describe("Android control", () => {
  test("builds a fenced Android command without credentials", () => {
    const value = createAndroidCommand(
      { sessionId: "voice-a", connectionEpoch: 3, provider: "openai" },
      "TaskCancel",
      { reason: "stop" },
      "task-a",
    );
    expect(value).toMatchObject({
      sessionId: "voice-a",
      connectionEpoch: 3,
      source: "android",
      taskId: "task-a",
      type: "TaskCancel",
    });
    expect(JSON.stringify(value)).not.toContain("credential");
  });

  test("settles lifecycle commands only from their exact server receipt", async () => {
    const receipts = new AndroidCommandReceipts();
    const first = receipts.wait("command-a");
    expect(receipts.accept("other-command", false, {})).toBeFalse();
    expect(receipts.accept("command-a", false, { status: "succeeded" })).toBeTrue();
    await expect(first).resolves.toEqual({
      sent: true,
      duplicate: false,
      outcome: { status: "succeeded" },
    });

    const failed = receipts.wait("command-b");
    expect(receipts.reject("other-command", new Error("Unrelated request failed"))).toBeFalse();
    expect(
      receipts.reject("command-b", new Error("Reset is blocked by outstanding operator work")),
    ).toBeTrue();
    await expect(failed).rejects.toThrow("outstanding operator work");
  });

  test("marks a disconnected lifecycle command uncertain and retryable", async () => {
    const receipts = new AndroidCommandReceipts();
    const pending = receipts.wait("command-a");
    receipts.rejectAll("Control disconnected before command acknowledgement");
    await expect(pending).rejects.toThrow("before command acknowledgement");
  });

  test("fences a cancelled asynchronous voice startup", () => {
    const fence = new VoiceStartupFence();
    const first = fence.begin();
    fence.invalidate();
    expect(() => fence.assertCurrent(first)).toThrow("Voice startup was cancelled");
    const second = fence.begin();
    expect(() => fence.assertCurrent(second)).not.toThrow();
  });

  test("runs pending media cleanup immediately and at most once", async () => {
    const pending = new PendingCleanup();
    let calls = 0;
    const cleanup = () => {
      calls += 1;
    };
    pending.install(cleanup);
    await pending.cancel();
    await pending.cancel();
    expect(calls).toBe(1);
    pending.install(cleanup);
    pending.clear(cleanup);
    await pending.cancel();
    expect(calls).toBe(1);
  });
});
