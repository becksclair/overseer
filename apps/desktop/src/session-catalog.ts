import type {
  SessionCatalogItem,
  SessionCatalogPage,
  SessionCatalogStatus,
  SessionDeletionStatus,
} from "@overseer/protocol";

export const SESSION_CATALOG_PAGE_LIMIT = 50;

export type SessionCatalogRequestFenceState = {
  generation: number;
  nextRequestId: number;
  refreshRequestId?: number;
  pageRequestId?: number;
  lookupRequestId?: number;
};

export type SessionCatalogRefreshRequest = {
  generation: number;
  requestId: number;
};

export type SessionCatalogPageRequest = {
  generation: number;
  requestId: number;
  cursor: string;
};

export type SessionCatalogLookupRequest = {
  generation: number;
  requestId: number;
  sessionId: string;
};

export function createSessionCatalogRequestFence(): SessionCatalogRequestFenceState {
  return { generation: 0, nextRequestId: 0 };
}

function nextRequestId(state: SessionCatalogRequestFenceState): {
  state: SessionCatalogRequestFenceState;
  requestId: number;
} {
  const requestId = state.nextRequestId + 1;
  return { state: { ...state, nextRequestId: requestId }, requestId };
}

export function beginSessionCatalogRefresh(state: SessionCatalogRequestFenceState): {
  state: SessionCatalogRequestFenceState;
  request: SessionCatalogRefreshRequest;
} {
  const next = nextRequestId(state);
  const generation = state.generation + 1;
  return {
    state: {
      ...next.state,
      generation,
      refreshRequestId: next.requestId,
      pageRequestId: undefined,
      lookupRequestId: undefined,
    },
    request: { generation, requestId: next.requestId },
  };
}

export function canCommitSessionCatalogRefresh(
  state: SessionCatalogRequestFenceState,
  request: SessionCatalogRefreshRequest,
): boolean {
  return state.generation === request.generation && state.refreshRequestId === request.requestId;
}

export function beginSessionCatalogPage(
  state: SessionCatalogRequestFenceState,
  cursor: string,
): { state: SessionCatalogRequestFenceState; request: SessionCatalogPageRequest } {
  const next = nextRequestId(state);
  return {
    state: { ...next.state, pageRequestId: next.requestId },
    request: { generation: state.generation, requestId: next.requestId, cursor },
  };
}

export function canCommitSessionCatalogPage(
  state: SessionCatalogRequestFenceState,
  request: SessionCatalogPageRequest,
  currentCursor: string | null,
): boolean {
  return isCurrentSessionCatalogPage(state, request) && currentCursor === request.cursor;
}

export function isCurrentSessionCatalogPage(
  state: SessionCatalogRequestFenceState,
  request: SessionCatalogPageRequest,
): boolean {
  return state.generation === request.generation && state.pageRequestId === request.requestId;
}

export function invalidateSessionCatalogPage(
  state: SessionCatalogRequestFenceState,
): SessionCatalogRequestFenceState {
  return { ...state, pageRequestId: undefined };
}

export function beginSessionCatalogLookup(
  state: SessionCatalogRequestFenceState,
  sessionId: string,
): { state: SessionCatalogRequestFenceState; request: SessionCatalogLookupRequest } {
  const next = nextRequestId(state);
  return {
    state: { ...next.state, lookupRequestId: next.requestId },
    request: { generation: state.generation, requestId: next.requestId, sessionId },
  };
}

export function canCommitSessionCatalogLookup(
  state: SessionCatalogRequestFenceState,
  request: SessionCatalogLookupRequest,
  currentSessionId: string | undefined,
): boolean {
  return (
    state.generation === request.generation &&
    state.lookupRequestId === request.requestId &&
    currentSessionId === request.sessionId
  );
}

export function invalidateSessionCatalogLookup(
  state: SessionCatalogRequestFenceState,
): SessionCatalogRequestFenceState {
  return { ...state, lookupRequestId: undefined };
}

export type DesktopSessionCatalogState = {
  sessions: SessionCatalogItem[];
  nextCursor: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  selectedRecord?: SessionCatalogItem;
};

export type GlobalDeleteAllDecision = {
  enabled: boolean;
  blocker?: string;
  retry?: SessionDeletionStatus;
};

function mergeSessions(
  existing: readonly SessionCatalogItem[],
  incoming: readonly SessionCatalogItem[],
): SessionCatalogItem[] {
  const positions = new Map(existing.map((item, index) => [item.sessionId, index]));
  const merged = [...existing];
  for (const item of incoming) {
    const index = positions.get(item.sessionId);
    if (index === undefined) {
      positions.set(item.sessionId, merged.length);
      merged.push(item);
    } else {
      merged[index] = item;
    }
  }
  return merged;
}

function pageCursor(page: Pick<SessionCatalogPage, "nextCursor">): string | null {
  return page.nextCursor ?? null;
}

export function resetSessionCatalog(page: SessionCatalogPage): DesktopSessionCatalogState {
  return {
    sessions: mergeSessions([], page.sessions),
    nextCursor: pageCursor(page),
    hasMore: page.hasMore,
    loadingMore: false,
  };
}

export function appendSessionCatalogPage(
  state: DesktopSessionCatalogState,
  page: SessionCatalogPage,
): DesktopSessionCatalogState {
  const sessions = mergeSessions(state.sessions, page.sessions);
  const selectedRecord = state.selectedRecord;
  return {
    ...state,
    sessions,
    nextCursor: pageCursor(page),
    hasMore: page.hasMore,
    loadingMore: false,
    selectedRecord:
      selectedRecord && sessions.some(({ sessionId }) => sessionId === selectedRecord.sessionId)
        ? undefined
        : selectedRecord,
  };
}

export function clearSessionCatalogLoadingMore(
  state: DesktopSessionCatalogState,
): DesktopSessionCatalogState {
  return { ...state, loadingMore: false };
}

export function setSelectedSessionRecord(
  state: DesktopSessionCatalogState,
  selectedRecord: SessionCatalogItem | undefined,
): DesktopSessionCatalogState {
  if (!selectedRecord) return { ...state, selectedRecord: undefined };
  const loaded = state.sessions.find(({ sessionId }) => sessionId === selectedRecord.sessionId);
  return {
    ...state,
    selectedRecord: loaded ? undefined : selectedRecord,
  };
}

export function selectedSessionRecord(
  state: DesktopSessionCatalogState,
  sessionId: string | undefined,
): SessionCatalogItem | undefined {
  if (!sessionId) return undefined;
  return (
    state.sessions.find(({ sessionId: loadedId }) => loadedId === sessionId) ??
    (state.selectedRecord?.sessionId === sessionId ? state.selectedRecord : undefined)
  );
}

export function loadMoreVisible(state: DesktopSessionCatalogState): boolean {
  return state.hasMore && state.nextCursor !== null;
}

export function globalDeleteAllDecision(
  status: SessionCatalogStatus | undefined,
  retryCandidate?: SessionDeletionStatus,
): GlobalDeleteAllDecision {
  if (!status) return { enabled: false, blocker: "Session status is unavailable" };
  if (status.deleteAllEligible) return { enabled: true };
  if (
    status.hasNonFinalizedDeletions &&
    retryCandidate?.scope.kind === "all" &&
    (retryCandidate.state === "failed" || retryCandidate.state === "indeterminate") &&
    status.deleteAllBlockers.every((blocker) => blocker === "non_finalized_deletion")
  )
    return { enabled: true, retry: retryCandidate };
  return {
    enabled: false,
    blocker: deleteAllBlockerMessage(status.deleteAllBlockers[0]),
  };
}

function deleteAllBlockerMessage(
  blocker: SessionCatalogStatus["deleteAllBlockers"][number] | undefined,
): string {
  if (blocker === "empty_catalog") return "No saved voice sessions are available to delete.";
  if (blocker === "outstanding_work")
    return "Finish or cancel outstanding work before deleting all history.";
  if (blocker === "non_finalized_deletion")
    return "A history deletion is still in progress or needs retry.";
  return "Delete all is currently blocked.";
}
