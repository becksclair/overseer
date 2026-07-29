import { describe, expect, test } from "bun:test";
import {
  createAndroidCommand,
  PendingCleanup,
  readSessionCursor,
  VoiceStartupFence,
  writeSessionCursor,
} from "./control.ts";

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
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

  test("advances but never regresses a per-session replay cursor", () => {
    const storage = new MemoryStorage() as unknown as Storage;
    writeSessionCursor(storage, "voice-a", 4);
    writeSessionCursor(storage, "voice-a", 2);
    expect(readSessionCursor(storage, "voice-a")).toBe(4);
    expect(readSessionCursor(storage, "voice-b")).toBe(0);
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
