import { describe, expect, test } from "bun:test";
import type {
  SessionCatalogItem,
  SessionCatalogPage,
  SessionCatalogStatus,
  SessionDeletionStatus,
} from "@overseer/protocol";
import {
  appendSessionCatalogPage,
  beginSessionCatalogLookup,
  beginSessionCatalogPage,
  beginSessionCatalogRefresh,
  canCommitSessionCatalogLookup,
  canCommitSessionCatalogPage,
  canCommitSessionCatalogRefresh,
  clearSessionCatalogLoadingMore,
  createSessionCatalogRequestFence,
  globalDeleteAllDecision,
  invalidateSessionCatalogLookup,
  loadMoreVisible,
  resetSessionCatalog,
  selectedSessionRecord,
  setSelectedSessionRecord,
} from "./session-catalog.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const item = (
  sessionId: string,
  overrides: Partial<SessionCatalogItem> = {},
): SessionCatalogItem => ({
  sessionId,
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

const page = (
  sessions: SessionCatalogItem[],
  nextCursor: string | null = null,
  hasMore = nextCursor !== null,
): SessionCatalogPage => ({ sessions, nextCursor, hasMore });

const status = (overrides: Partial<SessionCatalogStatus> = {}): SessionCatalogStatus => ({
  hasSessions: true,
  hasOutstandingWork: false,
  hasNonFinalizedDeletions: false,
  deleteAllEligible: true,
  deleteAllBlockers: [],
  ...overrides,
});

const globalDeletion = (state: SessionDeletionStatus["state"]): SessionDeletionStatus => ({
  deletionOperationId: "delete-all-1",
  scope: { kind: "all" },
  state,
  sessionCount: 1,
  targetCount: 1,
  counts: {
    pending: state === "pending" ? 1 : 0,
    "verified-absent": 0,
    failed: 0,
    indeterminate: 0,
  },
});

describe("desktop session catalog state", () => {
  test("discards an older refresh when a newer refresh settles first", async () => {
    let fence = createSessionCatalogRequestFence();
    let committed: string | undefined;
    const oldResponse = deferred<string>();
    const old = beginSessionCatalogRefresh(fence);
    fence = old.state;
    const applyRefresh = async (request: typeof old.request, response: Promise<string>) => {
      const value = await response;
      if (canCommitSessionCatalogRefresh(fence, request)) committed = value;
    };
    const oldApply = applyRefresh(old.request, oldResponse.promise);

    const newer = beginSessionCatalogRefresh(fence);
    fence = newer.state;
    const newResponse = deferred<string>();
    const newApply = applyRefresh(newer.request, newResponse.promise);
    newResponse.resolve("new");
    await newApply;
    oldResponse.resolve("old");
    await oldApply;

    expect(committed).toBe("new");
  });

  test("discards a load-more page from the prior generation and cursor", async () => {
    let fence = createSessionCatalogRequestFence();
    const refresh = beginSessionCatalogRefresh(fence);
    fence = refresh.state;
    const pageRequest = beginSessionCatalogPage(fence, "cursor-1");
    fence = pageRequest.state;
    const response = deferred<string[]>();
    const applyPage = async () => {
      const sessions = await response.promise;
      if (canCommitSessionCatalogPage(fence, pageRequest.request, "fresh-cursor")) return sessions;
      return [];
    };
    expect(canCommitSessionCatalogPage(fence, pageRequest.request, "different-cursor")).toBeFalse();

    const newerRefresh = beginSessionCatalogRefresh(fence);
    fence = newerRefresh.state;
    response.resolve(["old-page"]);

    expect(await applyPage()).toEqual([]);
    expect(canCommitSessionCatalogPage(fence, pageRequest.request, "cursor-1")).toBeFalse();
  });

  test("clears loading more when refresh rejects before an invalidated page settles", async () => {
    let fence = createSessionCatalogRequestFence();
    const refresh = beginSessionCatalogRefresh(fence);
    fence = refresh.state;
    let state = resetSessionCatalog(page([item("one")], "cursor-1"));
    const oldPage = beginSessionCatalogPage(fence, state.nextCursor!);
    fence = oldPage.state;
    state = { ...state, loadingMore: true };
    const oldPageResponse = deferred<void>();
    const oldPageTask = (async () => {
      try {
        await oldPageResponse.promise;
      } finally {
        if (canCommitSessionCatalogPage(fence, oldPage.request, state.nextCursor))
          state = clearSessionCatalogLoadingMore(state);
      }
    })();

    const refreshResponse = deferred<void>();
    const newerRefresh = beginSessionCatalogRefresh(fence);
    fence = newerRefresh.state;
    state = clearSessionCatalogLoadingMore(state);
    const refreshTask = (async () => {
      try {
        await refreshResponse.promise;
      } catch (error) {
        if (canCommitSessionCatalogRefresh(fence, newerRefresh.request)) throw error;
      }
    })();
    refreshResponse.reject(new Error("refresh failed"));
    await expect(refreshTask).rejects.toThrow("refresh failed");
    oldPageResponse.resolve();
    await oldPageTask;

    expect(state.loadingMore).toBeFalse();
    expect(canCommitSessionCatalogPage(fence, oldPage.request, state.nextCursor)).toBeFalse();
  });

  test("discards exact lookup success and 404 after selection changes", async () => {
    let fence = createSessionCatalogRequestFence();
    const refresh = beginSessionCatalogRefresh(fence);
    fence = refresh.state;
    let selectedSessionId: string | undefined = "old";
    let selectedRecord: string | undefined = undefined;
    const success = deferred<string>();
    const successLookup = beginSessionCatalogLookup(fence, selectedSessionId);
    fence = successLookup.state;
    selectedSessionId = "new";
    fence = invalidateSessionCatalogLookup(fence);
    success.resolve("old-record");
    if (canCommitSessionCatalogLookup(fence, successLookup.request, selectedSessionId))
      selectedRecord = await success.promise;
    else await success.promise;
    expect(selectedRecord).toBeUndefined();

    selectedSessionId = "old";
    const missing = deferred<number>();
    const missingLookup = beginSessionCatalogLookup(fence, selectedSessionId);
    fence = missingLookup.state;
    selectedSessionId = "newer";
    fence = invalidateSessionCatalogLookup(fence);
    missing.resolve(404);
    const missingStatus = await missing.promise;
    const shouldClearSelection =
      missingStatus === 404 &&
      canCommitSessionCatalogLookup(fence, missingLookup.request, selectedSessionId);
    expect(shouldClearSelection).toBeFalse();
    expect(selectedSessionId).toBe("newer");
  });

  test("appends in server order and replaces duplicate IDs without reordering", () => {
    let state = resetSessionCatalog(page([item("one"), item("two")], "cursor-2"));
    state = appendSessionCatalogPage(
      state,
      page([item("two", { lastSequence: 9 }), item("three")]),
    );
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["one", "two", "three"]);
    expect(state.sessions[1]?.lastSequence).toBe(9);
  });

  test("refresh reset discards old pages and exposes load more only when paginated", () => {
    let state = resetSessionCatalog(page([item("one")], "cursor-2"));
    state = appendSessionCatalogPage(state, page([item("two")], "cursor-3"));
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["one", "two"]);
    expect(loadMoreVisible(state)).toBeTrue();
    state = resetSessionCatalog(page([item("fresh")]));
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["fresh"]);
    expect(loadMoreVisible(state)).toBeFalse();
  });

  test("keeps an exact selected lookup separate until a later page reconciles it", () => {
    let state = resetSessionCatalog(page([item("first")], "cursor-2"));
    state = setSelectedSessionRecord(state, item("missing"));
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["first"]);
    expect(selectedSessionRecord(state, "missing")?.sessionId).toBe("missing");
    state = appendSessionCatalogPage(state, page([item("missing")]));
    expect(state.selectedRecord).toBeUndefined();
    expect(selectedSessionRecord(state, "missing")?.sessionId).toBe("missing");
  });

  test("derives delete-all solely from status, never the partial page", () => {
    expect(globalDeleteAllDecision(status()).enabled).toBeTrue();
    expect(
      globalDeleteAllDecision(
        status({
          hasSessions: false,
          deleteAllEligible: false,
          deleteAllBlockers: ["empty_catalog"],
        }),
      ).enabled,
    ).toBeFalse();
    expect(
      globalDeleteAllDecision(
        status({
          hasOutstandingWork: true,
          deleteAllEligible: false,
          deleteAllBlockers: ["outstanding_work"],
        }),
      ).enabled,
    ).toBeFalse();
    const retry = globalDeletion("indeterminate");
    expect(
      globalDeleteAllDecision(
        status({
          hasNonFinalizedDeletions: true,
          deleteAllEligible: false,
          deleteAllBlockers: ["non_finalized_deletion"],
        }),
        retry,
      ),
    ).toEqual({
      enabled: true,
      retry,
    });
  });
});
