import type { PhoneErrandRecord, PhoneErrandState } from "@overseer/protocol";

export type WorkNodeKind =
  | "session"
  | "foreground_task"
  | "subagent"
  | "coding_thread"
  | "routine_run"
  | "phone_errand"
  | "approval"
  | "draft"
  | "node_repl";

export type WorkNodeOwnership = "foreground" | "background";

export type WorkNodeState =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkGraphNode = {
  id: string;
  parentId: string | null;
  kind: WorkNodeKind;
  label: string;
  ownership: WorkNodeOwnership;
  state: WorkNodeState;
  waitingReason?: string;
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphSummary = {
  totalNodes: number;
  activeCount: number;
  waitingCount: number;
  backgroundCount: number;
  foregroundTaskId: string | null;
};

export type WorkGraphSnapshot = {
  sessionId: string;
  threadGeneration: number | null;
  revision: number;
  generatedAt: string;
  nodes: WorkGraphNode[];
  summary: WorkGraphSummary;
};

export type WorkGraphForegroundTaskInput = {
  taskId: string;
  /** The thread that works on it. Its helpers are of the same one. */
  thread?: number;
  label?: string;
  instruction?: string;
  state: WorkNodeState;
  waitingReason?: string;
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphSubagentStatus =
  | "idle"
  | "running"
  | "waiting"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "closed"
  | "interrupted";

export type WorkGraphSubagentInput = {
  agentId: string;
  taskName: string;
  status: WorkGraphSubagentStatus;
  /** Explicit foreground/background flag; omitted derives from generation and status. */
  foreground?: boolean;
  threadGeneration?: number;
  /** The thread that started it. */
  thread?: number;
  waitingReason?: string;
  summary?: string;
  plugins?: readonly string[];
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphCodingThreadStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting_approval"
  | "waiting_question"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkGraphCodingThreadInput = {
  threadId: string;
  label?: string;
  status: WorkGraphCodingThreadStatus;
  waitingReason?: string;
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphRoutineRunState =
  | "claimed"
  | "starting"
  | "running"
  | "indeterminate"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkGraphRoutineRunInput = {
  runId: string;
  routineId?: string;
  title?: string;
  state: WorkGraphRoutineRunState;
  waitingReason?: string;
  dueAt?: string;
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphApprovalInput = {
  approvalId: string;
  title: string;
  waitingReason?: string;
  subagentId?: string;
  taskId?: string;
  requestedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphDraftInput = {
  draftId: string;
  title?: string;
  channel?: string;
  recipientName?: string;
  waitingReason?: string;
  subagentId?: string;
  taskId?: string;
  createdAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type WorkGraphNodeReplInput = {
  /** The thread that uses it, as each has a kernel of its own. */
  thread?: number;
  running?: boolean;
  activeCallTitle?: string;
  startedAt?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

// One outcome, however many turns or attempts it takes. The public caller gets
// only its own objective, never the owner's graph, other tasks or private notes.
export function phoneErrandTask(input: Pick<PhoneErrandRecord, "errandId" | "goal">) {
  return {
    id: `phone_errand:${input.errandId}`,
    kind: "phone_errand",
    label: input.goal,
    ownership: "background",
  } as const;
}

const phoneStates: Record<PhoneErrandState, WorkNodeState> = {
  pending_dial: "pending",
  dialing: "running",
  active: "running",
  awaiting_venue_callback: "waiting",
  awaiting_owner_input: "waiting",
  scheduled_retry: "waiting",
  confirmed: "completed",
  partial: "blocked",
  uncertain: "blocked",
  declined: "failed",
  unanswered: "failed",
  cancelled: "cancelled",
  failed: "failed",
};

export type WorkGraphSources = {
  listPhoneErrands?: (
    sessionId: string,
    generation: number,
  ) => readonly Pick<
    PhoneErrandRecord,
    "errandId" | "goal" | "state" | "createdAt" | "updatedAt"
  >[];
  getThreadGeneration?: (sessionId: string) => number | null;
  /** At most one for each lane. What calls ask for is first. */
  listForegroundTasks?: (sessionId: string) => readonly WorkGraphForegroundTaskInput[];
  listSubagents?: (
    sessionId: string,
    threadGeneration?: number,
  ) => readonly WorkGraphSubagentInput[];
  listCodingThreads?: (sessionId: string) => readonly WorkGraphCodingThreadInput[];
  listRoutineRuns?: () => readonly WorkGraphRoutineRunInput[];
  listPendingApprovals?: (sessionId: string) => readonly WorkGraphApprovalInput[];
  listPendingDrafts?: (sessionId: string) => readonly WorkGraphDraftInput[];
  listNodeRepls?: (sessionId: string) => readonly WorkGraphNodeReplInput[];
};

export type WorkGraphProjectorOptions = {
  coalesceMs?: number;
  now?: () => number;
};

const ACTIVE_STATES: ReadonlySet<WorkNodeState> = new Set(["pending", "running", "waiting"]);
const KIND_ORDER: Record<WorkNodeKind, number> = {
  session: 0,
  foreground_task: 1,
  subagent: 2,
  approval: 3,
  draft: 4,
  node_repl: 5,
  coding_thread: 6,
  routine_run: 7,
  phone_errand: 8,
};

type SessionGraphState = {
  revision: number;
  lastDigest: string | null;
  timer?: ReturnType<typeof setTimeout>;
  dirty: boolean;
};

function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .toSorted();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}

function normalizeSubagentStatus(status: WorkGraphSubagentStatus): WorkNodeState {
  return status === "closed" ? "cancelled" : status;
}

function normalizeCodingStatus(input: WorkGraphCodingThreadInput): {
  state: WorkNodeState;
  waitingReason?: string;
} {
  switch (input.status) {
    case "waiting_approval":
      return {
        state: "blocked",
        waitingReason: input.waitingReason ?? "Waiting for approval",
      };
    case "waiting_question":
      return {
        state: "blocked",
        waitingReason: input.waitingReason ?? "Waiting for an answer to a question",
      };
    case "blocked":
      return { state: "blocked", waitingReason: input.waitingReason ?? "Blocked" };
    case "idle":
    case "pending":
    case "running":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return {
        state: input.status,
        ...(input.waitingReason === undefined ? {} : { waitingReason: input.waitingReason }),
      };
  }
}

function normalizeRoutineState(input: WorkGraphRoutineRunInput): {
  state: WorkNodeState;
  waitingReason?: string;
} {
  switch (input.state) {
    case "claimed":
    case "starting":
      return { state: "pending" };
    case "running":
      return { state: "running" };
    case "indeterminate":
      return {
        state: "waiting",
        waitingReason: input.waitingReason ?? "Outcome indeterminate; awaiting reconciliation",
      };
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return {
        state: input.state,
        ...(input.waitingReason === undefined ? {} : { waitingReason: input.waitingReason }),
      };
  }
}

function withOptionalMetadata(
  metadata: Record<string, unknown> | undefined,
  extras: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = { ...metadata };
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) merged[key] = value;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export class WorkGraphProjector {
  readonly #sources: WorkGraphSources;
  readonly #coalesceMs: number;
  readonly #now: () => number;
  readonly #sessions = new Map<string, SessionGraphState>();
  readonly #listeners = new Set<(snapshot: WorkGraphSnapshot) => void>();
  #closed = false;

  constructor(sources: WorkGraphSources = {}, options: WorkGraphProjectorOptions = {}) {
    this.#sources = sources;
    this.#coalesceMs = Math.max(0, options.coalesceMs ?? 50);
    this.#now = options.now ?? Date.now;
  }

  snapshot(sessionId: string): WorkGraphSnapshot {
    const state = this.#sessionState(sessionId);
    const { threadGeneration, nodes, summary } = this.#build(sessionId);
    return {
      sessionId,
      threadGeneration,
      revision: state.revision,
      generatedAt: new Date(this.#now()).toISOString(),
      nodes,
      summary,
    };
  }

  markDirty(sessionId: string): void {
    if (this.#closed) return;
    const state = this.#sessionState(sessionId);
    state.dirty = true;
    if (state.timer !== undefined) return;
    const timer = setTimeout(() => {
      state.timer = undefined;
      if (state.dirty) this.#processSession(sessionId);
    }, this.#coalesceMs) as ReturnType<typeof setTimeout> & { unref?: () => void };
    timer.unref?.();
    state.timer = timer;
  }

  flush(sessionId?: string): void {
    if (sessionId !== undefined) {
      const state = this.#sessions.get(sessionId);
      if (!state?.dirty) return;
      this.#processSession(sessionId);
      return;
    }
    for (const id of this.#sessions.keys()) {
      if (this.#sessions.get(id)?.dirty) this.#processSession(id);
    }
  }

  subscribe(listener: (snapshot: WorkGraphSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  forgetSession(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state?.timer !== undefined) clearTimeout(state.timer);
    this.#sessions.delete(sessionId);
  }

  close(): void {
    this.#closed = true;
    for (const state of this.#sessions.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer);
      state.timer = undefined;
      state.dirty = false;
    }
    this.#listeners.clear();
  }

  #sessionState(sessionId: string): SessionGraphState {
    let state = this.#sessions.get(sessionId);
    if (!state) {
      state = { revision: 0, lastDigest: null, dirty: false };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }

  #processSession(sessionId: string): void {
    const state = this.#sessionState(sessionId);
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.dirty = false;
    const built = this.#build(sessionId);
    const digest = stableStringify({
      threadGeneration: built.threadGeneration,
      nodes: built.nodes,
      summary: built.summary,
    });
    if (digest === state.lastDigest) return;
    state.lastDigest = digest;
    state.revision += 1;
    const snapshot: WorkGraphSnapshot = {
      sessionId,
      threadGeneration: built.threadGeneration,
      revision: state.revision,
      generatedAt: new Date(this.#now()).toISOString(),
      nodes: built.nodes,
      summary: built.summary,
    };
    for (const listener of Array.from(this.#listeners)) listener(snapshot);
  }

  #build(sessionId: string): {
    threadGeneration: number | null;
    nodes: WorkGraphNode[];
    summary: WorkGraphSummary;
  } {
    const sources = this.#sources;
    const rootId = `session:${sessionId}`;
    const threadGeneration = sources.getThreadGeneration?.(sessionId) ?? null;

    const foregroundInputs = sources.listForegroundTasks?.(sessionId) ?? [];
    const activeInputs = foregroundInputs.filter(({ state }) => ACTIVE_STATES.has(state));
    /** What a node belongs under: the request of its own thread, or else the first one. */
    const requestNode = (thread?: number) => {
      const request =
        activeInputs.find((input) => thread !== undefined && input.thread === thread) ??
        activeInputs[0];
      return request ? `task:${request.taskId}` : rootId;
    };

    const childNodes: WorkGraphNode[] = [];

    for (const foregroundInput of foregroundInputs) {
      childNodes.push({
        id: `task:${foregroundInput.taskId}`,
        parentId: rootId,
        kind: "foreground_task",
        label: foregroundInput.label ?? foregroundInput.instruction ?? foregroundInput.taskId,
        ownership: "foreground",
        state: foregroundInput.state,
        ...(foregroundInput.waitingReason === undefined
          ? {}
          : { waitingReason: foregroundInput.waitingReason }),
        ...(foregroundInput.startedAt === undefined
          ? {}
          : { startedAt: foregroundInput.startedAt }),
        updatedAt: foregroundInput.updatedAt,
        ...(foregroundInput.metadata === undefined ? {} : { metadata: foregroundInput.metadata }),
      });
    }

    if (threadGeneration !== null) {
      for (const errand of sources.listPhoneErrands?.(sessionId, threadGeneration) ?? []) {
        const state = phoneStates[errand.state];
        childNodes.push({
          ...phoneErrandTask(errand),
          parentId: rootId,
          state,
          ...(state === "waiting" || state === "blocked"
            ? { waitingReason: errand.state.replaceAll("_", " ") }
            : {}),
          startedAt: errand.createdAt,
          updatedAt: errand.updatedAt,
        });
      }
    }

    const subagentInputs = sources.listSubagents?.(sessionId, threadGeneration ?? undefined) ?? [];
    const subagentOwnership = new Map<string, WorkNodeOwnership>();
    for (const input of subagentInputs) {
      const state = normalizeSubagentStatus(input.status);
      const sameGeneration =
        input.threadGeneration !== undefined &&
        threadGeneration !== null &&
        input.threadGeneration === threadGeneration;
      const ownership: WorkNodeOwnership =
        input.foreground !== undefined
          ? input.foreground
            ? "foreground"
            : "background"
          : sameGeneration || state === "running" || state === "waiting" || state === "blocked"
            ? "foreground"
            : "background";
      const nodeId = `subagent:${input.agentId}`;
      subagentOwnership.set(nodeId, ownership);
      childNodes.push({
        id: nodeId,
        parentId: ownership === "foreground" ? requestNode(input.thread) : rootId,
        kind: "subagent",
        label: input.taskName || input.agentId,
        ownership,
        state,
        ...(input.waitingReason === undefined ? {} : { waitingReason: input.waitingReason }),
        ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
        updatedAt: input.updatedAt,
        ...(() => {
          const metadata = withOptionalMetadata(input.metadata, {
            plugins: input.plugins,
            summary: input.summary,
          });
          return metadata === undefined ? {} : { metadata };
        })(),
      });
    }

    const parentForOwner = (subagentId?: string, taskId?: string): string => {
      if (subagentId !== undefined && subagentOwnership.has(`subagent:${subagentId}`))
        return `subagent:${subagentId}`;
      if (foregroundInputs.some((input) => input.taskId === taskId)) return `task:${taskId}`;
      return subagentId === undefined && taskId === undefined ? requestNode() : rootId;
    };

    const ownershipOfParent = (parentId: string): WorkNodeOwnership => {
      if (parentId.startsWith("subagent:")) return subagentOwnership.get(parentId) ?? "foreground";
      return "foreground";
    };

    const approvals = sources.listPendingApprovals?.(sessionId) ?? [];
    for (const input of approvals) {
      const parentId = parentForOwner(input.subagentId, input.taskId);
      childNodes.push({
        id: `approval:${input.approvalId}`,
        parentId,
        kind: "approval",
        label: input.title,
        ownership: ownershipOfParent(parentId),
        state: "blocked",
        waitingReason: input.waitingReason ?? "Waiting for owner approval",
        ...(input.requestedAt === undefined ? {} : { startedAt: input.requestedAt }),
        updatedAt: input.updatedAt,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      });
    }

    const drafts = sources.listPendingDrafts?.(sessionId) ?? [];
    for (const input of drafts) {
      const parentId = parentForOwner(input.subagentId, input.taskId);
      const label =
        input.title ??
        (input.recipientName ? `Draft to ${input.recipientName}` : `Draft ${input.draftId}`);
      childNodes.push({
        id: `draft:${input.draftId}`,
        parentId,
        kind: "draft",
        label,
        ownership: ownershipOfParent(parentId),
        state: "blocked",
        waitingReason: input.waitingReason ?? "Waiting for owner review",
        ...(input.createdAt === undefined ? {} : { startedAt: input.createdAt }),
        updatedAt: input.updatedAt,
        ...(() => {
          const metadata = withOptionalMetadata(input.metadata, {
            channel: input.channel,
            recipientName: input.recipientName,
          });
          return metadata === undefined ? {} : { metadata };
        })(),
      });
    }

    for (const nodeRepl of sources.listNodeRepls?.(sessionId) ?? []) {
      if (!nodeRepl.running && !nodeRepl.activeCallTitle) continue;
      childNodes.push({
        id: `node_repl:${nodeRepl.thread === undefined ? "" : `${nodeRepl.thread}:`}${sessionId}`,
        parentId: requestNode(nodeRepl.thread),
        kind: "node_repl",
        label: nodeRepl.activeCallTitle ?? "Node REPL",
        ownership: "foreground",
        state: nodeRepl.activeCallTitle ? "running" : "idle",
        ...(nodeRepl.startedAt === undefined ? {} : { startedAt: nodeRepl.startedAt }),
        updatedAt: nodeRepl.updatedAt,
        ...(() => {
          const metadata = withOptionalMetadata(nodeRepl.metadata, {
            activeCallTitle: nodeRepl.activeCallTitle,
          });
          return metadata === undefined ? {} : { metadata };
        })(),
      });
    }

    const codingThreads = sources.listCodingThreads?.(sessionId) ?? [];
    for (const input of codingThreads) {
      const normalized = normalizeCodingStatus(input);
      childNodes.push({
        id: `coding:${input.threadId}`,
        parentId: rootId,
        kind: "coding_thread",
        label: input.label ?? input.threadId,
        ownership: "background",
        state: normalized.state,
        ...(normalized.waitingReason === undefined
          ? {}
          : { waitingReason: normalized.waitingReason }),
        ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
        updatedAt: input.updatedAt,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      });
    }

    const routineRuns = sources.listRoutineRuns?.() ?? [];
    for (const input of routineRuns) {
      const normalized = normalizeRoutineState(input);
      childNodes.push({
        id: `routine:${input.runId}`,
        parentId: rootId,
        kind: "routine_run",
        label: input.title ?? input.runId,
        ownership: "background",
        state: normalized.state,
        ...(normalized.waitingReason === undefined
          ? {}
          : { waitingReason: normalized.waitingReason }),
        ...(input.startedAt === undefined
          ? input.dueAt === undefined
            ? {}
            : { startedAt: input.dueAt }
          : { startedAt: input.startedAt }),
        updatedAt: input.updatedAt,
        ...(() => {
          const metadata = withOptionalMetadata(input.metadata, { routineId: input.routineId });
          return metadata === undefined ? {} : { metadata };
        })(),
      });
    }

    const rootBlocked =
      approvals.length > 0 ||
      drafts.length > 0 ||
      childNodes.some(
        (node) =>
          node.ownership === "foreground" &&
          (node.kind === "approval" || node.kind === "draft" || node.state === "blocked"),
      );
    const rootRunning = childNodes.some(
      (node) =>
        node.kind !== "session" &&
        node.kind !== "approval" &&
        node.kind !== "draft" &&
        ACTIVE_STATES.has(node.state),
    );
    const rootState: WorkNodeState = rootBlocked ? "blocked" : rootRunning ? "running" : "idle";
    const rootWaitingReason = rootBlocked
      ? (foregroundInputs.find(({ waitingReason }) => waitingReason)?.waitingReason ??
        (approvals.length > 0
          ? "Waiting for owner approval"
          : drafts.length > 0
            ? "Waiting for owner review"
            : "Blocked"))
      : undefined;

    const rootUpdatedAt =
      childNodes
        .map((node) => node.updatedAt)
        .toSorted()
        .at(-1) ?? new Date(0).toISOString();
    const root: WorkGraphNode = {
      id: rootId,
      parentId: null,
      kind: "session",
      label: "Main session",
      ownership: "foreground",
      state: rootState,
      ...(rootWaitingReason === undefined ? {} : { waitingReason: rootWaitingReason }),
      updatedAt: rootUpdatedAt,
    };

    const allNodes = [root, ...childNodes];
    const byId = new Map(allNodes.map((node) => [node.id, node]));
    const childrenByParent = new Map<string, WorkGraphNode[]>();
    for (const node of allNodes) {
      if (node.parentId === null) continue;
      const siblings = childrenByParent.get(node.parentId);
      if (siblings) siblings.push(node);
      else childrenByParent.set(node.parentId, [node]);
    }
    for (const [parentId, siblings] of childrenByParent) {
      childrenByParent.set(
        parentId,
        siblings.toSorted(
          (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id.localeCompare(b.id),
        ),
      );
    }
    const ordered: WorkGraphNode[] = [];
    const visited = new Set<string>();
    const visit = (node: WorkGraphNode) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      ordered.push(node);
      for (const child of childrenByParent.get(node.id) ?? []) visit(child);
    };
    visit(root);
    for (const node of allNodes.toSorted((a, b) => a.id.localeCompare(b.id))) {
      if (!visited.has(node.id) && (!node.parentId || !byId.has(node.parentId))) visit(node);
    }

    const workNodes = ordered.filter((node) => node.kind !== "session");
    const summary: WorkGraphSummary = {
      totalNodes: ordered.length,
      activeCount: workNodes.filter((node) => node.state === "pending" || node.state === "running")
        .length,
      waitingCount: workNodes.filter((node) => node.state === "waiting" || node.state === "blocked")
        .length,
      backgroundCount: ordered.filter((node) => node.ownership === "background").length,
      foregroundTaskId: activeInputs[0]?.taskId ?? null,
    };

    return { threadGeneration, nodes: ordered, summary };
  }
}
