import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { MAX_SNAPSHOT_AX_CHARS, MAX_SNAPSHOT_BYTES, SnapshotStore } from "./snapshot-store.ts";
import { VALID_PNG } from "./test-support.ts";

ownClock();

describe("SnapshotStore", () => {
  test("stores valid PNG snapshots in memory and purges cleanly on Clear, disconnect, TTL, and clearAll", () => {
    let clock = 1_000;
    const store = new SnapshotStore({ ttlMs: 10_000, armWindowMs: 5_000, now: () => clock });
    const meta = store.put({
      sessionId: "sess-1",
      ownerId: "desktop-1",
      connectionEpoch: 2,
      png: VALID_PNG,
      imageWidth: 800,
      imageHeight: 600,
      window: {
        id: 42,
        title: "Ghostty — overseer",
        bundleId: "com.mitchellh.ghostty",
        ownerName: "Ghostty",
        pid: 1234,
      },
      axText: "error TS2345",
      pointer: { x: 100, y: 200, insideWindow: true },
    });
    expect(meta.sizeBytes).toBe(VALID_PNG.length);
    expect(meta.hasAxText).toBe(true);
    expect(store.latest("sess-1")?.snapshotId).toBe(meta.snapshotId);
    expect(store.latest("sess-1")?.armedUntil).toBe(6_000);

    expect(store.clearByConnection("sess-1", 1)).toBe(false);
    expect(store.clearByConnection("sess-1", 2)).toBe(true);
    expect(store.latest("sess-1")).toBeUndefined();

    store.put({
      sessionId: "sess-1",
      ownerId: "desktop-1",
      connectionEpoch: 3,
      png: VALID_PNG,
      imageWidth: 800,
      imageHeight: 600,
      window: { id: 43, title: "Figma", ownerName: "Figma", pid: 2222 },
    });
    clock += 10_001;
    expect(store.latest("sess-1")).toBeUndefined();

    store.put({
      sessionId: "sess-2",
      ownerId: "desktop-1",
      connectionEpoch: 1,
      png: VALID_PNG,
      imageWidth: 640,
      imageHeight: 480,
      window: { id: 44, title: "Code", ownerName: "Code", pid: 3333 },
    });
    store.clearAll();
    expect(store.hasActive("sess-2")).toBe(false);
  });

  test("drops pixels and AX text after the TTL without a store access", async () => {
    const store = new SnapshotStore({ ttlMs: 25 });
    store.put({
      sessionId: "idle",
      ownerId: "desktop",
      connectionEpoch: 1,
      png: VALID_PNG,
      imageWidth: 100,
      imageHeight: 100,
      window: { id: 1, title: "App", ownerName: "App", pid: 10 },
      axText: "private screen label",
    });
    // A public read would sweep the stale record and hide a timer regression.
    const retained = Reflect.get(store, "bySession") as Map<string, unknown>;
    expect(retained.has("idle")).toBe(true);
    await Bun.sleep(80);
    expect(retained.has("idle")).toBe(false);
  });

  test("rejects non-PNG payloads, oversized payloads, and caps AX text", () => {
    const store = new SnapshotStore();
    expect(() =>
      store.put({
        sessionId: "sess-1",
        ownerId: "desktop-1",
        connectionEpoch: 1,
        png: Buffer.from("not-a-png"),
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 1, title: "App", ownerName: "App", pid: 10 },
      }),
    ).toThrow(/valid PNG/i);

    const oversized = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
    VALID_PNG.copy(oversized);
    expect(() =>
      store.put({
        sessionId: "sess-1",
        ownerId: "desktop-1",
        connectionEpoch: 1,
        png: oversized,
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 1, title: "App", ownerName: "App", pid: 10 },
      }),
    ).toThrow(/exceeds/i);

    const longAx = "x".repeat(MAX_SNAPSHOT_AX_CHARS + 500);
    store.put({
      sessionId: "sess-1",
      ownerId: "desktop-1",
      connectionEpoch: 1,
      png: VALID_PNG,
      imageWidth: 100,
      imageHeight: 100,
      window: { id: 1, title: "App", ownerName: "App", pid: 10 },
      axText: longAx,
    });
    const stored = store.latest("sess-1");
    expect(stored?.axText?.length).toBe(MAX_SNAPSHOT_AX_CHARS);
    expect(stored?.axTruncated).toBe(true);
  });

  test("enforces bounded rolling capacity when maxPerSession > 1", () => {
    const store = new SnapshotStore({ maxPerSession: 2 });
    for (const id of [1, 2, 3]) {
      store.put({
        sessionId: "sess-1",
        ownerId: "desktop-1",
        connectionEpoch: 1,
        png: VALID_PNG,
        imageWidth: 100,
        imageHeight: 100,
        window: { id, title: `Win ${id}`, ownerName: "App", pid: 10 },
      });
    }
    expect(store.list("sess-1").map((s) => s.window.id)).toEqual([2, 3]);
  });
});
