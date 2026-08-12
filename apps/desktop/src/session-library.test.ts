import { describe, expect, test } from "bun:test";
import type { SessionCatalogItem } from "@overseer/protocol";
import {
  clearSessionCursor,
  createNewSessionSelection,
  persistSessionSelection,
  readSessionCursor,
  resumeSessionSelection,
  sessionCursorKey,
  sessionLifecycleLabel,
  writeSessionCursor,
} from "./session-library.ts";

class MemoryStore {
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

const item = (overrides: Partial<SessionCatalogItem> = {}): SessionCatalogItem => ({
  sessionId: "voice-1",
  provider: "openai",
  createdAt: "2026-07-29T00:00:00.000Z",
  updatedAt: "2026-07-29T00:01:00.000Z",
  lastSequence: 4,
  threadGeneration: 1,
  contextEpoch: 1,
  contextStartSequence: 0,
  hasOutstandingWork: false,
  persona: { id: "base", revision: 1, displayName: "Base" },
  ...overrides,
});

describe("desktop session library", () => {
  test("keeps new and exact-resume selection explicit", () => {
    expect(createNewSessionSelection().sessionId).toStartWith("desktop-");
    expect(createNewSessionSelection(() => "new-id")).toEqual({
      mode: "new",
      sessionId: "desktop-new-id",
    });
    expect(resumeSessionSelection("voice-1")).toEqual({ mode: "resume", sessionId: "voice-1" });
    expect(() => resumeSessionSelection("")).toThrow("required");
  });

  test("persists exact resume IDs and clears the selection for new sessions", () => {
    const store = new MemoryStore();
    const key = "overseer.desktop.selectedSessionId";
    store.setItem(key, "stale-session");

    persistSessionSelection(store, resumeSessionSelection("voice-1"));
    expect(store.getItem(key)).toBe("voice-1");

    persistSessionSelection(
      store,
      createNewSessionSelection(() => "new-id"),
    );
    expect(store.getItem(key)).toBeNull();
  });

  test("stores independent bounded cursors per session", () => {
    const store = new MemoryStore();
    writeSessionCursor(store, "voice-1", 4);
    writeSessionCursor(store, "voice-2", 9);
    expect(readSessionCursor(store, "voice-1")).toBe(4);
    expect(readSessionCursor(store, "voice-2")).toBe(9);
    store.setItem(sessionCursorKey("voice-1"), "not-a-cursor");
    expect(readSessionCursor(store, "voice-1")).toBe(0);
    clearSessionCursor(store, "voice-2");
    expect(readSessionCursor(store, "voice-2")).toBe(0);
  });

  test("renders reset and recoverable deletion state without internal details", () => {
    expect(sessionLifecycleLabel(item({ threadGeneration: 2, contextStartSequence: 4 }))).toBe(
      "Generation 2 · earlier history retained",
    );
    expect(
      sessionLifecycleLabel(
        item({
          deletion: {
            deletionOperationId: "deletion-1",
            scope: { kind: "session", sessionId: "voice-1" },
            state: "indeterminate",
            sessionCount: 1,
            targetCount: 1,
            counts: { pending: 0, "verified-absent": 0, failed: 0, indeterminate: 1 },
          },
        }),
      ),
    ).toBe("Deletion uncertain — retry required");
  });
});
