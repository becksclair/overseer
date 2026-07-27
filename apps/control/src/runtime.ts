import type { CommandEnvelope } from "@overseer/protocol";
import type {
  OpenCodeOperatorInterface,
  OperatorAction,
  OperatorEvent,
  OperatorResult,
} from "@overseer/opencode-operator";
import {
  Ledger,
  type DurableOperatorAction,
  type EventDraft,
  type TaskDispatch,
  type TaskDispatchState,
} from "./ledger.ts";
import { createControlService, type ControlServiceOptions } from "./service.ts";

type ActiveTask = TaskDispatch & { lastAssistantText?: string };

export type OperatorRuntimeOptions = Omit<
  ControlServiceOptions,
  "afterCommit" | "decide" | "ledger" | "onSession"
> & {
  ledger?: Ledger;
  operator: OpenCodeOperatorInterface;
};

function taskId(command: CommandEnvelope): string {
  return command.taskId ?? command.commandId;
}

function decision(
  command: CommandEnvelope,
  active: ActiveTask | undefined,
  operatorSettling: boolean,
): EventDraft[] {
  switch (command.type) {
    case "TaskSteer":
      if (active) throw new Error(`Operator is already handling task ${active.taskId}`);
      if (operatorSettling) throw new Error("Operator is still settling the previous task");
      return [
        {
          eventId: `accepted:${command.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: taskId(command),
          type: "TaskAccepted",
          payload: { title: command.payload.instruction.slice(0, 120) },
        },
      ];
    case "TaskCancel":
    case "ApprovalRespond":
    case "QuestionRespond":
      if (!active) throw new Error("No active operator task");
      if (active.sessionId !== command.sessionId)
        throw new Error(`Task ${active.taskId} belongs to another session`);
      if (active.taskId !== command.taskId)
        throw new Error(`Active task is ${active.taskId}, not ${command.taskId}`);
      return [];
    case "OperatorHandoff":
      return [
        {
          eventId: `handoff:${command.commandId}`,
          source: "system",
          ingestionPolicy: "eligible",
          type: "SessionOwnerChanged",
          payload: { owner: command.payload.owner },
        },
      ];
    case "SessionRelease":
      return [
        {
          eventId: `release:${command.commandId}`,
          source: "system",
          ingestionPolicy: "eligible",
          type: "SessionOwnerChanged",
          payload: { owner: "none" },
        },
      ];
    case "PairDevice":
    case "RevokeDevice":
    case "SessionStart":
    case "SessionResume":
      throw new Error(`${command.type} is not available in the desktop operator vertical`);
    default:
      return [];
  }
}

function controlAction(command: CommandEnvelope): OperatorAction | undefined {
  switch (command.type) {
    case "TaskCancel":
      return { kind: "abort", commandId: command.commandId };
    case "ApprovalRespond":
      return {
        kind: "permission",
        requestId: command.payload.approvalId,
        reply: command.payload.decision === "approve" ? "once" : "reject",
        commandId: command.commandId,
      };
    case "QuestionRespond":
      return {
        kind: "question",
        requestId: command.payload.questionId,
        answers: command.payload.answers,
        commandId: command.commandId,
      };
    default:
      return undefined;
  }
}

function promptAction(dispatch: TaskDispatch): OperatorAction {
  return {
    kind: "prompt",
    text: `${dispatch.instruction}\n\nOverseer correlation ID: ${dispatch.commandId}`,
    commandId: dispatch.commandId,
  };
}

function safeFailure(result: Exclude<OperatorResult, { kind: "accepted" }>): string {
  return result.kind === "indeterminate"
    ? "OpenCode dispatch is indeterminate and requires reconciliation"
    : "OpenCode rejected the operator dispatch";
}

function actionFromDurable(action: DurableOperatorAction): OperatorAction {
  if (action.kind === "abort") return { kind: "abort", commandId: action.commandId };
  if (!action.requestId) throw new Error(`Operator action ${action.commandId} has no request ID`);
  if (action.kind === "question_reply") {
    if (!action.answers) throw new Error(`Operator action ${action.commandId} has no answers`);
    return {
      kind: "question",
      requestId: action.requestId,
      answers: action.answers,
      commandId: action.commandId,
    };
  }
  return {
    kind: "permission",
    requestId: action.requestId,
    reply: action.kind === "permission_once" ? "once" : "reject",
    commandId: action.commandId,
  };
}

export async function createOperatorRuntime(options: OperatorRuntimeOptions) {
  const ownsLedger = options.ledger === undefined;
  const ledger = options.ledger ?? new Ledger(options.ledgerPath ?? ":memory:");
  let recovered: TaskDispatch[];
  let recoveredActions: DurableOperatorAction[];
  try {
    recovered = ledger.recoverTaskDispatches();
    recoveredActions = ledger.recoverOperatorActions();
    if (recovered.length > 1)
      throw new Error("Multiple nonterminal operator tasks violate the slot");
  } catch (error) {
    if (ownsLedger) ledger.close();
    throw error;
  }
  const recoveredTask = recovered[0];
  const recoveredAssistantEvent = recoveredTask
    ? ledger
        .replay(recoveredTask.sessionId, 0)
        .events.toReversed()
        .find(
          (event) => event.taskId === recoveredTask.taskId && event.type === "AssistantTurnFinal",
        )
    : undefined;
  const recoveredAssistantText =
    recoveredAssistantEvent?.type === "AssistantTurnFinal"
      ? recoveredAssistantEvent.payload.text
      : undefined;
  let active: ActiveTask | undefined = recoveredTask
    ? {
        ...recoveredTask,
        ...(recoveredAssistantText !== undefined
          ? { lastAssistantText: recoveredAssistantText }
          : {}),
      }
    : undefined;
  let operatorSettling = ledger.operatorSettling();
  const abortsInFlight = new Set<string>();
  const failuresDuringAbort = new Map<string, OperatorEvent>();
  const eventAbort = new AbortController();
  let operatorEvents: AsyncIterable<OperatorEvent>;
  try {
    operatorEvents = await options.operator.events(eventAbort.signal);
  } catch (error) {
    if (ownsLedger) ledger.close();
    throw error;
  }
  let service: ReturnType<typeof createControlService>;

  const append = (
    task: ActiveTask,
    event: EventDraft,
    terminalState?: Extract<TaskDispatchState, "completed" | "failed" | "cancelled">,
  ) => ledger.appendTaskEvent(task.commandId, event, terminalState, service.publish);

  const dispatchPending = async (pending: TaskDispatch) => {
    const claimed = ledger.claimTaskDispatch(pending.commandId);
    if (!claimed) return;
    active = claimed;
    let result: OperatorResult;
    try {
      result = await options.operator.dispatch(promptAction(claimed));
    } catch {
      result = {
        kind: "indeterminate",
        commandId: claimed.commandId,
        reason: "OpenCode dispatch threw after the attempt began",
      };
    }
    if (!active || active.commandId !== claimed.commandId) return;
    if (result.kind === "accepted") {
      active = ledger.transitionTaskDispatch(claimed.commandId, "dispatching", "active");
      return;
    }
    if (result.kind === "indeterminate") {
      active = ledger.transitionTaskDispatch(
        claimed.commandId,
        "dispatching",
        "indeterminate",
        safeFailure(result),
      );
      append(active, {
        eventId: `dispatch-indeterminate:${claimed.commandId}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        payload: { message: safeFailure(result) },
      });
      return;
    }
    append(
      claimed,
      {
        eventId: `dispatch-failed:${claimed.commandId}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskFailed",
        payload: { code: "operator_rejected", message: safeFailure(result), retryable: false },
      },
      "failed",
    );
    active = undefined;
  };

  const dispatchControl = async (pending: DurableOperatorAction) => {
    const claimed = ledger.claimOperatorAction(pending.commandId);
    if (!claimed) return;
    const task = active;
    if (!task || task.sessionId !== claimed.sessionId || task.taskId !== claimed.taskId) {
      ledger.transitionOperatorAction(
        claimed.commandId,
        "dispatching",
        "failed",
        "Active task no longer matches operator action",
      );
      return;
    }
    let result: OperatorResult;
    if (claimed.kind === "abort") abortsInFlight.add(task.taskId);
    try {
      result = await options.operator.dispatch(actionFromDurable(claimed));
    } catch {
      result = {
        kind: "indeterminate",
        commandId: claimed.commandId,
        reason: "OpenCode control dispatch threw",
      };
    }
    if (claimed.kind === "abort") abortsInFlight.delete(task.taskId);
    if (!active || active.commandId !== task.commandId) return;
    if (result.kind === "indeterminate") {
      ledger.transitionOperatorAction(
        claimed.commandId,
        "dispatching",
        "indeterminate",
        safeFailure(result),
      );
      append(task, {
        eventId: `control-indeterminate:${claimed.commandId}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        payload: { message: safeFailure(result) },
      });
      return;
    }
    if (result.kind === "rejected") {
      ledger.transitionOperatorAction(
        claimed.commandId,
        "dispatching",
        "failed",
        safeFailure(result),
      );
      append(task, {
        eventId: `control-failed:${claimed.commandId}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        payload: { message: safeFailure(result) },
      });
      const deferredFailure = failuresDuringAbort.get(task.taskId);
      failuresDuringAbort.delete(task.taskId);
      if (deferredFailure) handleOperatorEvent(deferredFailure);
      return;
    }
    if (claimed.kind === "abort") {
      failuresDuringAbort.delete(task.taskId);
      ledger.setOperatorSettling(true);
      operatorSettling = true;
      append(
        task,
        {
          eventId: `cancelled:${claimed.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCancelled",
          payload: {},
        },
        "cancelled",
      );
      active = undefined;
    } else {
      ledger.transitionOperatorAction(claimed.commandId, "dispatching", "completed");
    }
  };

  try {
    service = createControlService({
      ...options,
      ledger,
      decide: (command) => decision(command, active, operatorSettling),
      afterCommit: async (command, commit) => {
        if (commit.duplicate) return;
        if (command.type === "TaskSteer") {
          const pending = ledger
            .recoverTaskDispatches()
            .find((dispatch) => dispatch.commandId === command.commandId);
          if (!pending) throw new Error(`Missing task dispatch ${command.commandId}`);
          await dispatchPending(pending);
          return;
        }
        const action = controlAction(command);
        if (!action) return;
        if (action.kind === "prompt") throw new Error("Unexpected prompt control action");
        const pending = ledger.pendingOperatorAction(command.commandId);
        if (!pending) throw new Error(`Missing operator action ${command.commandId}`);
        await dispatchControl(pending);
      },
    });
  } catch (error) {
    eventAbort.abort();
    if (ownsLedger) ledger.close();
    throw error;
  }

  function handleOperatorEvent(event: OperatorEvent) {
    const task = active;
    if (!task) {
      if (event.kind === "completed" || event.kind === "cancelled") {
        ledger.setOperatorSettling(false);
        operatorSettling = false;
      }
      return;
    }
    if (task.state === "indeterminate") return;
    const base = {
      eventId: `opencode:${event.eventId}:${event.kind}`,
      source: "operator" as const,
      ingestionPolicy: "eligible" as const,
    };
    switch (event.kind) {
      case "progress":
        append(task, { ...base, type: "TaskProgress", payload: { message: event.text } });
        break;
      case "question":
        append(task, {
          ...base,
          type: "TaskQuestion",
          payload: {
            questionId: event.requestId,
            prompt: event.prompt,
            questions: event.questions,
          },
        });
        break;
      case "approval":
        append(task, {
          ...base,
          type: "TaskApprovalRequired",
          payload: {
            approvalId: event.requestId,
            prompt: event.prompt,
            choices: ["approve", "deny"],
          },
        });
        break;
      case "assistant-text":
        task.lastAssistantText = event.text;
        append(task, {
          ...base,
          type: "AssistantTurnFinal",
          taskId: undefined,
          payload: { turnId: event.messageID, text: event.text },
        });
        break;
      case "completed":
        if (task.lastAssistantText === undefined) return;
        append(
          task,
          {
            ...base,
            type: "TaskCompleted",
            payload: { summary: task.lastAssistantText },
          },
          "completed",
        );
        active = undefined;
        ledger.setOperatorSettling(false);
        operatorSettling = false;
        break;
      case "failed":
        if (abortsInFlight.has(task.taskId)) {
          failuresDuringAbort.set(task.taskId, event);
          return;
        }
        ledger.setOperatorSettling(true);
        operatorSettling = true;
        append(
          task,
          {
            ...base,
            type: "TaskFailed",
            payload: {
              code: "operator_failed",
              message: "OpenCode operator failed",
              retryable: false,
            },
          },
          "failed",
        );
        active = undefined;
        break;
      case "cancelled":
        append(task, { ...base, type: "TaskCancelled", payload: {} }, "cancelled");
        active = undefined;
        ledger.setOperatorSettling(false);
        operatorSettling = false;
        break;
    }
  }

  const eventTask = (async () => {
    try {
      for await (const event of operatorEvents) {
        handleOperatorEvent(event);
      }
    } catch (error) {
      if (!eventAbort.signal.aborted) options.onError?.(error);
    }
  })();

  if (active?.state === "pending") void dispatchPending(active);
  for (const action of recoveredActions) {
    if (action.state === "pending") void dispatchControl(action);
  }

  return {
    ...service,
    async close() {
      eventAbort.abort();
      await eventTask;
      await service.close();
      if (ownsLedger) ledger.close();
    },
  };
}
