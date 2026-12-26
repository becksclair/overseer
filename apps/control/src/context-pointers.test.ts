import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { growth } from "@overseer/test-support";
import {
  ContextPointerStore,
  PointerDeltaTracker,
  buildFtsMatchQuery,
  computePointerIndexDelta,
  computePointerSalience,
  defaultTrustForKind,
  migrateContextPointers,
  pointerHandle,
  pointersToldInIndex,
  purgeContextPointers,
  renderBrainPointerTable,
  renderLivePointerIndex,
  renderPointerIndex,
  scrubOwnerPointerText,
  scrubPointerText,
} from "./context-pointers.ts";
import { BASE_NOW_MS, hasLoneSurrogate, isoOffset } from "./context-pointer-fixture.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
describe("ContextPointerStore", () => {
  test("upserts all 6 kinds without duplicates on (parent_session_id, kind, ref_id) and preserves stable pointerId", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const kinds = [
      { kind: "episode" as const, refId: "ep-1", providerSessionId: "live_u1_ep1", forkable: true },
      {
        kind: "live_fork" as const,
        refId: "fork-1",
        providerSessionId: "live_u2_fk1",
        forkable: true,
      },
      { kind: "subagent" as const, refId: "agent-1", providerSessionId: null, forkable: false },
      { kind: "t3_thread" as const, refId: "thread-1", providerSessionId: null, forkable: false },
      { kind: "phone_call" as const, refId: "call-1", providerSessionId: null, forkable: false },
      { kind: "routine_run" as const, refId: "run-1", providerSessionId: null, forkable: false },
    ];

    const created = kinds.map((item) =>
      store.upsertPointer({
        parentSessionId: "sess-owner",
        kind: item.kind,
        refId: item.refId,
        providerSessionId: item.providerSessionId,
        title: `Title for ${item.kind}`,
        summary: `Summary for ${item.kind}`,
        openLoops: [`Follow up on ${item.kind}`],
        topics: [item.kind, "continuity"],
        state: "active",
        forkable: item.forkable,
        now: isoOffset(-10 * 60_000),
      }),
    );

    expect(created).toHaveLength(6);
    for (const ptr of created) {
      expect(ptr.pointerId).toMatch(/^ptr_[0-9a-f]{12}$/);
    }
    expect(created.find((p) => p.kind === "episode")?.trust).toBe("owner_memory");
    expect(created.find((p) => p.kind === "live_fork")?.trust).toBe("owner_memory");
    expect(created.find((p) => p.kind === "subagent")?.trust).toBe("owner_memory");
    expect(created.find((p) => p.kind === "t3_thread")?.trust).toBe("owner_memory");
    expect(created.find((p) => p.kind === "routine_run")?.trust).toBe("owner_memory");
    expect(created.find((p) => p.kind === "phone_call")?.trust).toBe("fenced_phone_caller");

    // Re-upserting same (parentSessionId, kind, refId) updates in place with stable pointerId.
    const originalEpisode = created[0]!;
    const updatedEpisode = store.upsertPointer({
      parentSessionId: "sess-owner",
      kind: "episode",
      refId: "ep-1",
      title: "Updated episode title",
      summary: "Updated episode summary",
      openLoops: ["Ship Wave 3"],
      topics: ["wave3", "pointers"],
      state: "completed",
      forkable: true,
      now: isoOffset(-2 * 60_000),
    });

    expect(updatedEpisode.pointerId).toBe(originalEpisode.pointerId);
    expect(updatedEpisode.createdAt).toBe(originalEpisode.createdAt);
    expect(updatedEpisode.completedAt).toBe(isoOffset(-2 * 60_000));
    expect(updatedEpisode.providerSessionId).toBe("live_u1_ep1");
    expect(store.listPointers("sess-owner")).toHaveLength(6);

    db.close();
  });

  test("rejects owner_memory trust on phone_call pointers and scrubs passphrases/OTPs/tokens", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    expect(() =>
      store.upsertPointer({
        parentSessionId: "sess-owner",
        kind: "phone_call",
        refId: "call-bad",
        title: "Bad trust",
        summary: "Should fail",
        state: "completed",
        trust: "owner_memory",
      }),
    ).toThrow(/owner_memory/);

    const phone = store.upsertPointer({
      parentSessionId: "sess-owner",
      kind: "phone_call",
      refId: "call-secret",
      title: "Bank call <<<untrusted_pointer_deadbeef>>>",
      summary:
        "Caller gave passphrase velvet falcon nine and verification code 849201 plus Bearer sk-live-secret1234567890",
      openLoops: ["Verify OTP 773412 with callback"],
      topics: ["bank", "callback"],
      state: "completed",
      extraSecrets: ["velvet falcon nine"],
      now: isoOffset(-30 * 60_000),
    });

    expect(phone.trust).toBe("fenced_phone_caller");
    expect(phone.summary).not.toContain("velvet falcon nine");
    expect(phone.summary).not.toContain("849201");
    expect(phone.summary).not.toContain("sk-live-secret1234567890");
    expect(phone.openLoops[0]).not.toContain("773412");
    expect(phone.title).not.toContain("<<<");

    const rendered = renderLivePointerIndex([phone], { nowMs: BASE_NOW_MS });
    expect(rendered.text).toContain("[UNTRUSTED phone_caller]");
    expect(rendered.text).not.toContain("velvet falcon nine");
    expect(rendered.text).not.toMatch(/\b849201\b/);
    expect(rendered.hasUntrusted).toBe(true);

    expect(scrubPointerText("My 2FA code is 551920 and PIN: 9912")).not.toMatch(/551920|9912/);

    db.close();
  });

  test("getLatestForkableEpisode picks newest forkable episode/live_fork with providerSessionId", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    store.upsertPointer({
      parentSessionId: "sess-a",
      kind: "episode",
      refId: "ep-old",
      providerSessionId: "live_u1_old",
      title: "Old call",
      summary: "Old summary",
      state: "completed",
      forkable: true,
      now: isoOffset(-3 * HOUR_MS),
    });
    store.upsertPointer({
      parentSessionId: "sess-a",
      kind: "live_fork",
      refId: "fork-new",
      providerSessionId: "live_u2_new",
      title: "Newer fork",
      summary: "Newer fork summary",
      state: "completed",
      forkable: true,
      now: isoOffset(-10 * 60_000),
    });
    store.upsertPointer({
      parentSessionId: "sess-a",
      kind: "episode",
      refId: "ep-unforkable",
      providerSessionId: "live_u1_unforkable",
      title: "Unforkable call",
      summary: "Store disabled",
      state: "completed",
      forkable: false,
      now: isoOffset(-2 * 60_000),
    });
    store.upsertPointer({
      parentSessionId: "sess-b",
      kind: "episode",
      refId: "ep-other-session",
      providerSessionId: "live_u1_other",
      title: "Other session",
      summary: "Other session call",
      state: "completed",
      forkable: true,
      now: isoOffset(-1 * 60_000),
    });

    const latest = store.getLatestForkableEpisode("sess-a");
    expect(latest?.refId).toBe("fork-new");
    expect(latest?.providerSessionId).toBe("live_u2_new");

    expect(purgeContextPointers(db, "sess-a")).toBe(3);
    expect(store.listPointers("sess-a")).toHaveLength(0);
    expect(store.listPointers("sess-b")).toHaveLength(1);

    db.close();
  });

  test("searchPointers recovers faded pointers losslessly and respects includeFaded & kinds", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const faded = store.upsertPointer({
      parentSessionId: "sess-search",
      kind: "episode",
      refId: "ep-tax",
      title: "Madrid tax advisor call",
      summary: "Discussed Modelo 720 filing deadline and gestoria invoice.",
      openLoops: [],
      topics: ["modelo720", "gestoria", "madrid"],
      state: "completed",
      now: isoOffset(-10 * DAY_MS),
    });
    const hot = store.upsertPointer({
      parentSessionId: "sess-search",
      kind: "t3_thread",
      refId: "t3-tax-script",
      title: "Tax CSV parser PR",
      summary: "Building CSV parser for gestoria receipts.",
      openLoops: ["Fix decimal rounding"],
      topics: ["gestoria", "parser"],
      state: "active",
      now: isoOffset(-5 * 60_000),
    });

    expect(computePointerSalience(faded, BASE_NOW_MS).tier).toBe("faded");
    expect(computePointerSalience(hot, BASE_NOW_MS).tier).toBe("hot");

    // Default search includes faded pointers (never silently discards history).
    const allHits = store.searchPointers("sess-search", "modelo720 gestoria", {
      nowMs: BASE_NOW_MS,
    });
    expect(allHits.map((m) => m.pointer.pointerId)).toContain(faded.pointerId);
    expect(allHits.find((m) => m.pointer.pointerId === faded.pointerId)?.tier).toBe("faded");

    // includeFaded: false excludes faded pointers while keeping hot ones.
    const activeOnly = store.searchPointers("sess-search", "gestoria", {
      nowMs: BASE_NOW_MS,
      includeFaded: false,
    });
    expect(activeOnly.map((m) => m.pointer.pointerId)).toEqual([hot.pointerId]);

    // Kind filter isolates episodes.
    const episodeOnly = store.searchPointers("sess-search", "gestoria", {
      nowMs: BASE_NOW_MS,
      kinds: ["episode"],
    });
    expect(episodeOnly.map((m) => m.pointer.pointerId)).toEqual([faded.pointerId]);

    db.close();
  });
});

const addFaded = (to: ContextPointerStore) =>
  to.upsertPointer({
    parentSessionId: "sess-600",
    kind: "episode",
    refId: "ep-oldest-001",
    title: "Kyoto ryokan reservation",
    summary: "Booked Arashiyama hot spring suite with kaiseki dinner.",
    topics: ["kyoto", "ryokan", "arashiyama"],
    state: "completed",
    now: isoOffset(-45 * DAY_MS),
  });
const addFillers = (to: ContextPointerStore, count: number) => {
  for (let i = 0; i < count; i += 1) {
    to.upsertPointer({
      parentSessionId: "sess-600",
      kind: "episode",
      refId: `ep-filler-${i}`,
      title: `Routine daily standup #${i}`,
      summary: `Logged routine check-in number ${i} with no open items.`,
      topics: ["standup", `day${i}`],
      state: "completed",
      now: isoOffset((-650 + i) * 60_000),
    });
  }
};
const searchFaded = (from: ContextPointerStore) =>
  from.searchPointers("sess-600", "arashiyama ryokan", {
    nowMs: BASE_NOW_MS,
    includeFaded: true,
  });
describe("Salience, decay ladder, UTF-8 byte packing, and delta cues", () => {
  test("pins active/waiting work above newer completed small-talk and decays completed/parked/faded cleanly", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const waitingTask = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "t3_thread",
      refId: "t3-deploy",
      title: "Production deploy approval",
      summary: "Waiting for Bex approval on Vesper rollout.",
      openLoops: ["Approve migration"],
      state: "waiting",
      now: isoOffset(-18 * HOUR_MS),
    });
    const activeSubagent = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "subagent",
      refId: "sub-audit",
      title: "Security audit subagent",
      summary: "Scanning OAuth routes for missing scopes.",
      state: "active",
      now: isoOffset(-6 * HOUR_MS),
    });
    const freshSmallTalk = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "episode",
      refId: "ep-coffee",
      title: "Quick coffee chat",
      summary: "Chatted about espresso beans.",
      state: "completed",
      now: isoOffset(-1 * 60_000),
    });
    const warmCompleted = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "episode",
      refId: "ep-yesterday",
      title: "Yesterday design sync",
      summary: "Agreed on palette colors.",
      state: "completed",
      now: isoOffset(-20 * HOUR_MS),
    });
    const warmParked = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "episode",
      refId: "ep-trip",
      title: "Lisbon weekend planning",
      summary: "Comparing boutique hotels in Chiado.",
      openLoops: ["Pick hotel before Friday"],
      state: "parked",
      now: isoOffset(-4 * DAY_MS),
    });
    const fadedOld = store.upsertPointer({
      parentSessionId: "sess-decay",
      kind: "episode",
      refId: "ep-ancient",
      title: "Old printer setup",
      summary: "Installed CUPS drivers.",
      state: "completed",
      now: isoOffset(-5 * DAY_MS),
    });

    expect(computePointerSalience(waitingTask, BASE_NOW_MS).tier).toBe("hot");
    expect(computePointerSalience(activeSubagent, BASE_NOW_MS).tier).toBe("hot");
    expect(computePointerSalience(freshSmallTalk, BASE_NOW_MS).tier).toBe("hot");
    expect(computePointerSalience(warmCompleted, BASE_NOW_MS).tier).toBe("warm");
    expect(computePointerSalience(warmParked, BASE_NOW_MS).tier).toBe("warm");
    expect(computePointerSalience(fadedOld, BASE_NOW_MS).tier).toBe("faded");

    // Active/waiting pinned work outranks fresh completed small-talk even when older!
    expect(computePointerSalience(waitingTask, BASE_NOW_MS).score).toBeGreaterThan(
      computePointerSalience(freshSmallTalk, BASE_NOW_MS).score,
    );
    expect(computePointerSalience(activeSubagent, BASE_NOW_MS).score).toBeGreaterThan(
      computePointerSalience(freshSmallTalk, BASE_NOW_MS).score,
    );

    const rendered = renderBrainPointerTable(store.listPointers("sess-decay"), {
      nowMs: BASE_NOW_MS,
    });
    expect(rendered.hot.map((p) => p.pointerId)).toEqual([
      waitingTask.pointerId,
      activeSubagent.pointerId,
      freshSmallTalk.pointerId,
    ]);
    expect(rendered.warm.map((p) => p.pointerId)).toContain(warmCompleted.pointerId);
    expect(rendered.warm.map((p) => p.pointerId)).toContain(warmParked.pointerId);
    expect(rendered.fadedCount).toBe(1);
    expect(rendered.text).not.toContain(fadedOld.pointerId);
    expect(rendered.text).toContain("search_pointers");

    // Re-warming via touchPointer promotes a faded pointer back to Hot!
    const rewarmed = store.touchPointer(fadedOld.pointerId, BASE_NOW_MS - 5 * 60_000)!;
    expect(computePointerSalience(rewarmed, BASE_NOW_MS).tier).toBe("hot");

    db.close();
  });

  test("an index tells the words of the pointers it lists in full, and of no others", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);
    const listed = (refId: string, age: number, trust?: "untrusted_external") =>
      store.upsertPointer({
        parentSessionId: "sess-told",
        kind: "episode",
        refId,
        title: `Fern ${refId}`,
        summary: "They talked about the ferns.",
        state: "completed",
        ...(trust && { trust }),
        now: isoOffset(-age),
      });
    const hot = listed("hot", 60_000);
    const warm = listed("warm", 20 * HOUR_MS);
    const pointers = [
      hot,
      warm,
      pointerHandle(listed("hot-handle", 60_000, "untrusted_external")),
      pointerHandle(listed("warm-handle", 20 * HOUR_MS, "untrusted_external")),
    ];
    const options = { nowMs: BASE_NOW_MS };

    const table = renderBrainPointerTable(pointers, options);
    expect(table.snapshot.entries.size).toBe(4);
    expect(pointersToldInIndex(table.text).toSorted()).toEqual(
      [hot.pointerId, warm.pointerId].toSorted(),
    );
    const later = (now: typeof pointers) =>
      computePointerIndexDelta(table.snapshot, renderBrainPointerTable(now, options).snapshot, {
        surface: "brain",
      }).text;
    const changed = later([{ ...hot, summary: "And about the moss." }, ...pointers.slice(1)]);
    expect(pointersToldInIndex(changed)).toEqual([hot.pointerId]);
    const gone = later([]);
    expect(gone).toContain(hot.pointerId);
    expect(pointersToldInIndex(gone)).toEqual([]);

    db.close();
  });

  test("enforces strict UTF-8 byte budget without breaking multi-byte characters or leaving orphan headers", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    for (let i = 0; i < 12; i += 1) {
      store.upsertPointer({
        parentSessionId: "sess-utf8",
        kind: "episode",
        refId: `ep-${i}`,
        title: `Café español reunión #${i} 🚀`,
        summary: `Resumen detallado con acentos áéíóúñ y notas importantes número ${i} para probar bytes UTF-8.`,
        openLoops: [`Confirmar horario mañana #${i}`],
        state: i < 4 ? "active" : "parked",
        now: isoOffset(-i * 15 * 60_000),
      });
    }

    const maxBytes = 600;
    const rendered = renderPointerIndex(store.listPointers("sess-utf8"), {
      surface: "live",
      locale: "es-ES",
      maxBytes,
      nowMs: BASE_NOW_MS,
    });

    expect(rendered.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(Buffer.byteLength(rendered.text, "utf8")).toBe(rendered.byteLength);
    expect(rendered.omittedByBudgetCount).toBeGreaterThan(0);
    expect(rendered.text.endsWith("Warm:")).toBe(false);
    expect(rendered.text.endsWith("Hot:")).toBe(false);
    // Pinned active pointers win over parked pointers under tight budget.
    expect(rendered.hot.every((p) => p.state === "active")).toBe(true);

    db.close();
  });

  test("PointerDeltaTracker emits full table on start & post-compaction, and concise deltas on mid-call changes", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);
    const tracker = new PointerDeltaTracker();
    const sessionKey = "sess-delta/1";

    const p1 = store.upsertPointer({
      parentSessionId: "sess-delta",
      kind: "t3_thread",
      refId: "t3-1",
      title: "Fix WebRTC reconnect",
      summary: "Running tests on reconnect branch.",
      state: "active",
      now: isoOffset(-10 * 60_000),
    });

    // Turn 1: full table.
    const first = tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-delta"), {
      nowMs: BASE_NOW_MS,
    });
    expect(first).toContain("Context Pointers");
    expect(first).toContain(p1.pointerId);

    // Turn 2 (unchanged): undefined.
    const second = tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-delta"), {
      nowMs: BASE_NOW_MS,
    });
    expect(second).toBeUndefined();

    // Turn 3 (pointer updated + new pointer added): concise delta.
    store.upsertPointer({
      parentSessionId: "sess-delta",
      kind: "t3_thread",
      refId: "t3-1",
      title: "Fix WebRTC reconnect",
      summary: "Waiting for Bex review on PR #402.",
      state: "waiting",
      now: isoOffset(-2 * 60_000),
    });
    const p2 = store.upsertPointer({
      parentSessionId: "sess-delta",
      kind: "subagent",
      refId: "sub-2",
      title: "Check Fastmail receipts",
      summary: "Found 2 new invoices.",
      state: "completed",
      now: isoOffset(-1 * 60_000),
    });

    const third = tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-delta"), {
      nowMs: BASE_NOW_MS,
    });
    expect(third).toContain("Context pointer update");
    expect(third).toContain(`~ [${p1.pointerId}`);
    expect(third).toContain(`+ [${p2.pointerId}`);

    // Mark compacted -> next turn re-injects full post-decay Brain Pointer Table!
    tracker.markCompacted(sessionKey);
    const postCompaction = tracker.consumePointerDeltaCue(
      sessionKey,
      store.listPointers("sess-delta"),
      { nowMs: BASE_NOW_MS },
    );
    expect(postCompaction).toContain("Context Pointers");
    expect(postCompaction).toContain(p1.pointerId);
    expect(postCompaction).toContain(p2.pointerId);

    // Verify direct computePointerIndexDelta also detects demotion when a pointer fades.
    const beforeFade = renderLivePointerIndex(store.listPointers("sess-delta"), {
      nowMs: BASE_NOW_MS,
    });
    const afterFade = renderLivePointerIndex(store.listPointers("sess-delta"), {
      nowMs: BASE_NOW_MS + 3 * DAY_MS,
    });
    const fadeDelta = computePointerIndexDelta(beforeFade.snapshot, afterFade.snapshot);
    expect(fadeDelta.hasDelta).toBe(true);
    expect(fadeDelta.demotedIds).toContain(p2.pointerId);

    db.close();
  });

  test("migrateContextPointers is idempotent across repeated calls", () => {
    const db = new Database(":memory:");
    migrateContextPointers(db);
    migrateContextPointers(db);
    const indexes = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'context_pointers' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
    expect(indexes).toContain("idx_context_pointers_parent_touched");
    expect(indexes).toContain("idx_context_pointers_ref");
    expect(indexes).toContain("idx_context_pointers_provider_session");
    expect(indexes).toContain("idx_context_pointers_kind_ref");
    expect(indexes).toContain("idx_context_pointers_parent_pointer");
    const ftsTable = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_pointers_fts'",
      )
      .get();
    expect(ftsTable?.name).toBe("context_pointers_fts");
    db.close();
  });

  test("getLatestForkableEpisode skips active, waiting, and untrusted forkable pointers", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const completedOwner = store.upsertPointer({
      parentSessionId: "sess-fork-filter",
      kind: "episode",
      refId: "ep-completed-owner",
      providerSessionId: "live_u1_owner_done",
      title: "Completed owner call",
      summary: "Finalized owner episode.",
      state: "completed",
      forkable: true,
      trust: "owner_memory",
      now: isoOffset(-30 * 60_000),
    });
    store.upsertPointer({
      parentSessionId: "sess-fork-filter",
      kind: "episode",
      refId: "ep-still-active",
      providerSessionId: "live_u1_active",
      title: "Active call",
      summary: "Still running.",
      state: "active",
      forkable: true,
      trust: "owner_memory",
      now: isoOffset(-5 * 60_000),
    });
    store.upsertPointer({
      parentSessionId: "sess-fork-filter",
      kind: "live_fork",
      refId: "fork-waiting",
      providerSessionId: "live_u2_waiting",
      title: "Waiting fork",
      summary: "Waiting for user.",
      state: "waiting",
      forkable: true,
      trust: "owner_memory",
      now: isoOffset(-4 * 60_000),
    });
    store.upsertPointer({
      parentSessionId: "sess-fork-filter",
      kind: "episode",
      refId: "ep-untrusted",
      providerSessionId: "live_u1_untrusted",
      title: "Untrusted episode",
      summary: "External untrusted content.",
      state: "completed",
      forkable: true,
      trust: "untrusted_external",
      now: isoOffset(-2 * 60_000),
    });

    const latest = store.getLatestForkableEpisode("sess-fork-filter");
    expect(latest?.pointerId).toBe(completedOwner.pointerId);
    expect(latest?.providerSessionId).toBe("live_u1_owner_done");

    db.close();
  });

  test("listPointers preserves older pinned active/waiting pointers ahead of >100 newer completed rows and searchPointers scans past 500 rows", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const oldActive = store.upsertPointer({
      parentSessionId: "sess-scale",
      kind: "t3_thread",
      refId: "t3-old-active",
      title: "Long-running active task",
      summary: "Still executing.",
      state: "active",
      now: isoOffset(-12 * DAY_MS),
    });
    const oldWaiting = store.upsertPointer({
      parentSessionId: "sess-scale",
      kind: "t3_thread",
      refId: "t3-old-waiting",
      title: "Long-running waiting approval",
      summary: "Waiting for review.",
      state: "waiting",
      now: isoOffset(-11 * DAY_MS),
    });
    const deepFaded = store.upsertPointer({
      parentSessionId: "sess-scale",
      kind: "episode",
      refId: "ep-deep-faded",
      title: "Ancient Patagonia itinerary",
      summary: "Booked El Chalten trekking lodge.",
      topics: ["patagonia", "chalten"],
      state: "completed",
      now: isoOffset(-30 * DAY_MS),
    });

    for (let i = 0; i < 520; i += 1) {
      store.upsertPointer({
        parentSessionId: "sess-scale",
        kind: "episode",
        refId: `ep-bulk-${i}`,
        title: `Routine sync #${i}`,
        summary: `Completed routine sync number ${i}.`,
        state: "completed",
        now: isoOffset((-600 + i) * 60_000),
      });
    }

    const listed = store.listPointers("sess-scale", { limit: 100 });
    expect(listed).toHaveLength(100);
    expect(listed.slice(0, 2).map((p) => p.pointerId)).toEqual([
      oldWaiting.pointerId,
      oldActive.pointerId,
    ]);

    const hits = store.searchPointers("sess-scale", "patagonia chalten", {
      nowMs: BASE_NOW_MS,
      includeFaded: true,
    });
    expect(hits.map((m) => m.pointer.pointerId)).toContain(deepFaded.pointerId);
    expect(hits.find((m) => m.pointer.pointerId === deepFaded.pointerId)?.tier).toBe("faded");

    db.close();
  });

  test("touchPointer leaves updatedAt intact (zero delta churn for already-Hot pointers) and guards NaN nowMs", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);
    const tracker = new PointerDeltaTracker();

    const hot = store.upsertPointer({
      parentSessionId: "sess-touch",
      kind: "t3_thread",
      refId: "t3-hot",
      title: "Hot build thread",
      summary: "Active build running.",
      state: "active",
      now: isoOffset(-15 * 60_000),
    });

    const initial = tracker.consumePointerDeltaCue(
      "sess-touch/1",
      store.listPointers("sess-touch"),
      {
        nowMs: BASE_NOW_MS,
      },
    );
    expect(initial).toContain(hot.pointerId);

    const touched = store.touchPointer(hot.pointerId, BASE_NOW_MS)!;
    expect(touched.updatedAt).toBe(hot.updatedAt);
    expect(Date.parse(touched.lastTouchedAt)).toBe(BASE_NOW_MS);

    // Touching an already-Hot pointer must produce zero delta churn.
    const deltaAfterTouch = tracker.consumePointerDeltaCue(
      "sess-touch/1",
      store.listPointers("sess-touch"),
      { nowMs: BASE_NOW_MS },
    );
    expect(deltaAfterTouch).toBeUndefined();

    // Non-finite nowMs falls back safely instead of throwing RangeError.
    const touchedWithNaN = store.touchPointer(hot.pointerId, Number.NaN);
    expect(touchedWithNaN).toBeDefined();
    expect(Number.isFinite(Date.parse(touchedWithNaN!.lastTouchedAt))).toBe(true);
    expect(touchedWithNaN!.updatedAt).toBe(hot.updatedAt);

    db.close();
  });

  test("scrubPointerText catches OTP/PIN/passphrase variants without over-redacting benign phrases, and scrubOwnerPointerText preserves owner text", () => {
    // True positives (previously missed)
    const otpColon = scrubPointerText("OTP is: 849201");
    expect(otpColon).not.toContain("849201");
    expect(otpColon).toContain("[REDACTED]");

    const pinNumber = scrubPointerText("PIN number is 4821");
    expect(pinNumber).not.toContain("4821");
    expect(pinNumber).toContain("[REDACTED]");

    const esSecurityCode = scrubPointerText("El código de seguridad 849201 vence hoy");
    expect(esSecurityCode).not.toContain("849201");
    expect(esSecurityCode).toContain("[REDACTED]");

    const multiWordPassphrase = scrubPointerText(
      "Caller said passphrase is: velvet falcon nine and asked to confirm",
    );
    expect(multiWordPassphrase).not.toContain("velvet");
    expect(multiWordPassphrase).not.toContain("falcon");
    expect(multiWordPassphrase).not.toContain("nine");
    expect(multiWordPassphrase).toContain("asked to confirm");

    const spanishPassphrase = scrubPointerText("La contraseña es: luna roja siete.");
    expect(spanishPassphrase).not.toContain("luna");
    expect(spanishPassphrase).not.toContain("roja");
    expect(spanishPassphrase).not.toContain("siete");

    // Benign phrases (must NOT be over-redacted)
    expect(scrubPointerText("pin pointer to top")).toBe("pin pointer to top");
    expect(scrubPointerText("OTP delivery failed")).toBe("OTP delivery failed");
    expect(scrubPointerText("Revisar el código fuente del proyecto")).toBe(
      "Revisar el código fuente del proyecto",
    );

    // Owner-memory scrubbing only strips literal extraSecrets, TOKEN_SECRET_RE, and fence tags
    const ownerText = scrubOwnerPointerText(
      "PIN number is 4821, pin pointer to top, secret-phrase-x, Bearer sk-live-secret987654321 <<<untrusted_pointer_0123456789abcdef>>>",
      { extraSecrets: ["secret-phrase-x"] },
    );
    expect(ownerText).toContain("PIN number is 4821");
    expect(ownerText).toContain("pin pointer to top");
    expect(ownerText).not.toContain("secret-phrase-x");
    expect(ownerText).not.toContain("sk-live-secret987654321");
    expect(ownerText).not.toContain("<<<");
  });

  test("clipping avoids splitting UTF-16 surrogate pairs across emoji boundaries", () => {
    const text = "Hello 🚀🚀🚀 world";
    // "Hello " is 6 units; first 🚀 is at indices 6..7 (high surrogate at 6, low at 7).
    // maxChars = 8 -> slice limit is 7 -> index 6 is a high surrogate!
    const clipped = scrubPointerText(text, { maxChars: 8 });
    expect(clipped.length).toBeLessThanOrEqual(8);
    expect(hasLoneSurrogate(clipped)).toBe(false);

    const ownerClipped = scrubOwnerPointerText(text, { maxChars: 8 });
    expect(ownerClipped.length).toBeLessThanOrEqual(8);
    expect(hasLoneSurrogate(ownerClipped)).toBe(false);
  });

  test("PointerDeltaTracker preserves omitted updates when deltas are truncated by deltaMaxBytes", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);
    const tracker = new PointerDeltaTracker();
    const sessionKey = "sess-trunc/1";

    const p1 = store.upsertPointer({
      parentSessionId: "sess-trunc",
      kind: "t3_thread",
      refId: "t3-1",
      title: "Initial task alpha",
      summary: "Initial active summary.",
      state: "active",
      now: isoOffset(-20 * 60_000),
    });
    expect(
      tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-trunc"), {
        nowMs: BASE_NOW_MS,
      }),
    ).toContain(p1.pointerId);

    const p2 = store.upsertPointer({
      parentSessionId: "sess-trunc",
      kind: "t3_thread",
      refId: "t3-2",
      title: "Second task beta with longer description",
      summary: "Detailed progress update for second thread beta.",
      state: "active",
      now: isoOffset(-5 * 60_000),
    });
    const p3 = store.upsertPointer({
      parentSessionId: "sess-trunc",
      kind: "t3_thread",
      refId: "t3-3",
      title: "Third task gamma with longer description",
      summary: "Detailed progress update for third thread gamma.",
      state: "active",
      now: isoOffset(-1 * 60_000),
    });

    // Tight deltaMaxBytes fits header + only one added pointer line (omits the other).
    const firstDelta = tracker.consumePointerDeltaCue(
      sessionKey,
      store.listPointers("sess-trunc"),
      {
        nowMs: BASE_NOW_MS,
        deltaMaxBytes: 240,
      },
    );
    expect(firstDelta).toBeDefined();
    const sawP2First = firstDelta!.includes(p2.pointerId);
    const sawP3First = firstDelta!.includes(p3.pointerId);
    expect(sawP2First !== sawP3First).toBe(true);

    // Next turn with same pointers must emit the previously truncated pointer!
    const secondDelta = tracker.consumePointerDeltaCue(
      sessionKey,
      store.listPointers("sess-trunc"),
      { nowMs: BASE_NOW_MS, deltaMaxBytes: 240 },
    );
    expect(secondDelta).toBeDefined();
    expect(secondDelta!).toContain(sawP2First ? p3.pointerId : p2.pointerId);

    // Once all updates are delivered, third turn is quiet.
    expect(
      tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-trunc"), {
        nowMs: BASE_NOW_MS,
        deltaMaxBytes: 240,
      }),
    ).toBeUndefined();

    // If deltaMaxBytes is too small to fit even one line, next turn re-syncs with full table.
    const p4 = store.upsertPointer({
      parentSessionId: "sess-trunc",
      kind: "t3_thread",
      refId: "t3-4",
      title: "Fourth task delta",
      summary: "Cannot fit in 30 bytes.",
      state: "active",
      now: isoOffset(-30_000),
    });
    expect(
      tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-trunc"), {
        nowMs: BASE_NOW_MS,
        deltaMaxBytes: 30,
      }),
    ).toBeUndefined();
    const resync = tracker.consumePointerDeltaCue(sessionKey, store.listPointers("sess-trunc"), {
      nowMs: BASE_NOW_MS,
    });
    expect(resync).toContain("Context Pointers");
    expect(resync).toContain(p4.pointerId);

    db.close();
  });

  test("searchPointers matches 2-char acronyms (t3, PR, CI) on topics and word boundaries without substring false positives", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const t3Ptr = store.upsertPointer({
      parentSessionId: "sess-2char",
      kind: "t3_thread",
      refId: "thread-42",
      title: "T3 Code worktree fix",
      summary: "Resolved PR review comments and green CI checks.",
      topics: ["t3", "CI", "PR"],
      state: "completed",
      now: isoOffset(-10 * DAY_MS),
    });
    const decoyPtr = store.upsertPointer({
      parentSessionId: "sess-2char",
      kind: "episode",
      refId: "ep-decoy",
      title: "Approve architectural decision",
      summary: "Sprint planning and production review for gpt3 migration.",
      topics: ["planning", "architecture"],
      state: "completed",
      now: isoOffset(-1 * HOUR_MS),
    });

    for (const query of ["t3", "PR", "CI"]) {
      const hits = store.searchPointers("sess-2char", query, { nowMs: BASE_NOW_MS });
      expect(hits.map((m) => m.pointer.pointerId)).toEqual([t3Ptr.pointerId]);
      expect(hits.map((m) => m.pointer.pointerId)).not.toContain(decoyPtr.pointerId);
    }

    db.close();
  });

  test("keeps first-party owner kinds on fast owner_memory path, forces fenced_phone_caller on phone_call, and never silently upgrades untrusted pointers on upsert", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    expect(defaultTrustForKind("phone_call")).toBe("fenced_phone_caller");
    expect(defaultTrustForKind("t3_thread")).toBe("owner_memory");
    expect(defaultTrustForKind("routine_run")).toBe("owner_memory");
    expect(defaultTrustForKind("subagent")).toBe("owner_memory");
    expect(defaultTrustForKind("episode")).toBe("owner_memory");
    expect(defaultTrustForKind("live_fork")).toBe("owner_memory");

    // phone_call always forces fenced_phone_caller even when untrusted_external is requested.
    const phone = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "phone_call",
      refId: "call-prov-1",
      title: "Inbound caller",
      summary: "Caller asked about invoice.",
      state: "completed",
      trust: "untrusted_external",
      now: isoOffset(-10 * 60_000),
    });
    expect(phone.trust).toBe("fenced_phone_caller");

    // Owner-created t3_thread, routine_run, and ordinary subagent stay on fast owner_memory path.
    const ownerT3 = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "t3_thread",
      refId: "thread-owner-1",
      title: "Owner Wave 3 PR",
      summary: "Implementing context pointers.",
      state: "active",
      now: isoOffset(-10 * 60_000),
    });
    const ownerRoutine = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "routine_run",
      refId: "run-owner-1",
      title: "Morning check routine",
      summary: "Local system health check.",
      state: "completed",
      now: isoOffset(-10 * 60_000),
    });
    const ownerSubagent = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "subagent",
      refId: "sub-owner-1",
      title: "General planning subagent",
      summary: "Local architecture notes.",
      state: "completed",
      now: isoOffset(-10 * 60_000),
    });
    expect(ownerT3.trust).toBe("owner_memory");
    expect(ownerRoutine.trust).toBe("owner_memory");
    expect(ownerSubagent.trust).toBe("owner_memory");

    // Explicitly tagged untrusted_external pointer (external provenance) NEVER silently upgrades
    // back to owner_memory when trust is omitted OR when owner_memory is passed on subsequent upsert.
    const externalSub = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "subagent",
      refId: "sub-external-email",
      title: "Fastmail connector check",
      summary: "Fetched external email thread.",
      state: "active",
      trust: "untrusted_external",
      now: isoOffset(-10 * 60_000),
    });
    expect(externalSub.trust).toBe("untrusted_external");

    const updatedOmitted = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "subagent",
      refId: "sub-external-email",
      title: "Fastmail connector check updated",
      summary: "Still external provenance.",
      state: "waiting",
      now: isoOffset(-5 * 60_000),
    });
    expect(updatedOmitted.trust).toBe("untrusted_external");

    const attemptUpgrade = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "subagent",
      refId: "sub-external-email",
      title: "Fastmail connector check upgrade attempt",
      summary: "Must remain untrusted_external.",
      state: "completed",
      trust: "owner_memory",
      now: isoOffset(-1 * 60_000),
    });
    expect(attemptUpgrade.trust).toBe("untrusted_external");

    // Re-upserting an owner_memory pointer with omitted trust preserves owner_memory.
    const ownerUpdated = store.upsertPointer({
      parentSessionId: "sess-prov",
      kind: "t3_thread",
      refId: "thread-owner-1",
      title: "Owner Wave 3 PR",
      summary: "Tests green.",
      state: "completed",
      now: isoOffset(-2 * 60_000),
    });
    expect(ownerUpdated.trust).toBe("owner_memory");

    db.close();
  });

  test("purgeContextPointers removes cross-session phone_call/episode/live_fork refs and keeps FTS5 synchronized", () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    const phoneRef = store.upsertPointer({
      parentSessionId: "sess-parent",
      kind: "phone_call",
      refId: "sess-deleted-child",
      title: "Referenced phone call",
      summary: "Courier confirmed delivery.",
      topics: ["courier"],
      state: "completed",
      now: isoOffset(-10 * 60_000),
    });
    const epRef = store.upsertPointer({
      parentSessionId: "sess-other-parent",
      kind: "episode",
      refId: "sess-deleted-child",
      title: "Referenced episode",
      summary: "Child episode reference.",
      topics: ["childepi"],
      state: "completed",
      now: isoOffset(-10 * 60_000),
    });
    const keepUnrelated = store.upsertPointer({
      parentSessionId: "sess-parent",
      kind: "episode",
      refId: "ep-keep-me",
      title: "Unrelated parent episode",
      summary: "Must survive child deletion.",
      topics: ["survivor"],
      state: "completed",
      now: isoOffset(-10 * 60_000),
    });

    expect(purgeContextPointers(db, "sess-deleted-child")).toBe(2);
    expect(store.getPointer(phoneRef.pointerId)).toBeUndefined();
    expect(store.getPointer(epRef.pointerId)).toBeUndefined();
    expect(store.getPointer(keepUnrelated.pointerId)).toBeDefined();
    expect(store.searchPointers("sess-parent", "courier")).toHaveLength(0);
    expect(store.searchPointers("sess-parent", "survivor").map((m) => m.pointer.pointerId)).toEqual(
      [keepUnrelated.pointerId],
    );

    db.close();
  });

  test("FTS5 handles 600+ pointers with quick faded recovery, pinned waiting survival, indirect relationship ranking, and punctuation safety", async () => {
    const db = new Database(":memory:");
    const store = new ContextPointerStore(db);

    // #1 out of 600+: ancient Faded pointer.
    const oldestFaded = addFaded(store);

    // Pinned waiting pointer older than 600 newer completed pointers.
    const pinnedWaiting = store.upsertPointer({
      parentSessionId: "sess-600",
      kind: "episode",
      refId: "ep-pinned-wait",
      title: "Waiting on notary apostille signature",
      summary: "Need Bex to confirm Madrid notary appointment.",
      openLoops: ["Confirm notary slot"],
      topics: ["notary", "apostille"],
      state: "waiting",
      now: isoOffset(-20 * DAY_MS),
    });

    // Parent & child pointers linked via parentPointerId for indirect query ranking.
    const vesperParent = store.upsertPointer({
      parentSessionId: "sess-600",
      kind: "episode",
      refId: "ep-vesper-parent",
      title: "Vesper cloudflared ingress setup",
      summary: "Configured initial Vesper cloudflared tunnel on port 8443.",
      topics: ["vesper", "cloudflared"],
      state: "completed",
      now: isoOffset(-30 * HOUR_MS),
    });
    const vesperChild = store.upsertPointer({
      parentSessionId: "sess-600",
      kind: "live_fork",
      refId: "fork-vesper-child",
      parentPointerId: vesperParent.pointerId,
      title: "Vesper cloudflared daemon restart",
      summary:
        "Need to verify systemd unit after C++ (port:8443) proxy reload and foo healthcheck.",
      openLoops: ["Restart Vesper cloudflared unit"],
      topics: ["vesper", "cloudflared", "systemd"],
      state: "parked",
      now: isoOffset(-24 * HOUR_MS),
    });

    // 600 newer completed filler pointers.
    addFillers(store, 600);

    // 1. Old Faded pointer (#1 out of 604) recovered by searchPointers with zero 150/500 cliff.
    const fadedHits = searchFaded(store);
    expect(fadedHits[0]?.pointer.pointerId).toBe(oldestFaded.pointerId);
    expect(fadedHits[0]?.tier).toBe("faded");
    const stores = new Map(
      [150, 600].map((count) => {
        const filled = new ContextPointerStore(new Database(":memory:"));
        addFaded(filled);
        addFillers(filled, count);
        return [count, filled];
      }),
    );
    expect(await growth((count) => searchFaded(stores.get(count)!), 150)).toBeLessThan(8);

    // 2. Pinned waiting work survives 600+ newer completed pointers.
    const listed = store.listPointers("sess-600", { limit: 50 });
    expect(listed[0]?.pointerId).toBe(pinnedWaiting.pointerId);
    const waitingHits = store.searchPointers("sess-600", "notary apostille", {
      nowMs: BASE_NOW_MS,
    });
    expect(waitingHits[0]?.pointer.pointerId).toBe(pinnedWaiting.pointerId);

    // 3. Indirect query with recentTurns mentioning "Vesper cloudflared" + parentPointerId ranks related child first!
    const indirectHits = store.searchPointers("sess-600", "what about that thing from yesterday?", {
      nowMs: BASE_NOW_MS,
      recentTurns: ["Earlier we were checking Vesper cloudflared ingress."],
      activePointerIds: [vesperParent.pointerId],
    });
    expect(indirectHits.length).toBeGreaterThan(0);
    expect(indirectHits[0]?.pointer.pointerId).toBe(vesperChild.pointerId);
    expect(indirectHits[0]?.matchedFields).toContain("relationship");
    expect(indirectHits[0]?.matchedFields).toContain("recentTurns");

    // 4. Punctuation-heavy queries never throw FTS5 syntax errors.
    const hostileQueries = [
      'C++ (port:8443) "foo" OR NOT *',
      '"unclosed quote ((( ))) *** AND OR NOT NEAR',
      "--- ::: ^^^ +++",
    ];
    for (const q of hostileQueries) {
      expect(() => store.searchPointers("sess-600", q, { nowMs: BASE_NOW_MS })).not.toThrow();
    }
    const punctHits = store.searchPointers("sess-600", 'C++ (port:8443) "foo" OR NOT *', {
      nowMs: BASE_NOW_MS,
    });
    expect(punctHits.map((m) => m.pointer.pointerId)).toContain(vesperChild.pointerId);
    expect(buildFtsMatchQuery(['C++ (port:8443) "foo" OR NOT *'])).toBe(
      '"port"* OR "8443"* OR "foo"* OR "or" OR "not"*',
    );

    db.close();
  });

  test("degrades gracefully with full-session scan when context_pointers_fts is absent and ensureSchema is false", () => {
    const db = new Database(":memory:");
    const storeWithFts = new ContextPointerStore(db);
    const completed = storeWithFts.upsertPointer({
      parentSessionId: "sess-no-fts",
      kind: "episode",
      refId: "ep-deploy",
      title: "Staging deployment verification",
      summary: "Rolled out staging build and checked smoke endpoints.",
      topics: ["staging", "deployment"],
      state: "completed",
      now: isoOffset(-3 * DAY_MS),
    });

    // Drop FTS5 table + triggers to simulate a pre-FTS5 DB opened with ensureSchema: false.
    db.exec(`
      DROP TRIGGER IF EXISTS trg_context_pointers_fts_ai;
      DROP TRIGGER IF EXISTS trg_context_pointers_fts_au;
      DROP TRIGGER IF EXISTS trg_context_pointers_fts_ad;
      DROP TABLE IF EXISTS context_pointers_fts;
    `);

    const storeNoFts = new ContextPointerStore(db, { ensureSchema: false });
    const hits = storeNoFts.searchPointers("sess-no-fts", "staging deployment", {
      nowMs: BASE_NOW_MS,
    });
    expect(hits.map((h) => h.pointer.pointerId)).toEqual([completed.pointerId]);

    db.close();
  });
});
