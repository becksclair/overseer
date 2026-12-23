import type { DisplayAsset, EventEnvelope, VoiceProvider, SessionOwner } from "@overseer/protocol";

export type Turn = {
  id: string;
  role: "user" | "assistant";
  text: string;
  sequence: number;
  assets?: DisplayAsset[];
};

export type TaskState = {
  id: string;
  status: "accepted" | "active" | "waiting" | "completed" | "failed" | "cancelled";
  title?: string;
  progress: string[];
  question?: { id: string; prompt: string };
  approval?: { id: string; prompt: string; choices?: string[] };
  artifacts: Array<{ id: string; kind: string; uri: string; title?: string }>;
  outcome?: string;
};

export type SessionState = {
  sessionId: string;
  provider: VoiceProvider;
  connectionEpoch: number;
  lastSequence: number;
  owner: SessionOwner;
  status: "idle" | "ready" | "error" | "deleted";
  turns: Turn[];
  tasks: Record<string, TaskState>;
  lastError?: { code: string; message: string; retryable: boolean };
  deletedAt?: string;
};

export function initialSessionState(sessionId: string, provider: VoiceProvider): SessionState {
  return {
    sessionId,
    provider,
    connectionEpoch: 0,
    lastSequence: 0,
    owner: "none",
    status: "idle",
    turns: [],
    tasks: {},
  };
}

function taskFor(state: SessionState, event: EventEnvelope): TaskState {
  if (event.taskId === undefined) throw new Error(`${event.type} is missing taskId`);
  const existing = state.tasks[event.taskId];
  if (existing !== undefined) {
    if (event.type === "TaskAccepted") {
      throw new Error(`TaskAccepted cannot replace existing task ${event.taskId}`);
    }
    return existing;
  }
  if (event.type !== "TaskAccepted")
    throw new Error(`${event.type} references unknown task ${event.taskId}`);
  return { id: event.taskId, status: "accepted", progress: [], artifacts: [] };
}

function mutableTaskFor(state: SessionState, event: EventEnvelope): TaskState {
  const task = taskFor(state, event);
  if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
    throw new Error(`${event.type} cannot mutate terminal task ${task.id}`);
  }
  return task;
}

export function reduceSession(state: SessionState, event: EventEnvelope): SessionState {
  if (event.sessionId !== state.sessionId)
    throw new Error(`Event belongs to session ${event.sessionId}`);
  if (event.provider !== state.provider)
    throw new Error(`Provider changed from ${state.provider} to ${event.provider}`);
  if (event.sequence <= state.lastSequence) return state;
  if (event.sequence !== state.lastSequence + 1) {
    throw new Error(`Sequence gap: expected ${state.lastSequence + 1}, received ${event.sequence}`);
  }
  if (event.connectionEpoch < state.connectionEpoch) {
    throw new Error(
      `Stale connection epoch ${event.connectionEpoch}; current epoch is ${state.connectionEpoch}`,
    );
  }

  const next: SessionState = {
    ...state,
    connectionEpoch: event.connectionEpoch,
    lastSequence: event.sequence,
    turns: [...state.turns],
    tasks: { ...state.tasks },
  };

  switch (event.type) {
    case "SessionReady":
      next.owner = event.payload.owner;
      next.status = "ready";
      next.lastError = undefined;
      return next;
    case "SessionOwnerChanged":
      next.owner = event.payload.owner;
      return next;
    case "VoiceStandbyChanged":
    case "VoiceAnalysisModeChanged":
      // Advance the replay cursor, but live runtime state drives the UI indicator.
      return next;
    case "UserTurnFinal":
    case "AssistantTurnFinal":
      if (event.type === "AssistantTurnFinal" && event.payload.displayed) return next;
      next.turns.push({
        id: event.payload.turnId,
        role: event.type === "UserTurnFinal" ? "user" : "assistant",
        text: event.payload.text,
        sequence: event.sequence,
      });
      return next;
    case "TaskDisplay":
      next.turns.push({
        id: event.eventId,
        role: "assistant",
        text: event.payload.text,
        assets: event.payload.assets,
        sequence: event.sequence,
      });
      return next;
    case "TaskAccepted": {
      const task = taskFor(next, event);
      next.tasks[task.id] = { ...task, title: event.payload.title };
      return next;
    }
    case "TaskProgress": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = {
        ...task,
        status: "active",
        progress: [...task.progress, event.payload.message],
      };
      return next;
    }
    case "TaskQuestion": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = {
        ...task,
        status: "waiting",
        question: { id: event.payload.questionId, prompt: event.payload.prompt },
      };
      return next;
    }
    case "TaskApprovalRequired": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = {
        ...task,
        status: "waiting",
        approval: {
          id: event.payload.approvalId,
          prompt: event.payload.prompt,
          choices: event.payload.choices,
        },
      };
      return next;
    }
    case "TaskArtifact": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = {
        ...task,
        artifacts: [
          ...task.artifacts,
          {
            id: event.payload.artifactId,
            kind: event.payload.kind,
            uri: event.payload.uri,
            title: event.payload.title,
          },
        ],
      };
      return next;
    }
    case "TaskCompleted": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = { ...task, status: "completed", outcome: event.payload.summary };
      return next;
    }
    case "TaskFailed": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = { ...task, status: "failed", outcome: event.payload.message };
      return next;
    }
    case "TaskCancelled": {
      const task = mutableTaskFor(next, event);
      next.tasks[task.id] = { ...task, status: "cancelled", outcome: event.payload.reason };
      return next;
    }
    case "HistoryDeleted":
      if (event.payload.scope === "session" && event.payload.targetSessionId !== state.sessionId) {
        throw new Error(`Deletion targets session ${event.payload.targetSessionId}`);
      }
      next.turns = [];
      next.tasks = {};
      next.status = "deleted";
      next.deletedAt = event.createdAt;
      return next;
    case "SessionError":
      next.status = "error";
      next.lastError = event.payload;
      return next;
  }
}

export function replaySession(
  sessionId: string,
  provider: VoiceProvider,
  events: readonly EventEnvelope[],
): SessionState {
  return events.reduce(reduceSession, initialSessionState(sessionId, provider));
}
