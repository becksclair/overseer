import { readOnlyReason } from "@overseer/ui/chat";
import type {
  SessionCatalogItem,
  SessionCatalogPage,
  SessionCatalogStatus,
  SessionDeletionStatus,
} from "@overseer/protocol";

export const SESSION_CATALOG_PAGE_LIMIT = 50;
const resumable = (item: SessionCatalogItem) => !item.deletion && !readOnlyReason(item);

export function resumeCandidate(catalog: SessionCatalogItem[], selected?: SessionCatalogItem) {
  return selected && resumable(selected) ? selected : catalog.find(resumable);
}

const libraryStates = {
  ready: "Ready",
  working: "Working",
  question: "Needs your answer",
  approval: "Needs your approval",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function libraryRowText(item: SessionCatalogItem) {
  const { library, deletion } = item;
  const title = library?.title ?? `Conversation with ${item.persona.displayName}`;
  let state = libraryStates[library?.state ?? (item.hasOutstandingWork ? "working" : "ready")];
  if (deletion) {
    state =
      deletion.state === "failed" || deletion.state === "indeterminate"
        ? "Deletion needs attention"
        : "Deleting";
  }
  const date = new Date(item.updatedAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return { title, detail: `${state} · ${date}` };
}

export type SessionCatalogRequestToken = {
  generation: number;
  requestId: number;
};

export type SessionCatalogRequestFence = {
  generation: number;
  nextRequestId: number;
  refreshRequestId: number;
  loadMoreRequestId: number;
  lookupRequestId: number;
};

export function createSessionCatalogRequestFence(): SessionCatalogRequestFence {
  return {
    generation: 0,
    nextRequestId: 0,
    refreshRequestId: 0,
    loadMoreRequestId: 0,
    lookupRequestId: 0,
  };
}

export function beginSessionCatalogRefresh(fence: SessionCatalogRequestFence): {
  fence: SessionCatalogRequestFence;
  request: SessionCatalogRequestToken;
} {
  const requestId = fence.nextRequestId + 1;
  const request = { generation: fence.generation + 1, requestId };
  return {
    fence: {
      generation: request.generation,
      nextRequestId: requestId,
      refreshRequestId: requestId,
      loadMoreRequestId: 0,
      lookupRequestId: 0,
    },
    request,
  };
}

export function beginSessionCatalogLoadMore(fence: SessionCatalogRequestFence): {
  fence: SessionCatalogRequestFence;
  request: SessionCatalogRequestToken;
} {
  const requestId = fence.nextRequestId + 1;
  return {
    fence: { ...fence, nextRequestId: requestId, loadMoreRequestId: requestId },
    request: { generation: fence.generation, requestId },
  };
}

export function beginSessionCatalogLookup(fence: SessionCatalogRequestFence): {
  fence: SessionCatalogRequestFence;
  request: SessionCatalogRequestToken;
} {
  const requestId = fence.nextRequestId + 1;
  return {
    fence: { ...fence, nextRequestId: requestId, lookupRequestId: requestId },
    request: { generation: fence.generation, requestId },
  };
}

export function sessionCatalogRefreshIsCurrent(
  fence: SessionCatalogRequestFence,
  request: SessionCatalogRequestToken,
): boolean {
  return fence.generation === request.generation && fence.refreshRequestId === request.requestId;
}

export function sessionCatalogLoadMoreIsCurrent(
  fence: SessionCatalogRequestFence,
  request: SessionCatalogRequestToken,
): boolean {
  return fence.generation === request.generation && fence.loadMoreRequestId === request.requestId;
}

export function sessionCatalogLookupIsCurrent(
  fence: SessionCatalogRequestFence,
  request: SessionCatalogRequestToken,
): boolean {
  return fence.generation === request.generation && fence.lookupRequestId === request.requestId;
}

export type AndroidSessionCatalogState = {
  sessions: SessionCatalogItem[];
  nextCursor: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  selectedRecord?: SessionCatalogItem;
};

export function clearSessionCatalogLoadMore(
  state: AndroidSessionCatalogState,
): AndroidSessionCatalogState {
  return { ...state, loadingMore: false };
}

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

export function resetSessionCatalog(page: SessionCatalogPage): AndroidSessionCatalogState {
  return {
    sessions: mergeSessions([], page.sessions),
    nextCursor: page.nextCursor ?? null,
    hasMore: page.hasMore,
    loadingMore: false,
  };
}

export function appendSessionCatalogPage(
  state: AndroidSessionCatalogState,
  page: SessionCatalogPage,
): AndroidSessionCatalogState {
  const sessions = mergeSessions(state.sessions, page.sessions);
  return {
    ...state,
    sessions,
    nextCursor: page.nextCursor ?? null,
    hasMore: page.hasMore,
    loadingMore: false,
    selectedRecord:
      state.selectedRecord &&
      sessions.some(({ sessionId }) => sessionId === state.selectedRecord?.sessionId)
        ? undefined
        : state.selectedRecord,
  };
}

export function setSelectedSessionRecord(
  state: AndroidSessionCatalogState,
  selectedRecord: SessionCatalogItem | undefined,
): AndroidSessionCatalogState {
  if (!selectedRecord) return { ...state, selectedRecord: undefined };
  return {
    ...state,
    selectedRecord: state.sessions.some(({ sessionId }) => sessionId === selectedRecord.sessionId)
      ? undefined
      : selectedRecord,
  };
}

export function selectedSessionRecord(
  state: AndroidSessionCatalogState,
  sessionId: string | undefined,
): SessionCatalogItem | undefined {
  if (!sessionId) return undefined;
  return (
    state.sessions.find(({ sessionId: loadedId }) => loadedId === sessionId) ??
    (state.selectedRecord?.sessionId === sessionId ? state.selectedRecord : undefined)
  );
}

export function selectedSessionNeedsLookup(
  sessions: readonly SessionCatalogItem[],
  selectedSessionId: string | undefined,
): selectedSessionId is string {
  return (
    selectedSessionId !== undefined &&
    !sessions.some(({ sessionId }) => sessionId === selectedSessionId)
  );
}

export function loadMoreVisible(state: AndroidSessionCatalogState): boolean {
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
