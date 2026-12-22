import type {
  SessionCatalogItem,
  SessionCatalogPage,
  SessionCatalogStatus,
  SessionDeletionStatus,
} from "@overseer/protocol";

export const catalogItem = (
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

export const catalogPage = (
  sessions: SessionCatalogItem[],
  nextCursor: string | null = null,
  hasMore = nextCursor !== null,
): SessionCatalogPage => ({ sessions, nextCursor, hasMore });

export const catalogStatus = (
  overrides: Partial<SessionCatalogStatus> = {},
): SessionCatalogStatus => ({
  hasSessions: true,
  hasOutstandingWork: false,
  hasNonFinalizedDeletions: false,
  deleteAllEligible: true,
  deleteAllBlockers: [],
  ...overrides,
});

export const globalDeletion = (state: SessionDeletionStatus["state"]): SessionDeletionStatus => ({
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
