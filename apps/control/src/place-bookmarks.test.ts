import { describe, expect, test } from "bun:test";
import { formatPlaceRecall, PlaceBookmarkStore } from "./place-bookmarks.ts";

describe("PlaceBookmarkStore (Phase 3)", () => {
  test("saves bounded text-only context bookmarks and formats concise recall summaries", () => {
    const store = new PlaceBookmarkStore({ maxPerSession: 2 });
    const first = store.save({
      sessionId: "sess-1",
      appName: "Ghostty",
      windowTitle: "brave-core",
      t3ThreadId: "thread-1",
      t3ThreadTitle: "Fix retry loop",
      decisionSummary: "Deciding whether the stale retry comment still applies.",
    });
    expect(formatPlaceRecall(first)).toBe(
      'You were working in Ghostty (brave-core) and T3 thread "Fix retry loop": Deciding whether the stale retry comment still applies.',
    );

    store.save({ sessionId: "sess-1", decisionSummary: "Second decision" });
    const third = store.save({ sessionId: "sess-1", decisionSummary: "Third decision" });
    expect(store.list("sess-1").map((b) => b.decisionSummary)).toEqual([
      "Second decision",
      "Third decision",
    ]);
    expect(store.latest("sess-1")?.id).toBe(third.id);
    expect(store.remove("sess-1", third.id)).toBe(true);
    expect(store.latest("sess-1")?.decisionSummary).toBe("Second decision");
    expect(store.clear("sess-1")).toBe(true);
    expect(store.list("sess-1")).toEqual([]);
  });
});
