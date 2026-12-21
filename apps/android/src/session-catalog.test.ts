import { describe, expect, test } from "bun:test";
import type {
  SessionCatalogItem,
  SessionCatalogPage,
  SessionCatalogStatus,
  SessionDeletionStatus,
} from "@overseer/protocol";
import {
  appendSessionCatalogPage,
  beginSessionCatalogLoadMore,
  beginSessionCatalogLookup,
  beginSessionCatalogRefresh,
  clearSessionCatalogLoadMore,
  createSessionCatalogRequestFence,
  globalDeleteAllDecision,
  loadMoreVisible,
  resetSessionCatalog,
  resumeCandidate,
  sessionCatalogLoadMoreIsCurrent,
  sessionCatalogLookupIsCurrent,
  sessionCatalogRefreshIsCurrent,
  selectedSessionNeedsLookup,
  selectedSessionRecord,
  setSelectedSessionRecord,
} from "./session-catalog.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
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

describe("Android session catalog state", () => {
  test("appends in server order and replaces duplicate IDs without reordering", () => {
    let state = resetSessionCatalog(page([item("one"), item("two")], "cursor-2"));
    state = appendSessionCatalogPage(
      state,
      page([item("two", { lastSequence: 9 }), item("three")]),
    );
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["one", "two", "three"]);
    expect(state.sessions[1]?.lastSequence).toBe(9);
  });

  test("refresh reset discards old pages and controls load-more visibility", () => {
    let state = resetSessionCatalog(page([item("one")], "cursor-2"));
    state = appendSessionCatalogPage(state, page([item("two")], "cursor-3"));
    expect(loadMoreVisible(state)).toBeTrue();
    state = resetSessionCatalog(page([item("fresh")]));
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["fresh"]);
    expect(loadMoreVisible(state)).toBeFalse();
  });

  test("keeps exact selected records separate until a later page reconciles them", () => {
    let state = setSelectedSessionRecord(
      resetSessionCatalog(page([item("first")], "cursor-2")),
      item("missing"),
    );
    expect(state.sessions.map(({ sessionId }) => sessionId)).toEqual(["first"]);
    expect(selectedSessionRecord(state, "missing")?.sessionId).toBe("missing");
    state = appendSessionCatalogPage(state, page([item("missing")]));
    expect(state.selectedRecord).toBeUndefined();
  });

  test("requires exact lookup before clearing a persisted selection outside the first page", () => {
    const state = resetSessionCatalog(page([item("first")], "cursor-2"));
    expect(selectedSessionNeedsLookup([], "persisted")).toBeTrue();
    expect(selectedSessionNeedsLookup(state.sessions, "persisted")).toBeTrue();
    expect(selectedSessionNeedsLookup(state.sessions, "first")).toBeFalse();
    expect(selectedSessionNeedsLookup(state.sessions, undefined)).toBeFalse();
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
    ).toEqual({ enabled: true, retry });
  });

  test("discards an older refresh when a newer refresh completes first", async () => {
    let fence = createSessionCatalogRequestFence();
    let visible: SessionCatalogItem[] = [];
    const olderPage = deferred<SessionCatalogPage>();
    const older = beginSessionCatalogRefresh(fence);
    fence = older.fence;
    const newerPage = deferred<SessionCatalogPage>();
    const newer = beginSessionCatalogRefresh(fence);
    fence = newer.fence;

    newerPage.resolve(page([item("newer")]));
    const latest = await newerPage.promise;
    if (sessionCatalogRefreshIsCurrent(fence, newer.request)) visible = latest.sessions;
    olderPage.resolve(page([item("older")]));
    const stale = await olderPage.promise;
    if (sessionCatalogRefreshIsCurrent(fence, older.request)) visible = stale.sessions;

    expect(visible.map(({ sessionId }) => sessionId)).toEqual(["newer"]);
  });

  test("discards an old load-more page after refresh changes the cursor", async () => {
    let fence = createSessionCatalogRequestFence();
    const initial = beginSessionCatalogRefresh(fence);
    fence = initial.fence;
    let visible = resetSessionCatalog(page([item("initial")], "cursor-old"));
    const oldPage = deferred<SessionCatalogPage>();
    const loadMore = beginSessionCatalogLoadMore(fence);
    fence = loadMore.fence;
    const refreshed = beginSessionCatalogRefresh(fence);
    fence = refreshed.fence;
    visible = resetSessionCatalog(page([item("fresh")], "cursor-new"));

    oldPage.resolve(page([item("stale")], "cursor-stale"));
    const stale = await oldPage.promise;
    if (
      sessionCatalogLoadMoreIsCurrent(fence, loadMore.request) &&
      visible.nextCursor === "cursor-old"
    )
      visible = appendSessionCatalogPage(visible, stale);

    expect(visible.sessions.map(({ sessionId }) => sessionId)).toEqual(["fresh"]);
    expect(visible.nextCursor).toBe("cursor-new");
    expect(sessionCatalogLoadMoreIsCurrent(fence, loadMore.request)).toBeFalse();
  });

  test("clears loading-more when a rejecting refresh invalidates the old page", async () => {
    let fence = createSessionCatalogRequestFence();
    const initial = beginSessionCatalogRefresh(fence);
    fence = initial.fence;
    let visible = resetSessionCatalog(page([item("initial")], "cursor-old"));
    const oldPage = deferred<SessionCatalogPage>();
    const loadMore = beginSessionCatalogLoadMore(fence);
    fence = loadMore.fence;
    visible = { ...visible, loadingMore: true };

    const refresh = beginSessionCatalogRefresh(fence);
    fence = refresh.fence;
    visible = clearSessionCatalogLoadMore(visible);
    expect(visible.loadingMore).toBeFalse();

    const refreshFailure = deferred<SessionCatalogPage>();
    refreshFailure.reject(new Error("refresh failed"));
    await expect(refreshFailure.promise).rejects.toThrow("refresh failed");

    oldPage.resolve(page([item("stale")], "cursor-stale"));
    const stale = await oldPage.promise;
    if (
      sessionCatalogLoadMoreIsCurrent(fence, loadMore.request) &&
      visible.nextCursor === "cursor-old"
    )
      visible = appendSessionCatalogPage(visible, stale);

    expect(visible.loadingMore).toBeFalse();
    expect(sessionCatalogLoadMoreIsCurrent(fence, loadMore.request)).toBeFalse();
  });

  test("discards exact lookup success and 404 after selection changes", async () => {
    let fence = createSessionCatalogRequestFence();
    const refresh = beginSessionCatalogRefresh(fence);
    fence = refresh.fence;
    const lookupSuccess = deferred<SessionCatalogItem>();
    const successLookup = beginSessionCatalogLookup(fence);
    fence = successLookup.fence;
    const selectedBeforeSuccess = "old";
    let selected = "new";
    lookupSuccess.resolve(item(selectedBeforeSuccess));
    const success = await lookupSuccess.promise;
    const committedSuccess =
      sessionCatalogLookupIsCurrent(fence, successLookup.request) &&
      selected === selectedBeforeSuccess
        ? success
        : undefined;

    const lookup404 = deferred<unknown>();
    const notFoundLookup = beginSessionCatalogLookup(fence);
    fence = notFoundLookup.fence;
    const selectedBefore404 = selected;
    selected = "another";
    lookup404.resolve({ code: "HTTP_404" });
    const notFound = await lookup404.promise;
    const committedNotFound =
      sessionCatalogLookupIsCurrent(fence, notFoundLookup.request) &&
      selected === selectedBefore404;

    expect(committedSuccess).toBeUndefined();
    expect(notFound).toEqual({ code: "HTTP_404" });
    expect(committedNotFound).toBeFalse();
  });
});

test("Resume last skips quarantined selections and fallback rows", () => {
  const archived = item("legacy", { quarantineReason: "by outstanding operator work" });
  const active = item("active");
  expect(resumeCandidate([archived, active], archived)).toBe(active);
  expect(resumeCandidate([archived])).toBeUndefined();
  expect(resumeCandidate([active], archived)).toBe(active);
});
