import { describe, expect, test } from "bun:test";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { T3ThreadWatcher, type T3WatchEvent } from "./t3-thread-watcher.ts";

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

    const available = await watcher.listAvailableThreads();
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
});
