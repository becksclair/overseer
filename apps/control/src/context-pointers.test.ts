import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  ContextPointerStore,
  PointerDeltaTracker,
  computePointerIndexDelta,
  computePointerSalience,
  migrateContextPointers,
  purgeContextPointers,
  renderBrainPointerTable,
  renderLivePointerIndex,
  renderPointerIndex,
  scrubPointerText,
} from "./context-pointers.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW_MS = Date.parse("2026-12-19T18:00:00.000Z");

function isoOffset(deltaMs: number): string {
  return new Date(BASE_NOW_MS + deltaMs).toISOString();
}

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
    expect(rendered.text).not.toContain("849201");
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
    db.close();
  });
});
