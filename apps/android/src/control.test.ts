import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import {
  createAndroidCommand,
  AndroidCommandReceipts,
  clearSessionCursor,
  geminiDeliveryReadRequest,
  PendingCleanup,
  readSessionCursor,
  VoiceStartupFence,
  writeSessionCursor,
} from "./control.ts";

/** Gemini tests run only with OVERSEER_ENABLE_GEMINI=1, the daemon's own switch. */
const geminiTest = test.skipIf(!geminiEnabled(process.env));

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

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

  geminiTest("reads fresh Gemini startup delivery from the authenticated session fence", () => {
    expect(
      geminiDeliveryReadRequest(
        {
          type: "session",
          sessionId: "voice-new",
          connectionEpoch: 4,
          provider: "gemini",
          recipientId: "android:device-a",
          owner: "android",
          threadGeneration: 2,
          contextEpoch: 3,
          persona: { id: "sky", revision: 1, displayName: "Sky" },
          livePersona: {
            provider: "gemini",
            voice: "Kore",
            systemInstruction: "Test",
            promptHash: "a".repeat(64),
          },
        },
        "device-a",
        0,
      ),
    ).toEqual({
      voiceSessionId: "voice-new",
      recipientId: "android:device-a",
      owner: "android",
      connectionEpoch: 4,
      expectedThreadGeneration: 2,
      expectedContextEpoch: 3,
      afterCursor: 0,
    });
  });

  test("advances but never regresses a per-session replay cursor", () => {
    const storage = new MemoryStorage() as unknown as Storage;
    writeSessionCursor(storage, "voice-a", 4);
    writeSessionCursor(storage, "voice-a", 2);
    expect(readSessionCursor(storage, "voice-a")).toBe(4);
    expect(readSessionCursor(storage, "voice-b")).toBe(0);
    clearSessionCursor(storage, "voice-a");
    expect(readSessionCursor(storage, "voice-a")).toBe(0);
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
    expect(receipts.reject("other-command", "Unrelated request failed")).toBeFalse();
    expect(
      receipts.reject("command-b", "Reset is blocked by outstanding operator work"),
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
