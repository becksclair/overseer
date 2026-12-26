import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchTriage } from "@overseer/provider-openai";
import { T3McpError, type T3MovedTo, type T3ReadOnlyInspector } from "@overseer/t3-operator";
import { Ledger } from "./ledger.ts";
import { T3ThreadWatcher, type T3WatchEvent } from "./t3-thread-watcher.ts";
import { createT3Watches, T3WatchStore } from "./t3-watch-store.ts";
import { migrateWatchRules, WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker } from "./watch-rules.ts";

function approvalInspector(): T3ReadOnlyInspector {
  return {
    listThreads: async () => ({ threads: [] }),
    readThreadActivity: async (threadId) => ({
      thread: {
        threadId,
        title: "Test",
        status: "running",
        latestRunId: "run",
        pendingRequestCount: 1,
      },
      items: [{ type: "approval_request", itemId: "approval", status: "in_progress" }],
    }),
    listPendingQuestions: async () => ({ requestIds: [] }),
    readPendingQuestion: async () => ({}),
  };
}

function watchLedger() {
  const dir = mkdtempSync(join(tmpdir(), "watch-poll-"));
  const path = join(dir, "ledger.sqlite");
  const ledger = new Ledger(path);
  const peer = new Database(path);
  ledger.database.exec("PRAGMA busy_timeout=0");
  return {
    ledger,
    peer,
    [Symbol.dispose]() {
      peer.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("T3 watch delivery under SQLite contention", () => {
  test("one-off completion and persistent approval survive a busy ledger without a second emission", async () => {
    using db = watchLedger();
    const { ledger, peer } = db;
    let requests = 0;
    const delivered: string[] = [];
    const errors: unknown[] = [];
    const broker = new WatchRulesBroker({
      store: new WatchRuleStore(ledger.database),
      triageAmbiguous: createWatchTriage({
        apiKey: "synthetic",
        fetch: Object.assign(
          async () => {
            requests++;
            return Response.error();
          },
          { preconnect() {} },
        ),
      }),
      deliverNudge: () => false,
      onDeliver: (event) => delivered.push(event.eventId),
    });
    broker.addRule({ name: "Updates", source: "t3", kinds: ["completed"], action: "badge" });
    let status = "running";
    const inspector = approvalInspector();
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...inspector,
        readThreadActivity: async (threadId, limit) =>
          threadId === "approval"
            ? inspector.readThreadActivity(threadId, limit)
            : { thread: { threadId, title: "Test", status, latestRunId: "run" }, items: [] },
      },
      onEvent: (event) => broker.ingest({ ...event, source: "t3" }),
      onError: (error) => errors.push(error),
    });
    watcher.watch("terminal");
    await watcher.pollOnce();
    watcher.watch("approval");
    status = "completed";
    peer.exec("BEGIN IMMEDIATE");
    const first = await watcher.pollOnce();
    expect(first.map((event) => event.kind)).toEqual(["completed", "waiting_approval"]);
    expect(errors).toMatchObject([{ code: "SQLITE_BUSY" }, { code: "SQLITE_BUSY" }]);
    expect(delivered).toEqual([]);
    expect(broker.unreadBadges()).toEqual([]);
    peer.exec("ROLLBACK");
    watcher.watch("approval", "Changed label");
    expect(await watcher.pollOnce()).toEqual([]);
    expect(await watcher.pollOnce()).toEqual([]);
    expect(watcher.recentEvents()).toEqual(first);
    expect(delivered).toEqual(first.map((event) => event.eventId));
    const unread = broker.unreadBadges();
    expect(unread.map((event) => event.delivery)).toEqual(["badge", "nudge"]);
    for (const [i, event] of first.entries()) {
      expect(unread[i]).toMatchObject({
        eventId: event.eventId,
        observedAt: event.observedAt,
        title: event.title,
        summary: event.summary,
      });
    }
    expect(requests).toBe(0);
    expect(ledger.database.query("SELECT COUNT(*) AS n FROM watch_events").get()).toEqual({ n: 2 });
  });

  test("two requests of one thread that meet a busy ledger are both delivered later", async () => {
    using db = watchLedger();
    const delivered: string[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...approvalInspector(),
        listPendingQuestions: async () => ({ requestIds: ["question"] }),
      },
      onEvent: ({ kind }) => {
        db.ledger.database.exec("BEGIN IMMEDIATE; ROLLBACK");
        delivered.push(kind);
      },
    });
    watcher.watch("thread");
    db.peer.exec("BEGIN IMMEDIATE");
    expect(await watcher.pollOnce()).toHaveLength(2);
    expect(delivered).toEqual([]);
    db.peer.exec("ROLLBACK");
    await watcher.pollOnce();
    expect(delivered).toEqual(["waiting_question", "waiting_approval"]);
  });

  test("a retry belongs only to the original subscription and stops after the next poll", async () => {
    using db = watchLedger();
    const { ledger, peer } = db;
    peer.exec("BEGIN IMMEDIATE");
    const attempts: string[] = [];
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: approvalInspector(),
      onEvent: async ({ threadId }) => {
        attempts.push(threadId);
        if (threadId === "other") throw new Error("unrelated");
        ledger.database.exec("BEGIN IMMEDIATE; ROLLBACK");
      },
      onError: (error) => errors.push(error),
    });
    for (const id of ["removed", "replaced", "exhausted", "other"]) watcher.watch(id);
    await watcher.pollOnce();
    watcher.unwatch("removed");
    watcher.unwatch("replaced");
    watcher.watch("replaced");
    await watcher.pollOnce();
    expect(errors).toHaveLength(5);
    expect(errors.at(-1)).toMatchObject({ message: "T3 watch event retry exhausted" });
    watcher.watch("stopped");
    await watcher.pollOnce();
    watcher.stop();
    peer.exec("ROLLBACK");
    await watcher.pollOnce();
    expect(attempts).toEqual(["removed", "replaced", "exhausted", "other", "exhausted", "stopped"]);
  });

  test("caps pending retries and ignores contention reported after replacement", async () => {
    using db = watchLedger();
    db.peer.exec("BEGIN IMMEDIATE");
    const errors: unknown[] = [];
    const attempts: string[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: approvalInspector(),
      maxEvents: 10,
      onEvent: async ({ threadId }) => {
        attempts.push(threadId);
        if (threadId === "late") {
          watcher.unwatch(threadId);
          watcher.watch(threadId);
        }
        db.ledger.database.exec("BEGIN IMMEDIATE; ROLLBACK");
      },
      onError: (error) => errors.push(error),
    });
    watcher.watch("late");
    for (let i = 0; i < 11; i++) watcher.watch(String(i));
    await watcher.pollOnce();
    expect(errors).toHaveLength(11);
    expect(errors.at(-1)).toMatchObject({ message: "T3 watch event retry queue full" });
    db.peer.exec("ROLLBACK");
    attempts.length = 0;
    await watcher.pollOnce();
    expect(attempts).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
  });
});

describe("T3ThreadWatcher (Phase 2)", () => {
  test("detects blocked approvals (via pendingRequestCount + approval_request), questions, and completion once without duplicates", async () => {
    let phase: "running" | "approval" | "question" | "completed" = "running";
    const inspector: T3ReadOnlyInspector = {
      listThreads: async () => ({
        threads: [
          {
            threadId: "t-brave",
            title: "brave-core fix",
            status: phase === "completed" ? "completed" : "running",
            latestRunId: "run-1",
            pendingRequestCount: phase === "approval" || phase === "question" ? 1 : 0,
          },
          {
            threadId: "t-old",
            title: "archived work",
            status: "completed",
            archived: true,
          },
          {
            threadId: "t-moved",
            title: "moved work",
            status: "running",
            movedTo: { environmentId: "asgard", label: "Asgard", threadId: "t-continued" },
          },
        ],
      }),
      readThreadActivity: async (threadId) => ({
        thread: {
          threadId,
          title: "brave-core fix",
          status: phase === "completed" ? "completed" : "running",
          latestRunId: "run-1",
          pendingRequestCount: phase === "approval" || phase === "question" ? 1 : 0,
        },
        items:
          phase === "approval"
            ? [
                {
                  itemId: "a1",
                  type: "approval_request",
                  status: "in_progress",
                  title: "Run git push",
                },
              ]
            : [],
      }),
      listPendingQuestions: async () => ({
        requestIds: phase === "question" ? ["q-1"] : [],
      }),
      readPendingQuestion: async () => ({ prompt: "Should we keep the legacy fallback?" }),
    };

    const emitted: T3WatchEvent[] = [];
    const watcher = new T3ThreadWatcher({
      inspector,
      onEvent: (ev) => emitted.push(ev),
    });

    const { threads: available } = await watcher.listAvailableThreads();
    expect(available.map((t) => t.threadId)).toEqual(["t-brave"]);

    watcher.watch("t-brave", "brave-core PR");
    expect(await watcher.pollOnce()).toEqual([]);

    // Blocked on permission approval (t3_pending_request returns empty, approval_request present).
    phase = "approval";
    const approvalEvents = await watcher.pollOnce();
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.kind).toBe("waiting_approval");
    expect(approvalEvents[0]?.summary).toContain("permission approval in T3 Code");
    // Second poll deduplicates.
    expect(await watcher.pollOnce()).toEqual([]);

    // Blocked on structured question.
    phase = "question";
    const questionEvents = await watcher.pollOnce();
    expect(questionEvents).toHaveLength(1);
    expect(questionEvents[0]?.kind).toBe("waiting_question");
    expect(questionEvents[0]?.summary).toContain("legacy fallback");

    // Transitions to completed.
    phase = "completed";
    const doneEvents = await watcher.pollOnce();
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.kind).toBe("completed");
    expect(emitted.map((e) => e.kind)).toEqual([
      "waiting_approval",
      "waiting_question",
      "completed",
    ]);
  });

  test("a move right after a finished run still alerts, since nothing else will", async () => {
    let status = "running";
    let movedTo: T3MovedTo | undefined;
    const nudged: string[] = [];
    const broker = new WatchRulesBroker({
      triageAmbiguous: async () => "nudge",
      deliverNudge: (event) => nudged.push(event.kind) > 0,
      now: () => 0,
    });
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...approvalInspector(),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "Test",
            status,
            latestRunId: "run",
            ...(movedTo && { movedTo }),
          },
          items: [],
        }),
      },
      onEvent: (event) => broker.ingest({ ...event, source: "t3" }),
    });
    // Delegated threads have long ids, and the broker shortens a subject to 200 characters.
    watcher.watch(`thread:delegated-task:${"x".repeat(200)}`);
    await watcher.pollOnce();
    // T3 moves a thread only once its run has ended.
    status = "completed";
    await watcher.pollOnce();
    movedTo = { environmentId: "asgard", label: "Asgard", threadId: "t-continued" };
    await watcher.pollOnce();
    expect(nudged).toEqual(["completed", "moved"]);
  });

  test("reports a move once and nothing from the copy it leaves behind", async () => {
    let moved = false;
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "moving thread",
            status: moved ? "completed" : "running",
            latestRunId: "run-1",
            pendingRequestCount: moved ? 1 : 0,
            ...(moved && {
              movedTo: { environmentId: "asgard", label: "Asgard", threadId: "t-continued" },
            }),
          },
          items: [],
        }),
        listPendingQuestions: async () => ({ requestIds: ["q-1"] }),
        readPendingQuestion: async () => ({ prompt: "Already answered elsewhere?" }),
      },
    });
    watcher.watch("t-moving");
    expect(await watcher.pollOnce()).toEqual([]);
    moved = true;
    expect(await watcher.pollOnce()).toMatchObject([
      { threadId: "t-moving", kind: "moved", summary: expect.stringContaining("Asgard") },
    ]);
    expect(await watcher.pollOnce()).toEqual([]);
  });

  test("waits for all live work to clear even when status and run ID stay idle", async () => {
    let state = {
      status: "running",
      activeRunId: "run-1" as string | null,
      pendingBackgroundTasks: [] as unknown[],
      blockedOnThreadWait: false,
    };
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: { threadId, title: "busy thread", latestRunId: "run-1", ...state },
          items: [],
        }),
        listPendingQuestions: async () => ({ requestIds: [] }),
        readPendingQuestion: async () => ({}),
      },
    });
    watcher.watch("t-busy");
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, status: "idle", pendingBackgroundTasks: [{}], blockedOnThreadWait: true };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, activeRunId: null };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, pendingBackgroundTasks: [] };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, blockedOnThreadWait: false };
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["completed"]);
    expect(await watcher.pollOnce()).toEqual([]);
  });

  test("uses the newest matching error in T3 activity", async () => {
    let status = "running";
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: { threadId, title: "failed thread", status, latestRunId: "run-2" },
          items: [
            { itemId: "old", type: "error", runId: "run-2", text: "Earlier retry" },
            { itemId: "new", type: "error", runId: "run-2", text: "Terminal failure" },
          ],
        }),
        listPendingQuestions: async () => ({ requestIds: [] }),
        readPendingQuestion: async () => ({}),
      },
    });
    watcher.watch("t-errors");
    expect(await watcher.pollOnce()).toEqual([]);
    status = "failed";
    expect((await watcher.pollOnce())[0]?.summary).toContain("Terminal failure");
  });

  test("reports each approval in a run and never mistakes a failed question lookup for one", async () => {
    let pendingRequestCount = 1;
    let items: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>>["items"] = [];
    let questionsFail = false;
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "t",
            status: "running",
            latestRunId: "run-1",
            pendingRequestCount,
          },
          items,
        }),
        listPendingQuestions: async () => {
          if (questionsFail) throw new Error("T3 unavailable");
          return { requestIds: [] };
        },
        readPendingQuestion: async () => ({}),
      },
      onError: (error) => errors.push(error),
    });
    watcher.watch("t-approvals");

    items = [{ itemId: "a1", type: "approval_request", status: "in_progress" }];
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["waiting_approval"]);
    items = [{ itemId: "a2", type: "approval_request", status: "in_progress" }];
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["waiting_approval"]);

    watcher.unwatch("t-approvals");
    watcher.watch("t-question");
    items = [];
    questionsFail = true;
    expect(await watcher.pollOnce()).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("detects runs finishing between idle polls and retries transient question detail failures without burning dedupe", async () => {
    let runId = "run-1";
    let pendingRequestCount = 0;
    let detailFails = true;
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "fast thread",
            status: "idle",
            latestRunId: runId,
            pendingRequestCount,
          },
          items: [],
        }),
        listPendingQuestions: async () => ({
          requestIds: pendingRequestCount > 0 ? ["q-retry"] : [],
        }),
        readPendingQuestion: async () => {
          if (detailFails) throw new Error("transient T3 timeout");
          return { prompt: "Deploy to staging?" };
        },
      },
      onError: (err) => errors.push(err),
    });

    watcher.watch("t-fast");
    // Baseline idle poll on run-1 emits nothing.
    expect(await watcher.pollOnce()).toEqual([]);

    // Run-2 starts and completes between two polls -> idle -> idle with new runId emits completed.
    runId = "run-2";
    const done = await watcher.pollOnce();
    expect(done.map((e) => e.kind)).toEqual(["completed"]);

    // Pending question whose detail lookup fails once must NOT burn dedupe; next poll emits prompt.
    pendingRequestCount = 1;
    expect(await watcher.pollOnce()).toEqual([]);
    expect(errors).toHaveLength(1);
    detailFails = false;
    const retried = await watcher.pollOnce();
    expect(retried).toHaveLength(1);
    expect(retried[0]?.kind).toBe("waiting_question");
    expect(retried[0]?.summary).toContain("Deploy to staging?");
  });

  test("cancels in-flight poll results after unwatch/stop, ignores terminal prior approvals, handles waiting->idle and rolled_back, and scopes error items to current run", async () => {
    let releaseRead!: () => void;
    let status = "waiting";
    let runId = "run-2";
    let pendingRequestCount = 1;
    let items: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>>["items"] = [
      { itemId: "old-failed", type: "approval_request", status: "failed", runId: "run-1" },
      { itemId: "cur-cancelled", type: "approval_request", status: "cancelled", runId: "run-2" },
    ];
    let holdFirst = true;
    const emitted: T3WatchEvent[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => {
          if (holdFirst) {
            holdFirst = false;
            await new Promise<void>((resolve) => {
              releaseRead = resolve;
            });
          }
          return {
            thread: {
              threadId,
              title: "careful thread",
              status,
              latestRunId: runId,
              pendingRequestCount,
            },
            items,
          };
        },
        listPendingQuestions: async () => ({
          requestIds: pendingRequestCount > 0 ? ["q-live"] : [],
        }),
        readPendingQuestion: async () => ({ prompt: "Pick a target branch?" }),
      },
      onEvent: (ev) => emitted.push(ev),
    });

    // 1. unwatch() while readThreadActivity is in flight suppresses any emission.
    watcher.watch("t-drop");
    const inflight = watcher.pollOnce();
    watcher.unwatch("t-drop");
    releaseRead();
    expect(await inflight).toEqual([]);
    expect(emitted).toHaveLength(0);

    // 2. Prior failed/cancelled approvals do NOT mask a live structured question.
    watcher.watch("t-live");
    const qEvents = await watcher.pollOnce();
    expect(qEvents.map((e) => e.kind)).toEqual(["waiting_question"]);

    // 3. Transition from waiting -> idle emits completed.
    pendingRequestCount = 0;
    status = "idle";
    const doneEvents = await watcher.pollOnce();
    expect(doneEvents.map((e) => e.kind)).toEqual(["completed"]);

    // 4. Transition to rolled_back emits failed and ignores stale run-1 error text.
    runId = "run-3";
    status = "rolled_back";
    items = [
      { itemId: "err-old", type: "error", text: "Stale run-1 error", runId: "run-1" },
      { itemId: "err-cur", type: "error", text: "Patch conflict on main", runId: "run-3" },
    ];
    const failEvents = await watcher.pollOnce();
    expect(failEvents).toHaveLength(1);
    expect(failEvents[0]?.kind).toBe("failed");
    expect(failEvents[0]?.summary).toContain("Patch conflict on main");
    expect(failEvents[0]?.summary).not.toContain("Stale run-1 error");
  });
});

/** What T3 Code shows at one look: how many requests it counts, and which of them it names. */
type Look = {
  counted?: number;
  questions?: string[];
  approvals?: string[];
  /** Approvals of background helpers, which T3 gives no run. */
  helperApprovals?: string[];
  lastItem?: string;
  status?: string;
  /** The run that works or waits. */
  run?: string;
  /** A message that is queued behind it, and so is the latest run. */
  queued?: string;
  /** A question whose text cannot be read. */
  unreadable?: string;
  /** When the thread last changed, and since when its approvals wait. */
  changed?: string;
  asked?: string;
  /** The questions cannot be listed. */
  unlistable?: boolean;
  movedTo?: T3MovedTo;
  archived?: boolean;
  /** T3 has no such thread, or cannot say, as while its machine sleeps. */
  missing?: "deleted" | "asleep";
  /** The ledger cannot be written. */
  busy?: boolean;
};

const threadActivity = (threadId: string, look: Look) => ({
  thread: {
    threadId,
    title: "Test",
    status: look.status ?? "running",
    latestRunId: look.queued ?? look.run ?? "run",
    activeRunId: look.status ? null : (look.run ?? "run"),
    pendingRequestCount: look.counted ?? 0,
    ...(look.movedTo && { movedTo: look.movedTo }),
    archived: look.archived ?? false,
    updatedAt: look.changed,
  },
  items: [
    ...(look.approvals ?? []).map((itemId) => ({
      itemId,
      type: "approval_request",
      status: "in_progress",
      updatedAt: look.asked,
      runId: look.run ?? "run",
    })),
    ...(look.helperApprovals ?? []).map((itemId) => ({
      itemId,
      type: "approval_request",
      status: "in_progress",
      updatedAt: look.asked,
      runId: null,
    })),
    ...(look.lastItem ? [{ itemId: look.lastItem, type: "command_execution" }] : []),
  ],
});

/** Watches one thread as the daemon does, looking every five seconds, and returns what is told. */
function watchThread(
  database: Database,
  { once, now = 0, isWatched = true }: { once?: boolean; now?: number; isWatched?: boolean } = {},
) {
  let look: Look = {};
  const told: string[] = [];
  const errors: unknown[] = [];
  const broker = new WatchRulesBroker({
    store: new WatchRuleStore(database),
    now: () => now,
    triageAmbiguous: createWatchTriage({ apiKey: "synthetic" }),
    // No call is running.
    deliverNudge: () => false,
    onDeliver: (event) => told.push(event.kind),
  });
  const subjects = new Set<string>();
  const watcher = new T3ThreadWatcher({
    now: () => now,
    onError: (error) => errors.push(error),
    onEvent: (event) => {
      if (look.busy)
        throw Object.assign(new Error("Locked"), { name: "SQLiteError", code: "SQLITE_BUSY" });
      subjects.add(event.subjectId);
      return broker.ingest({ ...event, source: "t3" });
    },
    store: new T3WatchStore(database),
    inspector: {
      listThreads: async () => ({ threads: [] }),
      readThreadActivity: async (threadId) => {
        if (look.missing === "deleted")
          throw new T3McpError("Thread not found", "definite", "thread_not_found");
        if (look.missing) throw new T3McpError("Asleep", "definite", "unreachable");
        return threadActivity(threadId, look);
      },
      listPendingQuestions: async () => {
        if (look.unlistable) throw new Error("T3 unavailable");
        return { requestIds: look.questions ?? [] };
      },
      readPendingQuestion: async (_, requestId) => {
        if (requestId === look.unreadable) throw new Error("T3 unavailable");
        return { prompt: "Which branch?" };
      },
    },
  });
  if (isWatched && !watcher.listWatches().length) watcher.watch("thread", undefined, { once });
  return {
    broker,
    watcher,
    errors,
    subjects,
    /** The owner asks for a watch while T3 Code shows this. */
    async ask(shown: Look, options?: Parameters<T3ThreadWatcher["begin"]>[1]) {
      look = shown;
      const { watch, seen, end, requests } = await watcher.begin("thread", options);
      expect(told).toEqual([]);
      return {
        isWatched: !!watch,
        once: watch?.once,
        status: seen?.lastStatus,
        end: end?.kind,
        requests: requests.map(({ kind }) => kind),
      };
    },
    /** The kinds told at each of these looks. */
    async see(...looks: Look[]) {
      const kinds: string[][] = [];
      for (look of looks) {
        now += 5_000;
        await watcher.pollOnce();
        kinds.push(told.splice(0));
      }
      return kinds;
    },
  };
}

function watchDatabase() {
  const database = new Database(":memory:", { strict: true });
  migrateWatchRules(database);
  createT3Watches(database);
  return database;
}

describe("what a watched thread needs always reaches the owner", () => {
  test("requests and an end within a minute are each told, about one subject", async () => {
    using database = watchDatabase();
    const thread = watchThread(database);
    expect(
      await thread.see(
        {},
        { counted: 1, approvals: ["first"] },
        { counted: 1, approvals: ["second"] },
        { counted: 1, questions: ["question"] },
        {},
        { status: "completed" },
      ),
    ).toEqual([
      [],
      ["waiting_approval"],
      ["waiting_approval"],
      ["waiting_question"],
      [],
      ["completed"],
    ]);
    expect(thread.broker.unreadBadges().map((event) => event.kind)).toEqual([
      "waiting_approval",
      "waiting_approval",
      "waiting_question",
      "completed",
    ]);
    // On a call, the end takes the place of an earlier end.
    expect([...thread.subjects]).toEqual(["thread"]);
  });

  test("requests that are open together are each told once", async () => {
    using database = watchDatabase();
    const open = { counted: 4, approvals: ["a", "b"], questions: ["c", "d"] };
    expect(await watchThread(database).see({}, open, open)).toEqual([
      [],
      ["waiting_question", "waiting_question", "waiting_approval", "waiting_approval"],
      [],
    ]);
  });

  test("an approval is told once, also when a question comes and its item is no longer among the latest", async () => {
    using database = watchDatabase();
    expect(
      await watchThread(database).see(
        { counted: 1, approvals: ["approval"] },
        { counted: 2, questions: ["question"] },
        { counted: 1 },
        { counted: 1 },
      ),
    ).toEqual([["waiting_approval"], ["waiting_question"], [], []]);
  });

  test("each approval without an item is told at the second look, and not again after a restart", async () => {
    using database = watchDatabase();
    const first = { counted: 1, lastItem: "command 1" };
    const second = { counted: 1, lastItem: "command 2" };
    expect(await watchThread(database).see(first, first, first, {}, second, second)).toEqual([
      [],
      ["waiting_approval"],
      [],
      [],
      [],
      ["waiting_approval"],
    ]);
    expect(await watchThread(database).see(second, second, second)).toEqual([[], [], []]);
  });

  describe("an approval that is counted before its item is there", () => {
    const [counted, listed] = [
      { counted: 1, lastItem: "command", changed: "12:01" },
      { counted: 1, approvals: ["push"], asked: "12:01", changed: "12:02" },
    ];

    test("is told once, and stays open until it is answered", async () => {
      using database = watchDatabase();
      const { see, watcher } = watchThread(database);
      expect(await see(counted, counted)).toEqual([[], ["waiting_approval"]]);
      const open = watcher.openRequests();
      expect(await see(listed)).toEqual([[]]);
      expect(watcher.openRequests()).toEqual(open);
      // The same after a restart.
      const later = watchThread(database);
      expect(await later.see(listed, { ...listed, approvals: [] })).toEqual([[], []]);
      expect(later.watcher.openRequests()).toEqual(open);
      expect(await later.see({})).toEqual([[]]);
      expect(later.watcher.openRequests()).toEqual([]);
    });

    test("is not told again if its item comes after a restart", async () => {
      using database = watchDatabase();
      await watchThread(database).see(counted, counted);
      expect(await watchThread(database).see(listed)).toEqual([[]]);
    });

    test("stays the same one when they ask for the watch again", async () => {
      using database = watchDatabase();
      const { ask, see, watcher } = watchThread(database, { once: false });
      await see(counted, counted);
      const open = watcher.openRequests();
      const { requests } = await ask({ ...counted, lastItem: "output of a helper" });
      expect(requests).toEqual(["waiting_approval"]);
      expect(watcher.openRequests()).toEqual(open);
      expect(await see(listed)).toEqual([[]]);
    });

    test("does not hide one that was asked for since", async () => {
      using database = watchDatabase();
      const next = { ...listed, asked: "12:02" };
      expect(await watchThread(database).see(counted, counted, next, next)).toEqual([
        [],
        ["waiting_approval"],
        ["waiting_approval"],
        [],
      ]);
    });

    test.each([false, true])("is told once to whoever asks for a watch (%s)", async (isWatched) => {
      using database = watchDatabase();
      const { ask, see } = watchThread(database, { isWatched });
      if (isWatched) await see({});
      expect((await ask(counted)).requests).toEqual(["waiting_approval"]);
      expect(await see(listed, listed)).toEqual([[], []]);
    });
  });

  test("an approval without an item belongs to its run", async () => {
    using database = watchDatabase();
    const look = { counted: 1 };
    const next = { counted: 1, run: "next" };
    expect(await watchThread(database).see(look, look, next, next, next)).toEqual([
      [],
      ["waiting_approval"],
      [],
      ["waiting_approval"],
      [],
    ]);
  });

  test("a question that is counted before it is listed is not told as an approval", async () => {
    using database = watchDatabase();
    const listed = { counted: 1, questions: ["question"] };
    expect(await watchThread(database).see({}, { counted: 1 }, listed, listed)).toEqual([
      [],
      [],
      ["waiting_question"],
      [],
    ]);
  });

  test.each(["interrupted", "cancelled"])("a run that was %s is told once", async (status) => {
    using database = watchDatabase();
    const thread = watchThread(database);
    expect(await thread.see({}, { status }, { status })).toEqual([[], ["stopped"], []]);
    expect(thread.broker.unreadBadges()[0]?.summary).toContain(status);
  });

  test("a request is not told again when a message queues up behind it", async () => {
    using database = watchDatabase();
    const open = { counted: 2, approvals: ["approval"], questions: ["question"] };
    expect(
      await watchThread(database).see(
        open,
        { ...open, queued: "message" },
        { ...open, queued: "message", approvals: [] },
        { ...open, queued: "another", approvals: [] },
        { ...open, queued: "another", approvals: [] },
      ),
    ).toEqual([["waiting_question", "waiting_approval"], [], [], [], []]);
    // The same for one that is only counted.
    const counted = { counted: 1, run: "next", lastItem: "command" };
    expect(
      await watchThread(database).see(
        counted,
        counted,
        { ...counted, queued: "message" },
        { ...counted, queued: "message" },
        { ...counted, queued: "message" },
      ),
    ).toEqual([[], ["waiting_approval"], [], [], []]);
  });

  test("a question that cannot be read does not hold back the other requests", async () => {
    using database = watchDatabase();
    const open = { counted: 3, approvals: ["approval"], questions: ["a", "b"] };
    const unreadable = { ...open, unreadable: "a" };
    expect(await watchThread(database).see({}, unreadable, unreadable, open)).toEqual([
      [],
      ["waiting_question", "waiting_approval"],
      [],
      ["waiting_question"],
    ]);
  });

  test("approvals without an item that open together are each told", async () => {
    using database = watchDatabase();
    const look = { counted: 2, lastItem: "command" };
    expect(await watchThread(database).see(look, look, look)).toEqual([
      [],
      ["waiting_approval", "waiting_approval"],
      [],
    ]);
  });

  test("a stop while a question is read does not lose the approvals of that look", async () => {
    const reading = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<object>();
    const told: string[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...approvalInspector(),
        listPendingQuestions: async () => ({ requestIds: ["question"] }),
        readPendingQuestion: () => {
          reading.resolve();
          return answer.promise;
        },
      },
      onEvent: ({ kind }) => told.push(kind),
    });
    watcher.watch("thread");
    const look = watcher.pollOnce();
    await reading.promise;
    watcher.stop();
    answer.resolve({});
    await look;
    expect(told).toEqual([]);
    await watcher.pollOnce();
    expect(told).toEqual(["waiting_question", "waiting_approval"]);
  });

  test("a question that can never be read is reported once and told without its text", async () => {
    using database = watchDatabase();
    const { broker, errors, see } = watchThread(database);
    const look = { counted: 1, questions: ["question"], unreadable: "question" };
    expect(await see(look, look, look, look, look)).toEqual([[], [], ["waiting_question"], [], []]);
    expect(errors).toHaveLength(1);
    expect(broker.unreadBadges()[0]?.summary).toContain("is waiting on your answer");
  });

  test("a run is told as over when its questions cannot be listed", async () => {
    using database = watchDatabase();
    const { errors, see } = watchThread(database);
    const open = { counted: 1, questions: ["question"] };
    const over = { ...open, status: "interrupted" };
    expect(await see(open, { ...over, unlistable: true }, over)).toEqual([
      ["waiting_question"],
      ["stopped"],
      [],
    ]);
    expect(errors).toHaveLength(1);
  });

  test("an approval that a run left behind does not hide one of the next run", async () => {
    using database = watchDatabase();
    const next = { counted: 1, run: "next" };
    expect(
      await watchThread(database).see(
        { counted: 1, approvals: ["approval"] },
        { counted: 1, approvals: ["approval"], status: "interrupted" },
        next,
        next,
        next,
      ),
    ).toEqual([["waiting_approval"], ["stopped"], [], ["waiting_approval"], []]);
  });

  test("an approval of a helper outlives the run, and is told once", async () => {
    using database = watchDatabase();
    const { broker, watcher, see } = watchThread(database);
    const open = { counted: 1, lastItem: "command" };
    expect(
      await see(
        { ...open, helperApprovals: ["approval"] },
        open,
        ...["second", "third"].flatMap((run) => {
          const later = { ...open, run, lastItem: `command of ${run}` };
          return [later, later, later];
        }),
      ),
    ).toEqual([["waiting_approval"], [], [], [], [], [], [], []]);
    const { eventId } = broker.unreadBadges()[0]!;
    expect(watcher.isOpen(eventId)).toBe(true);
    // Answered out of sight, while a question waits.
    const question = { ...open, run: "third", questions: ["question"] };
    await see({ ...question, counted: 2 }, question);
    expect(watcher.isOpen(eventId)).toBe(false);
  });

  test.each([
    ["whose item is no longer among the latest", { approvals: ["approval"] }],
    ["without an item", {}],
  ])("an approval %s is not told again when a question opens during a look", async (_, first) => {
    using database = watchDatabase();
    const { broker, watcher, see } = watchThread(database);
    const open = { counted: 1, lastItem: "command" };
    await see({ ...open, ...first }, open, open);
    const { eventId } = broker.unreadBadges()[0]!;
    // It is listed already, but was not there yet when T3 counted.
    const opened = { counted: 1, lastItem: "command", questions: ["question"] };
    const both = { ...opened, counted: 2, lastItem: "question" };
    expect(await see(opened, both, both, both)).toEqual([["waiting_question"], [], [], []]);
    expect(watcher.isOpen(eventId)).toBe(true);
  });

  test("an approval that was answered out of sight is no longer open", async () => {
    using database = watchDatabase();
    const { broker, watcher, see } = watchThread(database);
    const question = { counted: 1, questions: ["question"] };
    await see({ ...question, counted: 2, approvals: ["approval"] });
    const approval = broker.unreadBadges().find(({ kind }) => kind === "waiting_approval")!;
    await see({ ...question, counted: 2 });
    expect(watcher.isOpen(approval.eventId)).toBe(true);
    await see(question);
    expect(watcher.isOpen(approval.eventId)).toBe(false);
    // The next one is not taken for it.
    const another = { ...question, counted: 2 };
    expect(await see(another, another)).toEqual([[], ["waiting_approval"]]);
  });

  test.each([
    ["interrupted", "stopped"],
    ["failed", "failed"],
  ])("a run that was %s with its question open is told as over", async (status, kind) => {
    using database = watchDatabase();
    const open = { counted: 1, questions: ["question"] };
    const over = { ...open, status };
    expect(await watchThread(database).see(open, over, over, { status })).toEqual([
      ["waiting_question"],
      [kind],
      [],
      [],
    ]);
  });

  test("a request counts as open until it is answered, or its thread is left or moves", async () => {
    using database = watchDatabase();
    const { broker, watcher, see } = watchThread(database);
    const openOnes = () =>
      broker.unreadBadges().flatMap(({ eventId, kind }) => (watcher.isOpen(eventId) ? kind : []));
    const both = { counted: 2, approvals: ["approval"], questions: ["question"] };
    await see(both);
    expect(openOnes()).toEqual(["waiting_question", "waiting_approval"]);
    await see({ counted: 1, approvals: ["approval"] });
    expect(openOnes()).toEqual(["waiting_approval"]);
    watcher.unwatch("thread");
    expect(openOnes()).toEqual([]);

    // Watched again, it is not told again, and the last look says what is open.
    watcher.watch("thread");
    expect(openOnes()).toEqual([]);
    expect(await see(both)).toEqual([[]]);
    expect(openOnes()).toEqual(["waiting_question", "waiting_approval"]);
    const movedTo = { environmentId: "asgard", label: "Asgard", threadId: "t-continued" };
    expect(await see({ ...both, movedTo })).toEqual([["moved"]]);
    expect(openOnes()).toEqual([]);
  });

  test("an approval without an item stays open while it is counted", async () => {
    using database = watchDatabase();
    const { broker, watcher, see } = watchThread(database);
    const look = { counted: 1, lastItem: "command" };
    await see(look, look, look);
    const { eventId } = broker.unreadBadges()[0]!;
    expect(watcher.isOpen(eventId)).toBe(true);
    await see({ lastItem: "command" });
    expect(watcher.isOpen(eventId)).toBe(false);
  });
});

describe("a watch goes on after a restart of the daemon", () => {
  test("an end meanwhile is told once, and nothing twice", async () => {
    using database = watchDatabase();
    const waits = { counted: 2, questions: ["branch"], approvals: ["push"] };
    expect(await watchThread(database).see({}, waits)).toEqual([
      [],
      ["waiting_question", "waiting_approval"],
    ]);
    const second = watchThread(database);
    // They are open from the start, before T3 is looked at.
    expect(second.watcher.openRequests()).toHaveLength(2);
    expect(await second.see(waits, {})).toEqual([[], []]);
    expect(await watchThread(database).see({ status: "completed" })).toEqual([["completed"]]);
    expect(await watchThread(database).see({ status: "completed" })).toEqual([[]]);
  });

  test("a question whose text could not be read yet is still told", async () => {
    using database = watchDatabase();
    const waits = { counted: 1, questions: ["branch"] };
    expect(await watchThread(database).see({}, { ...waits, unreadable: "branch" })).toEqual([
      [],
      [],
    ]);
    expect(await watchThread(database).see(waits)).toEqual([["waiting_question"]]);
  });

  test("an end that could not be recorded is told afterwards", async () => {
    using database = watchDatabase();
    const over = { status: "failed", busy: true };
    // One try for each look, and then it is given up here.
    expect(await watchThread(database).see({}, over, over, over)).toEqual([[], [], [], []]);
    expect(await watchThread(database).see({ status: "failed" })).toEqual([["failed"]]);
  });

  test("a thread that the owner no longer watches stays that way", async () => {
    using database = watchDatabase();
    const { watcher, see } = watchThread(database);
    await see({});
    watcher.unwatch("thread");
    expect(new T3WatchStore(database).list()).toEqual([]);
  });

  test("a state that cannot be read starts the watch anew", async () => {
    using database = watchDatabase();
    await watchThread(database).see({});
    database.run("UPDATE t3_watches SET state_json = '{}'");
    const { see, errors } = watchThread(database);
    expect(await see({}, { status: "completed" })).toEqual([[], ["completed"]]);
    expect(errors).toHaveLength(1);
  });
});

describe("a watch ends when there is nothing left to watch", () => {
  const movedTo = { environmentId: "asgard", label: "Asgard", threadId: "continued" };
  test.each<[string, Look]>([
    ["moved", { movedTo }],
    ["archived", { archived: true }],
    ["deleted", { missing: "deleted" }],
  ])("once its thread was %s, and the owner is told", async (kind, look) => {
    using database = watchDatabase();
    const { watcher, see } = watchThread(database);
    // Until it is recorded, the watch goes on.
    expect(await see({}, { ...look, busy: true })).toEqual([[], []]);
    expect(watcher.listWatches()).toHaveLength(1);
    expect(await see(look)).toEqual([[kind]]);
    expect(watcher.listWatches()).toEqual([]);
    expect(new T3WatchStore(database).list()).toEqual([]);
    expect(watcher.recentEvents().at(-1)?.summary).toStartWith("Test ");

    // The thread came back, and the owner watches it again.
    expect(await watchThread(database, { now: 60_000 }).see({}, look)).toEqual([[], [kind]]);
  });

  test("not while T3 or the machine of the thread is asleep", async () => {
    using database = watchDatabase();
    const asleep = { missing: "asleep" } as const;
    const { watcher, see, errors } = watchThread(database);
    expect(await see({}, asleep, asleep, asleep)).toEqual([[], [], [], []]);
    expect(errors).toHaveLength(1);
    expect(watcher.listWatches()).toMatchObject([{ unreachableSince: expect.any(String) }]);
    const later = watchThread(database);
    expect(await later.see(asleep, { status: "completed" })).toEqual([[], ["completed"]]);
    expect(later.watcher.listWatches()[0]).not.toHaveProperty("unreachableSince");
  });

  test.each<[string, Look]>([
    ["completed", { status: "completed", archived: true }],
    ["failed", { status: "failed" }],
    ["stopped", { status: "interrupted" }],
  ])("with the next run, if the owner asked for that and it %s", async (kind, look) => {
    using database = watchDatabase();
    const waits = { counted: 1, questions: ["branch"] };
    await watchThread(database, { once: true }).see({}, waits, {});
    const { watcher, see } = watchThread(database);
    expect(await see(waits)).toEqual([[]]);
    expect(watcher.listWatches()).toHaveLength(1);
    expect(await see(look)).toEqual([[kind]]);
    expect(watcher.listWatches()).toEqual([]);
  });
});

describe("a watch that the owner asks for", () => {
  const waits = { counted: 3, questions: ["branch"], approvals: ["push"], lastItem: "command" };

  test("says what the thread waits for now, and tells only what comes later", async () => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { isWatched: false });
    // The third is only counted.
    expect(await ask(waits)).toEqual({
      isWatched: true,
      once: true,
      status: "running",
      end: undefined,
      requests: ["waiting_question", "waiting_approval", "waiting_approval"],
    });
    expect(watcher.openRequests()).toHaveLength(3);

    // The daemon can stop before it has looked again.
    const later = watchThread(database, { isWatched: false });
    expect(later.watcher.listWatches()).toHaveLength(1);
    expect(await later.see(waits, waits)).toEqual([[], []]);
    expect(await see(waits, { ...waits, counted: 4, questions: ["branch", "colour"] })).toEqual([
      [],
      ["waiting_question"],
    ]);
    expect(await see({ status: "completed" })).toEqual([["completed"]]);
    expect(watcher.listWatches()).toEqual([]);
  });

  test("tells an end that comes while the daemon is down", async () => {
    using database = watchDatabase();
    await watchThread(database, { isWatched: false }).ask({});
    const { see } = watchThread(database, { isWatched: false });
    expect(await see({ status: "completed" })).toEqual([["completed"]]);
  });

  test.each<[string, Look, object]>([
    ["has finished", { status: "completed" }, { status: "completed" }],
    ["was interrupted", { status: "interrupted" }, { status: "interrupted" }],
    ["does nothing", { status: "idle" }, { status: "idle" }],
    ["is archived", { archived: true }, { status: "running", end: "archived" }],
    ["is gone", { missing: "deleted" }, { end: "deleted" }],
    ["cannot be seen", { missing: "asleep" }, {}],
    [
      "has moved",
      { movedTo: { environmentId: "asgard", label: "Asgard", threadId: "continued" } },
      { status: "running", end: "moved" },
    ],
  ])("does not start for a thread that %s", async (_, look, expected) => {
    using database = watchDatabase();
    const { ask, watcher, see } = watchThread(database, { isWatched: false });
    expect(await ask(look)).toEqual({ isWatched: false, requests: [], ...expected } as never);
    expect(watcher.listWatches()).toEqual([]);
    expect(new T3WatchStore(database).list()).toEqual([]);
    expect(await see(look)).toEqual([[]]);
  });

  test("goes on after each run if they want that, also when nothing runs yet", async () => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { isWatched: false });
    expect(await ask({ status: "completed" }, { once: false })).toMatchObject({ once: false });
    expect(
      await see(
        { status: "completed" },
        { run: "second" },
        { run: "second", status: "completed" },
        { run: "third" },
        { run: "third", status: "failed" },
      ),
    ).toEqual([[], [], ["completed"], [], ["failed"]]);
    expect(watcher.listWatches()).toHaveLength(1);
  });

  test("changes one that is there only as they say", async () => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { once: false });
    await see({});
    expect(await ask({ counted: 1, approvals: ["push"] })).toMatchObject({
      isWatched: true,
      once: false,
      requests: ["waiting_approval"],
    });
    expect(await see({ counted: 1, approvals: ["push"] })).toEqual([[]]);
    // One that T3 cannot show stays as it is.
    expect(await ask({ missing: "asleep" }, { once: true })).toMatchObject({
      isWatched: true,
      once: false,
    });
    expect(await ask({}, { once: true })).toMatchObject({ once: true });
    expect(new T3WatchStore(database).list()).toMatchObject([{ once: true }]);
    expect(await see({ status: "completed" })).toEqual([["completed"]]);
    expect(watcher.listWatches()).toEqual([]);
  });

  test.each<[string, Look, boolean]>([
    ["completed", { status: "completed" }, true],
    ["failed", { status: "failed" }, false],
    ["archived", { archived: true }, true],
    ["moved", { movedTo: { environmentId: "a", label: "Asgard", threadId: "t" } }, true],
  ])("tells an end once if they ask right after the thread %s", async (_, look, once) => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { once });
    await see({});
    await ask(look);
    expect(await see(look, look)).toEqual([[], []]);
    // It ends or goes on as if it had told that itself.
    expect(watcher.listWatches()).toHaveLength(once ? 0 : 1);
    if (!once)
      expect(await see({ run: "next" }, { run: "next", status: "completed" })).toEqual([
        [],
        ["completed"],
      ]);
  });

  test("ends with the run whose end they were just told, also if the next starts at once", async () => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { once: true });
    await see({});
    expect(await ask({ status: "completed" })).toMatchObject({ isWatched: false });
    expect(watcher.listWatches()).toEqual([]);
    expect(await see({ run: "next" }, { run: "next", status: "completed" })).toEqual([[], []]);
  });

  test("goes on for the next run while the end of the last still waits to be recorded", async () => {
    using database = watchDatabase();
    const { ask, see, watcher } = watchThread(database, { once: true });
    expect(await see({}, { status: "completed", busy: true })).toEqual([[], []]);
    expect(await ask({ run: "next" })).toMatchObject({ isWatched: true });
    expect(await see({ run: "next" })).toEqual([["completed"]]);
    expect(watcher.listWatches()).toHaveLength(1);
    expect(await see({ run: "next", status: "completed" })).toEqual([["completed"]]);
    expect(watcher.listWatches()).toEqual([]);
  });

  test("answers them although the watch that is over cannot be removed yet", async () => {
    using database = watchDatabase();
    const { ask, see, errors, watcher } = watchThread(database, { once: true });
    await see({});
    database.run(`
      CREATE TRIGGER locked BEFORE DELETE ON t3_watches
      BEGIN SELECT RAISE(ABORT, 'Locked'); END
    `);
    expect(await ask({ status: "completed" })).toMatchObject({
      isWatched: false,
      status: "completed",
    });
    expect(errors).toMatchObject([{ message: "Locked" }]);
    database.run("DROP TRIGGER locked");
    expect(await see({ run: "next" })).toEqual([[]]);
    expect(watcher.listWatches()).toEqual([]);
    expect(new T3WatchStore(database).list()).toEqual([]);
  });

  test("still tells an end if the request that saw it was cancelled", async () => {
    using database = watchDatabase();
    const { ask, see } = watchThread(database, { once: true });
    await see({});
    await ask({ status: "completed" }, { isWanted: () => false });
    expect(await see({ status: "completed" })).toEqual([["completed"]]);
  });

  test("does not start once the request was cancelled", async () => {
    using database = watchDatabase();
    const { ask, watcher } = watchThread(database, { isWatched: false });
    expect(await ask({}, { isWanted: () => false })).toMatchObject({ isWatched: false });
    expect(watcher.listWatches()).toEqual([]);
  });
});
