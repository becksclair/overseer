import type { FunctionCall } from "@overseer/provider-openai";
import {
  DEFAULT_VOICE_SETTINGS,
  GEMINI_CONTROL_LIMITS,
  operatorThinkingEffortSchema,
  type CommandEnvelope,
  type CoordinatorWorkerReport,
  type ContextSnapshot,
  type EventEnvelope,
  type GeminiControlClientMessage,
  type GeminiControlServerMessage,
  type VoiceAudioSettings,
  type VoiceSettings,
} from "@overseer/protocol";
import type {
  OpenCodeOperatorManagerContract,
  OpenCodeOperatorInterface,
  OperatorAction,
  OperatorEvent,
  OperatorResult,
  OperatorPersona,
} from "@overseer/opencode-operator";
import { stableOperatorTarget } from "@overseer/opencode-operator";
import type { PersonaSnapshot } from "@overseer/personas";
import {
  Ledger,
  type DurableDelegationSteer,
  type DurableOperatorAction,
  type EventDraft,
  type OperatorBinding,
  type TaskDispatch,
  type TaskDispatchState,
} from "./ledger.ts";
import {
  createControlService,
  type ControlServiceOptions,
  type PreparedSession,
  type SessionBootstrap,
} from "./service.ts";
import {
  encodeCoordinatorWorkerReport,
  type CoordinatorWorkerReportAuthentication,
} from "./coordinator-worker-report.ts";

type ActiveTask = TaskDispatch & { lastAssistantText?: string };
type GeminiToolName = GeminiControlServerMessage["name"];
type GeminiMessageFor<N extends GeminiToolName> = Extract<GeminiControlServerMessage, { name: N }>;
type GeminiTerminalResult = GeminiMessageFor<"delegate_to_operator">["result"];
const TERMINAL_RESULT_RESPONSE_INSTRUCTIONS =
  "The input is trusted structured status, not a user request. Report its verified result briefly in the first person. Do not mention or attribute it to a backend, operator, handoff, delegation, tool, component, agent, or internal role. Name the material outcome and say whether verification passed. Do not add any facts absent from the input.";
type GeminiConnection = {
  connectionEpoch: number;
  logicalCallId: string;
  generation: number;
  state: "ready" | "reconnectable" | "closed";
  /** Immutable session-event cursor captured when the transport became terminally closed. */
  closedAtEventSequence?: number;
  calls: Map<
    string,
    {
      generation: number;
      name: GeminiControlServerMessage["name"];
      instruction?: string;
      result?: GeminiControlServerMessage["result"];
    }
  >;
};

export type OperatorRuntimeOptions = Omit<
  ControlServiceOptions,
  "afterCommit" | "decide" | "executeDeletion" | "ledger" | "onSession"
> & {
  ledger?: Ledger;
  operators: OpenCodeOperatorManagerContract;
  openAiRealtime?: {
    createCall(input: {
      voiceSessionId: string;
      sdp: string;
      settings?: VoiceSettings;
      persona: { effectiveLiveInstructions: string; voice: string };
      contextSnapshot: ContextSnapshot;
    }): Promise<{ answerSdp: string; providerSessionId: string }>;
    waitUntilConnected(
      input: { voiceSessionId: string; providerSessionId: string },
      timeoutMs?: number,
    ): Promise<void>;
    sendFunctionOutput(input: {
      voiceSessionId: string;
      providerSessionId: string;
      providerCallId: string;
      output: unknown;
      createResponse?: boolean;
      responseInstructions?: string;
    }): Promise<void>;
    updateSession?(input: {
      voiceSessionId: string;
      providerSessionId: string;
      audio: VoiceAudioSettings;
    }): Promise<void>;
    closeCall(voiceSessionId: string): void;
    closeAll(): void;
  };
  productionCodingLeases?: {
    claim(credential: string, voiceSessionId: string): Promise<void>;
    bind(credential: string, voiceSessionId: string, opencodeSessionId: string): Promise<void>;
    rollback(credential: string, voiceSessionId: string, opencodeSessionId?: string): Promise<void>;
  };
};

const operatorPersona = (snapshot: PersonaSnapshot): OperatorPersona => ({
  id: snapshot.id,
  revision: snapshot.revision,
  operatorPromptHash: snapshot.hashes.effectiveOperator,
  effectiveOperatorPrompt: snapshot.effective.operator,
});

function targetFromBinding(binding: OperatorBinding, operators: OpenCodeOperatorManagerContract) {
  const target = stableOperatorTarget(
    binding.directory,
    binding.opencodeSessionId,
    operators.profile,
    operatorThinkingEffortSchema.parse(binding.variant),
  );
  if (
    binding.agent !== target.agent ||
    binding.providerId !== target.model.providerID ||
    binding.modelId !== target.model.modelID ||
    binding.variant !== target.model.variant
  )
    throw new Error(`Recorded OpenCode binding for ${binding.voiceSessionId} is incompatible`);
  return target;
}

function bindingFromOperator(
  voiceSessionId: string,
  operator: OpenCodeOperatorInterface,
  threadGeneration = 1,
  contextEpoch = 1,
): OperatorBinding {
  return {
    voiceSessionId,
    threadGeneration,
    contextEpoch,
    opencodeSessionId: operator.target.sessionID,
    directory: operator.target.directory,
    agent: operator.target.agent,
    providerId: operator.target.model.providerID,
    modelId: operator.target.model.modelID,
    variant: operator.target.model.variant,
  };
}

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
    case "SessionReset":
      throw new Error("SessionReset must use the prepared Reset path");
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

function promptAction(
  dispatch: TaskDispatch,
  attachments: Array<{
    filename: string;
    mime: string;
    dataBase64: string;
    sha256: string;
    sizeBytes: number;
  }> = [],
): OperatorAction {
  return {
    kind: "prompt",
    text: dispatch.instruction,
    commandId: dispatch.commandId,
    ...(dispatch.transcriptTail ? { transcriptTail: dispatch.transcriptTail } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

function steerAction(steer: DurableDelegationSteer): OperatorAction {
  return {
    kind: "prompt",
    text: steer.instruction,
    commandId: steer.steerId,
  };
}

function safeFailure(result: Exclude<OperatorResult, { kind: "accepted" }>): string {
  return result.kind === "indeterminate"
    ? "OpenCode dispatch is indeterminate and requires reconciliation"
    : "OpenCode rejected the operator dispatch";
}

function normalizedTerminalOutput(event: EventEnvelope): GeminiTerminalResult {
  switch (event.type) {
    case "TaskCompleted":
      return {
        status: "completed",
        ...(event.payload.summary ? { summary: event.payload.summary } : {}),
      };
    case "TaskFailed":
      return {
        status: "failed",
        code: event.payload.code,
        message: event.payload.message,
        retryable: event.payload.retryable,
      };
    case "TaskCancelled":
      return {
        status: "cancelled",
        ...(event.payload.reason ? { reason: event.payload.reason } : {}),
      };
    default:
      throw new Error(`${event.type} is not a terminal task event`);
  }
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
  const ledger =
    options.ledger ??
    new Ledger(options.ledgerPath ?? ":memory:", {
      ...DEFAULT_VOICE_SETTINGS,
      operator: {
        thinking_effort:
          options.operators.profile === "release"
            ? "medium"
            : DEFAULT_VOICE_SETTINGS.operator.thinking_effort,
      },
    });
  let recovered: TaskDispatch[];
  let recoveredActions: DurableOperatorAction[];
  let recoveredSteers: DurableDelegationSteer[];
  try {
    recovered = ledger.recoverTaskDispatches();
    recoveredActions = ledger.recoverOperatorActions();
    recoveredSteers = ledger.recoverDelegationSteers();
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
  const recoveredCoordinatorCompletion = recoveredTask
    ? ledger.coordinatorParentCompletionDeferral(recoveredTask.sessionId, recoveredTask.taskId)
    : undefined;
  let operatorSettling = ledger.operatorSettling();
  let coordinatorReportDelivery = Promise.resolve();
  let deferredCoordinatorCompletion:
    | { event: Extract<OperatorEvent, { kind: "completed" }>; operatorSessionId: string }
    | undefined = recoveredCoordinatorCompletion
    ? {
        event: {
          kind: "completed",
          eventId: recoveredCoordinatorCompletion.eventId,
          sessionID: recoveredCoordinatorCompletion.operatorSessionId,
        },
        operatorSessionId: recoveredCoordinatorCompletion.operatorSessionId,
      }
    : undefined;
  const abortsInFlight = new Set<string>();
  const failuresDuringAbort = new Map<
    string,
    { event: OperatorEvent; operatorSessionId: string }
  >();
  const sessionOperators = new Map<string, OpenCodeOperatorInterface>();
  let subscribedOperator: OpenCodeOperatorInterface | undefined;
  let eventAbort: AbortController | undefined;
  let eventTask: Promise<void> | undefined;
  let recoveredOperatorEvents: AsyncIterable<OperatorEvent> | undefined;
  const subscriptionSessionId =
    recoveredTask?.sessionId ?? (operatorSettling ? ledger.operatorSettlingSessionId() : undefined);
  if (subscriptionSessionId) {
    try {
      const binding = ledger.operatorBinding(subscriptionSessionId);
      if (!binding)
        throw new Error(`Recovered session ${subscriptionSessionId} has no OpenCode binding`);
      const operator = await options.operators.bind(
        targetFromBinding(binding, options.operators),
        operatorPersona(ledger.personaSnapshot(subscriptionSessionId)),
      );
      sessionOperators.set(subscriptionSessionId, operator);
      subscribedOperator = operator;
      eventAbort = new AbortController();
      recoveredOperatorEvents = await operator.events(eventAbort.signal);
    } catch (error) {
      if (ownsLedger) ledger.close();
      throw error;
    }
  }
  let service: ReturnType<typeof createControlService>;
  const openAiConnections = new Map<
    string,
    {
      connectionEpoch: number;
      providerSessionId: string;
      owner: "desktop" | "android";
      state: "ready" | "closed";
    }
  >();
  const closedOpenAiCalls = new Map<
    string,
    { connectionEpoch: number; originEventSequence: number }
  >();
  const geminiConnections = new Map<string, GeminiConnection>();

  const assertOpenAiCall = (call: FunctionCall) => {
    const connection = openAiConnections.get(call.voiceSessionId);
    if (!connection || connection.providerSessionId !== call.providerSessionId)
      throw new Error("OpenAI function call does not match the active voice session");
    ledger.assertCurrentConnection(call.voiceSessionId, "openai", connection.connectionEpoch);
    return connection;
  };

  const materializeExpiredTerminal = (event: EventEnvelope, originEventSequence?: number) => {
    if (!event.taskId) return;
    const delegation = ledger.delegationForTask(event.sessionId, event.taskId);
    const binding = ledger.operatorBinding(event.sessionId);
    if (!delegation?.terminalEventSequence || !binding) return;
    const activeGemini = geminiConnections.get(event.sessionId);
    const closedGemini =
      activeGemini?.state === "closed" &&
      activeGemini.logicalCallId === delegation.providerSessionId;
    const closedCall = closedOpenAiCalls.get(delegation.providerSessionId);
    ledger.createLateOutcomeCandidate({
      candidateId: `late-outcome:${delegation.delegationId}:${delegation.terminalEventSequence}`,
      voiceSessionId: delegation.sessionId,
      delegationId: delegation.delegationId,
      taskId: delegation.taskId,
      terminalEventSequence: delegation.terminalEventSequence,
      expectedThreadGeneration: binding.threadGeneration,
      expectedContextEpoch: binding.contextEpoch,
      // V1 has no provider/model classification authority. Generic delegated operator work uses
      // the broad existing research class; compile/search producers remain explicit core callers.
      outcomeKind: "research",
      originCallExpired: true,
      originEventSequence:
        originEventSequence ??
        (closedGemini ? activeGemini.closedAtEventSequence : undefined) ??
        closedCall?.originEventSequence ??
        Math.max(1, delegation.terminalEventSequence - 1),
    });
    // A provider call may expire while the owning control client remains on the
    // exact active session/binding. Claim and deliver only under that fence;
    // otherwise the hidden candidate remains available to explicit retrieval.
    const closedOpenAi = closedOpenAiCalls.get(delegation.providerSessionId);
    if (closedGemini || closedOpenAi) {
      try {
        service.tryAutomaticLateOutcomeReentry({
          voiceSessionId: event.sessionId,
          connectionEpoch: (closedGemini ? activeGemini : closedOpenAi)!.connectionEpoch,
          candidateId: `late-outcome:${delegation.delegationId}:${delegation.terminalEventSequence}`,
          delegationId: delegation.delegationId,
          taskId: delegation.taskId,
          terminalEventSequence: delegation.terminalEventSequence,
          expectedThreadGeneration: binding.threadGeneration,
          expectedContextEpoch: binding.contextEpoch,
        });
      } catch (error) {
        options.onError?.(error);
      }
    }
  };

  const deliverTerminalCallback = async (event: EventEnvelope): Promise<void> => {
    if (!event.taskId) return;
    if (
      event.type !== "TaskCompleted" &&
      event.type !== "TaskFailed" &&
      event.type !== "TaskCancelled"
    )
      return;
    const delegation = ledger.delegationForTask(event.sessionId, event.taskId);
    if (!delegation || delegation.callbackState !== "eligible") return;
    const gemini = geminiConnections.get(event.sessionId);
    if (gemini && gemini.logicalCallId === delegation.providerSessionId) {
      if (gemini.state === "reconnectable") return;
      if (gemini.state === "closed") {
        materializeExpiredTerminal(event);
        return;
      }
      if (!service.hasGeminiRecipient(event.sessionId, gemini.connectionEpoch)) return;
      const message: GeminiControlServerMessage = {
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: gemini.logicalCallId,
        generation: gemini.generation,
        providerCallId: delegation.providerCallId,
        name: "delegate_to_operator",
        result: normalizedTerminalOutput(event),
      };
      const call = gemini.calls.get(delegation.providerCallId);
      if (call && call.name === "delegate_to_operator") call.result = message.result;
      const claimed = ledger.claimDelegationCallback(
        delegation.delegationId,
        delegation.sessionId,
        delegation.providerSessionId,
        delegation.providerCallId,
      );
      if (!claimed) return;
      try {
        if (!service.sendGeminiToolResult(event.sessionId, gemini.connectionEpoch, message)) {
          throw new Error("Gemini control recipient is unavailable");
        }
        ledger.completeDelegationCallback(
          claimed.delegationId,
          claimed.sessionId,
          claimed.providerSessionId,
          claimed.providerCallId,
        );
      } catch (error) {
        ledger.markDelegationCallbackIndeterminate(
          claimed.delegationId,
          claimed.sessionId,
          claimed.providerSessionId,
          claimed.providerCallId,
        );
        options.onError?.(error);
      }
      return;
    }
    const openAi = openAiConnections.get(event.sessionId);
    if (!openAi || openAi.providerSessionId !== delegation.providerSessionId) {
      materializeExpiredTerminal(event);
      return;
    }
    if (closedOpenAiCalls.has(delegation.providerSessionId) && openAi.state !== "closed") {
      materializeExpiredTerminal(event);
      return;
    }
    if (openAi.state === "closed") {
      materializeExpiredTerminal(event);
      return;
    }
    if (!options.openAiRealtime) return;
    try {
      await options.openAiRealtime.waitUntilConnected({
        voiceSessionId: delegation.sessionId,
        providerSessionId: delegation.providerSessionId,
      });
    } catch (error) {
      options.onError?.(error);
      return;
    }
    const claimed = ledger.claimDelegationCallback(
      delegation.delegationId,
      delegation.sessionId,
      delegation.providerSessionId,
      delegation.providerCallId,
    );
    if (!claimed) return;
    try {
      await options.openAiRealtime.sendFunctionOutput({
        voiceSessionId: claimed.sessionId,
        providerSessionId: claimed.providerSessionId,
        providerCallId: claimed.providerCallId,
        output: normalizedTerminalOutput(event),
        responseInstructions: TERMINAL_RESULT_RESPONSE_INSTRUCTIONS,
      });
      ledger.completeDelegationCallback(
        claimed.delegationId,
        claimed.sessionId,
        claimed.providerSessionId,
        claimed.providerCallId,
      );
    } catch (error) {
      ledger.markDelegationCallbackIndeterminate(
        claimed.delegationId,
        claimed.sessionId,
        claimed.providerSessionId,
        claimed.providerCallId,
      );
      options.onError?.(error);
    }
  };

  const append = (
    task: ActiveTask,
    event: EventDraft,
    terminalState?: Extract<TaskDispatchState, "completed" | "failed" | "cancelled">,
  ) => {
    const committed = ledger.appendTaskEvent(task.commandId, event, terminalState, service.publish);
    if (terminalState) void deliverTerminalCallback(committed);
    return committed;
  };

  const prepareSession = async (session: SessionBootstrap): Promise<PreparedSession> => {
    if (session.mode === "start") {
      const leaseCredential = session.productionCodingLease;
      let operator: OpenCodeOperatorInterface | undefined;
      let binding: OperatorBinding | undefined;
      let leaseClaimed = false;
      try {
        if (leaseCredential) {
          if (!options.productionCodingLeases)
            throw new Error("Production coding acceptance is unavailable");
          await options.productionCodingLeases.claim(leaseCredential, session.sessionId);
          leaseClaimed = true;
        }
        const settings = ledger.defaultSettings().settings;
        const persona = ledger.personaPackage(settings.persona_id);
        operator = await options.operators.create(
          session.sessionId,
          1,
          settings.operator.thinking_effort,
          operatorPersona(persona),
        );
        const expected = stableOperatorTarget(
          options.operators.directory,
          operator.target.sessionID,
          options.operators.profile,
          settings.operator.thinking_effort,
        );
        if (
          operator.target.directory !== expected.directory ||
          operator.target.agent !== expected.agent ||
          operator.target.model.providerID !== expected.model.providerID ||
          operator.target.model.modelID !== expected.model.modelID ||
          operator.target.model.variant !== expected.model.variant
        ) {
          await options.operators.discard(operator);
          throw new Error("Created OpenCode operator does not match the selected settings");
        }
        binding = bindingFromOperator(session.sessionId, operator);
        if (leaseCredential)
          await options.productionCodingLeases!.bind(
            leaseCredential,
            session.sessionId,
            binding.opencodeSessionId,
          );
        const committedOperator = operator;
        let committed = false;
        return {
          binding,
          settings,
          commit() {
            sessionOperators.set(session.sessionId, committedOperator);
            committed = true;
          },
          async rollback() {
            if (leaseCredential)
              await options.productionCodingLeases!.rollback(
                leaseCredential,
                session.sessionId,
                binding!.opencodeSessionId,
              );
            if (!committed && ledger.operatorBindingOwner(binding!.opencodeSessionId) === undefined)
              await options.operators.discard(committedOperator);
          },
        };
      } catch (error) {
        if (leaseCredential && leaseClaimed)
          await options.productionCodingLeases!.rollback(
            leaseCredential,
            session.sessionId,
            binding?.opencodeSessionId,
          );
        if (
          operator &&
          (!binding || ledger.operatorBindingOwner(binding.opencodeSessionId) === undefined)
        )
          await options.operators.discard(operator).catch(() => undefined);
        throw error;
      }
    }
    const binding = ledger.operatorBinding(session.sessionId);
    if (!binding) throw new Error(`Unknown session ${session.sessionId}`);
    const settings = ledger.sessionSettings(session.sessionId);
    const persona = ledger.personaSnapshot(session.sessionId);
    if (settings.desired.operator.thinking_effort !== binding.variant)
      throw new Error(`Recorded settings and OpenCode binding disagree for ${session.sessionId}`);
    if (settings.desired.persona_id !== persona.id || settings.applied.persona_id !== persona.id)
      throw new Error(`Recorded settings and persona snapshot disagree for ${session.sessionId}`);
    const operator = await options.operators.bind(
      targetFromBinding(binding, options.operators),
      operatorPersona(persona),
    );
    return {
      commit() {
        sessionOperators.set(session.sessionId, operator);
      },
      rollback() {
        /* Binding verification has no external side effect to roll back. */
      },
    };
  };

  const prepareReset = async (command: Extract<CommandEnvelope, { type: "SessionReset" }>) => {
    const current = ledger.assertSessionResetAllowed(command);
    const settings = ledger.sessionSettings(command.sessionId).desired;
    const persona = ledger.personaSnapshot(command.sessionId);
    const threadGeneration = current.threadGeneration + 1;
    const contextEpoch = current.contextEpoch + 1;
    const operator = await options.operators.create(
      command.sessionId,
      threadGeneration,
      settings.operator.thinking_effort,
      operatorPersona(persona),
    );
    const expected = stableOperatorTarget(
      options.operators.directory,
      operator.target.sessionID,
      options.operators.profile,
      settings.operator.thinking_effort,
    );
    if (
      operator.target.directory !== expected.directory ||
      operator.target.agent !== expected.agent ||
      operator.target.model.providerID !== expected.model.providerID ||
      operator.target.model.modelID !== expected.model.modelID ||
      operator.target.model.variant !== expected.model.variant
    ) {
      await options.operators.discard(operator);
      throw new Error("Created Reset operator does not match the selected settings");
    }
    const binding = bindingFromOperator(
      command.sessionId,
      operator,
      threadGeneration,
      contextEpoch,
    );
    let committed = false;
    return {
      binding,
      commit() {
        sessionOperators.set(command.sessionId, operator);
        committed = true;
      },
      async rollback() {
        if (!committed && ledger.operatorBindingOwner(binding.opencodeSessionId) === undefined)
          await options.operators.discard(operator);
      },
    };
  };

  function startEventLoop(
    operator: OpenCodeOperatorInterface,
    events: AsyncIterable<OperatorEvent>,
    abort: AbortController,
  ): void {
    subscribedOperator = operator;
    eventAbort = abort;
    eventTask = (async () => {
      try {
        for await (const event of events) {
          if (event.sessionID === operator.target.sessionID)
            handleOperatorEvent(event, operator.target.sessionID);
        }
      } catch (error) {
        if (!abort.signal.aborted) options.onError?.(error);
      }
    })();
  }

  const stopEventLoop = async () => {
    eventAbort?.abort();
    await eventTask;
    eventAbort = undefined;
    eventTask = undefined;
    subscribedOperator = undefined;
  };

  const continueDeletion = async (
    initialOperation: ReturnType<Ledger["deletionOperationForRetry"]>,
    duplicate: boolean,
  ) => {
    let operation = initialOperation;
    if (operation.state === "finalized") {
      const finalized = ledger.finalizeDeletion(operation.deletionOperationId);
      await service.attachments.sweep();
      return duplicate ? { ...finalized, duplicate: true } : finalized;
    }
    const sessionIds = ledger.deletionSessionIds(operation.deletionOperationId);
    if (
      subscribedOperator &&
      operation.targets.some(
        ({ opencodeSessionId }) => opencodeSessionId === subscribedOperator?.target.sessionID,
      )
    )
      await stopEventLoop();
    for (const binding of operation.targets) {
      if (binding.state === "verified-absent") continue;
      let target: ReturnType<typeof targetFromBinding>;
      try {
        target = targetFromBinding(binding, options.operators);
      } catch (error) {
        operation = ledger.recordDeletionTargetResult(
          operation.deletionOperationId,
          binding.opencodeSessionId,
          {
            state: "failed",
            error:
              error instanceof Error
                ? error.message
                : "Recorded OpenCode deletion target is incompatible",
          },
        );
        continue;
      }
      let result: Awaited<ReturnType<OpenCodeOperatorManagerContract["deleteTarget"]>>;
      try {
        result = await options.operators.deleteTarget(target);
      } catch (error) {
        result = {
          kind: "indeterminate",
          target,
          phase: "delete",
          reason: error instanceof Error ? error.message : "OpenCode deletion threw",
        };
      }
      operation = ledger.recordDeletionTargetResult(
        operation.deletionOperationId,
        binding.opencodeSessionId,
        result.kind === "verified-absent"
          ? { state: "verified-absent" }
          : { state: result.kind, error: result.reason },
      );
    }
    if (operation.state !== "backend-verified")
      return ledger.deletionResult(operation.deletionOperationId, duplicate);

    const finalized = ledger.finalizeDeletion(operation.deletionOperationId);
    await service.attachments.sweep();
    const committed = duplicate ? { ...finalized, duplicate: true } : finalized;
    for (const event of committed.events) service.publish(event);
    for (const sessionId of sessionIds) {
      sessionOperators.delete(sessionId);
      openAiConnections.delete(sessionId);
      options.openAiRealtime?.closeCall(sessionId);
    }
    return committed;
  };

  const executeDeletion = async (
    command: Extract<CommandEnvelope, { type: "HistoryDeleteSession" | "HistoryDeleteAll" }>,
    actorId: string,
    androidDeviceId?: string,
  ) => {
    const prepared = ledger.prepareDeletion(command, actorId, androidDeviceId);
    return continueDeletion(prepared.operation, prepared.duplicate);
  };

  const retryDeletion = async (
    deletionOperationId: string,
    actorId: string,
    androidDeviceId?: string,
  ) =>
    continueDeletion(
      ledger.deletionOperationForRetry(deletionOperationId, actorId, androidDeviceId),
      true,
    );

  const operatorForSession = async (sessionId: string): Promise<OpenCodeOperatorInterface> => {
    const binding = ledger.operatorBinding(sessionId);
    if (!binding) throw new Error(`Session ${sessionId} has no active OpenCode binding`);
    if (subscribedOperator?.target.sessionID === binding.opencodeSessionId)
      return subscribedOperator;
    const cached = sessionOperators.get(sessionId);
    const operator =
      cached?.target.sessionID === binding.opencodeSessionId
        ? cached
        : await options.operators.bind(
            targetFromBinding(binding, options.operators),
            operatorPersona(ledger.personaSnapshot(sessionId)),
          );
    if (cached !== operator) sessionOperators.set(sessionId, operator);
    await stopEventLoop();
    const abort = new AbortController();
    const events = await operator.events(abort.signal);
    startEventLoop(operator, events, abort);
    return operator;
  };

  const consumeCoordinatorReport = async (report: CoordinatorWorkerReport): Promise<void> => {
    if (ledger.coordinatorWorkerReportDisposition(report.reportId)) return;
    const task = active;
    if (
      !task ||
      task.state !== "active" ||
      task.sessionId !== report.voiceSessionId ||
      task.taskId !== report.taskId
    )
      return;
    const operator = await operatorForSession(report.voiceSessionId);
    if (operator.target.sessionID !== report.coordinatorOpenCodeSessionId) {
      ledger.fenceCoordinatorWorkerReportDelivery(report.reportId, "binding_superseded");
      replayDeferredCoordinatorCompletion();
      return;
    }
    const commandId = `coordinator-report:${report.reportId}`;
    const action: OperatorAction = {
      kind: "coordinator-report",
      commandId,
      report,
    };
    const attempt = ledger.coordinatorWorkerReportDeliveryAttempt(report.reportId);
    let result: OperatorResult | undefined;
    let reconciliationCount = 0;
    if (attempt === "dispatching" || attempt === "indeterminate") {
      result = await operator.reconcile(commandId, action);
      reconciliationCount += 1;
    } else if (ledger.claimCoordinatorWorkerReportDelivery(report.reportId))
      result = await operator.dispatch(action);
    else return;
    if (!result || result.kind === "indeterminate") {
      if (ledger.coordinatorWorkerReportDeliveryAttempt(report.reportId) === "dispatching")
        ledger.markCoordinatorWorkerReportDeliveryIndeterminate(report.reportId);
      while (reconciliationCount < 3) {
        result = await operator.reconcile(commandId, action);
        reconciliationCount += 1;
        if (result && result.kind !== "indeterminate") break;
        await Promise.resolve();
      }
      if (!result || result.kind === "indeterminate") {
        // Keep the durable report outstanding. A bounded reconciliation pass may stop
        // for this runtime, but only authoritative admission may consume the report
        // and release the parent completion fence.
        return;
      }
    }
    if (result.kind !== "accepted") {
      throw new Error("Coordinator rejected a sanitized worker report");
    }
    if (ledger.coordinatorWorkerReportDisposition(report.reportId)) return;
    ledger.consumeCoordinatorWorkerReport({
      voiceSessionId: report.voiceSessionId,
      delegationId: report.delegationId,
      taskId: report.taskId,
      coordinatorOpenCodeSessionId: report.coordinatorOpenCodeSessionId,
      expectedThreadGeneration: report.expectedThreadGeneration,
      expectedContextEpoch: report.expectedContextEpoch,
      workerTaskId: report.workerTaskId,
      workerPrincipalId: report.workerPrincipalId,
      reportId: report.reportId,
    });
    replayDeferredCoordinatorCompletion();
  };

  const queueCoordinatorReport = (report: CoordinatorWorkerReport): Promise<void> => {
    const delivery = coordinatorReportDelivery.then(() => consumeCoordinatorReport(report));
    coordinatorReportDelivery = delivery.catch((error) => options.onError?.(error));
    return delivery;
  };

  const dispatchPending = async (pending: TaskDispatch) => {
    const claimed = ledger.claimTaskDispatch(pending.commandId);
    if (!claimed) return;
    active = claimed;
    let result: OperatorResult | undefined;
    let attachments: Awaited<ReturnType<typeof service.attachments.resolve>>;
    try {
      attachments = await service.attachments.resolve(claimed.commandId);
    } catch {
      result = {
        kind: "rejected",
        commandId: claimed.commandId,
        reason: "A submitted attachment is missing or corrupt",
      };
    }
    try {
      if (!result) {
        const operator = await operatorForSession(claimed.sessionId);
        result = await operator.dispatch(promptAction(claimed, attachments!));
      }
    } catch {
      result = {
        kind: "indeterminate",
        commandId: claimed.commandId,
        reason: "OpenCode dispatch threw after the attempt began",
      };
    }
    if (!result) throw new Error("Operator dispatch produced no result");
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
      const operator = await operatorForSession(claimed.sessionId);
      result = await operator.dispatch(actionFromDurable(claimed));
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
      if (deferredFailure)
        handleOperatorEvent(deferredFailure.event, deferredFailure.operatorSessionId);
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

  const dispatchSteer = async (
    pending: DurableDelegationSteer,
    acknowledge: boolean,
  ): Promise<void> => {
    const claimed = ledger.claimDelegationSteer(pending.steerId);
    if (!claimed) {
      const current = ledger.delegationSteerForProviderCall(
        pending.sessionId,
        pending.providerSessionId,
        pending.providerCallId,
      );
      if (current?.state === "pending")
        ledger.transitionDelegationSteer(
          current.steerId,
          "pending",
          "failed",
          "Delegation is no longer active",
        );
      return;
    }
    const task = active;
    if (
      !task ||
      task.state !== "active" ||
      task.sessionId !== claimed.sessionId ||
      task.taskId !== claimed.taskId
    ) {
      ledger.transitionDelegationSteer(
        claimed.steerId,
        "dispatching",
        "failed",
        "Active task no longer matches delegation steer",
      );
      return;
    }
    let result: OperatorResult;
    try {
      const operator = await operatorForSession(claimed.sessionId);
      const currentTask = active;
      const currentDelegation = ledger.delegationForTask(claimed.sessionId, claimed.taskId);
      if (
        !currentTask ||
        currentTask.state !== "active" ||
        currentTask.sessionId !== claimed.sessionId ||
        currentTask.taskId !== claimed.taskId ||
        currentDelegation?.delegationId !== claimed.delegationId ||
        currentDelegation.callbackState !== "waiting_terminal"
      ) {
        ledger.transitionDelegationSteer(
          claimed.steerId,
          "dispatching",
          "failed",
          "Delegation ended before steer dispatch",
        );
        return;
      }
      result = await operator.dispatch(steerAction(claimed));
    } catch {
      result = {
        kind: "indeterminate",
        commandId: claimed.steerId,
        reason: "OpenCode steer dispatch threw after the attempt began",
      };
    }
    if (result.kind === "indeterminate") {
      ledger.transitionDelegationSteer(
        claimed.steerId,
        "dispatching",
        "indeterminate",
        safeFailure(result),
      );
      return;
    }
    if (result.kind === "rejected") {
      ledger.transitionDelegationSteer(
        claimed.steerId,
        "dispatching",
        "failed",
        safeFailure(result),
      );
      return;
    }
    ledger.transitionDelegationSteer(claimed.steerId, "dispatching", "completed");
    if (!acknowledge || !options.openAiRealtime) return;
    await options.openAiRealtime.waitUntilConnected({
      voiceSessionId: claimed.sessionId,
      providerSessionId: claimed.providerSessionId,
    });
    await options.openAiRealtime.sendFunctionOutput({
      voiceSessionId: claimed.sessionId,
      providerSessionId: claimed.providerSessionId,
      providerCallId: claimed.providerCallId,
      output: { status: "steered" },
      createResponse: false,
    });
  };

  const sendGeminiResult = <N extends GeminiToolName>(
    sessionId: string,
    connection: GeminiConnection,
    providerCallId: string,
    name: N,
    result: GeminiMessageFor<N>["result"],
  ) => {
    const message = {
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: connection.logicalCallId,
      generation: connection.generation,
      providerCallId,
      name,
      result,
    } as GeminiMessageFor<N>;
    const sent = service.sendGeminiToolResult(
      sessionId,
      connection.connectionEpoch,
      message as GeminiControlServerMessage,
    );
    if (!sent) throw new Error("Gemini control recipient is unavailable");
  };

  const handleGeminiControl = async (input: {
    sessionId: string;
    connectionEpoch: number;
    owner: "desktop" | "android" | "none" | "operator";
    message: GeminiControlClientMessage;
  }): Promise<void> => {
    ledger.assertCurrentConnection(input.sessionId, "gemini", input.connectionEpoch);
    const message = input.message;
    const current = geminiConnections.get(input.sessionId);
    if (message.type === "gemini.transport.started") {
      if (!current || current.state === "closed") {
        if (message.generation !== 1)
          throw new Error("A new Gemini logical call must start at generation 1");
        geminiConnections.set(input.sessionId, {
          connectionEpoch: input.connectionEpoch,
          logicalCallId: message.logicalCallId,
          generation: 1,
          state: "ready",
          calls: new Map(),
        });
      } else if (
        current.state === "reconnectable" &&
        current.logicalCallId === message.logicalCallId &&
        message.generation === current.generation + 1
      ) {
        current.connectionEpoch = input.connectionEpoch;
        current.generation = message.generation;
        current.state = "ready";
      } else if (
        current.state === "ready" &&
        current.logicalCallId === message.logicalCallId &&
        current.generation === message.generation
      ) {
        return;
      } else {
        throw new Error("Gemini transport start is stale or mismatched");
      }
      const eligible = ledger.eligibleDelegation(input.sessionId, message.logicalCallId);
      if (eligible?.terminalEventSequence) {
        const terminal = ledger
          .replay(input.sessionId, eligible.terminalEventSequence - 1)
          .events.find((event) => event.sequence === eligible.terminalEventSequence);
        if (terminal) void deliverTerminalCallback(terminal);
      }
      return;
    }
    if (
      !current ||
      current.logicalCallId !== message.logicalCallId ||
      current.generation !== message.generation
    )
      throw new Error("Gemini message is stale or mismatched");
    if (message.type === "gemini.transport.ended") {
      if (current.state !== "ready") {
        if (current.state === (message.reconnectable ? "reconnectable" : "closed")) return;
        throw new Error("Gemini transport end is stale or mismatched");
      }
      current.state = message.reconnectable ? "reconnectable" : "closed";
      if (!message.reconnectable) {
        // Capture the causal anchor exactly once at terminal close. Control reconnects
        // must not move this origin into a later session-event tail.
        current.closedAtEventSequence = ledger.sessionEventSequence(input.sessionId);
        const eligible = ledger.eligibleDelegation(input.sessionId, message.logicalCallId);
        if (eligible?.terminalEventSequence) {
          const terminal = ledger
            .replay(input.sessionId, eligible.terminalEventSequence - 1)
            .events.find((event) => event.sequence === eligible.terminalEventSequence);
          if (terminal) void deliverTerminalCallback(terminal);
        }
      }
      return;
    }
    if (current.state !== "ready") throw new Error("Gemini transport is not ready");
    const seen = current.calls.get(message.providerCallId);
    if (seen) {
      const instruction =
        message.name === "cancel_operator_task" || message.name === "submit_task_draft"
          ? undefined
          : message.arguments.instruction;
      if (
        seen.name !== message.name ||
        seen.instruction !== instruction ||
        seen.generation >= message.generation
      )
        throw new Error("Duplicate or mismatched Gemini tool call");
      seen.generation = message.generation;
      if (seen.result)
        sendGeminiResult(input.sessionId, current, message.providerCallId, seen.name, seen.result);
      return;
    }
    if (current.calls.size >= GEMINI_CONTROL_LIMITS.retainedCallReceipts)
      throw new Error("Gemini tool-call receipt capacity is exhausted");
    current.calls.set(message.providerCallId, {
      generation: message.generation,
      name: message.name,
      ...(message.name === "cancel_operator_task" || message.name === "submit_task_draft"
        ? {}
        : { instruction: message.arguments.instruction }),
    });

    if (message.name === "submit_task_draft") {
      // Drafts are deliberately acknowledged without entering the command ledger.
      // The owning client must independently render and arm the exact pending request.
      const result = { status: "draft_received" } as const;
      const binding = ledger.operatorBinding(input.sessionId);
      const pending = active ? ledger.pendingTaskRequest(input.sessionId, active.taskId) : null;
      if (
        !active ||
        !binding ||
        !pending ||
        pending.requestId !== message.arguments.request_id ||
        pending.kind !== message.arguments.kind
      )
        throw new Error("Task draft does not match the daemon-authoritative pending request");
      if (active && binding)
        service.sendVoiceNativeDraft(input.sessionId, input.connectionEpoch, {
          kind: message.arguments.kind,
          fence: {
            requestId: message.arguments.request_id,
            taskId: active.taskId,
            sessionId: input.sessionId,
            connectionEpoch: input.connectionEpoch,
            providerGeneration: message.generation,
            threadGeneration: binding.threadGeneration,
            contextEpoch: binding.contextEpoch,
            owner: input.owner === "android" ? "android" : "desktop",
          },
          draft:
            message.arguments.kind === "question"
              ? { kind: "question", answers: message.arguments.answers ?? [] }
              : {
                  kind: "approval",
                  decision: message.arguments.decision ?? "deny",
                  response: message.arguments.response,
                },
        });
      current.calls.get(message.providerCallId)!.result = result;
      sendGeminiResult(input.sessionId, current, message.providerCallId, message.name, result);
      return;
    }

    if (message.name === "steer_operator") {
      const task = active;
      if (!task || task.state !== "active" || task.sessionId !== input.sessionId)
        throw new Error("No matching active task to steer");
      const delegation = ledger.delegationForTask(task.sessionId, task.taskId);
      if (
        !delegation ||
        delegation.callbackState !== "waiting_terminal" ||
        delegation.providerSessionId !== message.logicalCallId
      )
        throw new Error("No matching active delegation to steer");
      const committed = ledger.commitDelegationSteer({
        steerId: crypto.randomUUID(),
        sessionId: task.sessionId,
        delegationId: delegation.delegationId,
        taskId: task.taskId,
        providerSessionId: message.logicalCallId,
        providerCallId: message.providerCallId,
        connectionEpoch: input.connectionEpoch,
        instruction: message.arguments.instruction,
      });
      if (committed.duplicate) throw new Error("Duplicate Gemini steer call");
      await dispatchSteer(committed.steer, false);
      if (
        ledger.delegationSteerForProviderCall(
          input.sessionId,
          message.logicalCallId,
          message.providerCallId,
        )?.state !== "completed"
      )
        throw new Error("Gemini steer did not complete");
      const result = { status: "steered" } as const;
      current.calls.get(message.providerCallId)!.result = result;
      sendGeminiResult(input.sessionId, current, message.providerCallId, message.name, result);
      return;
    }
    if (message.name === "cancel_operator_task") {
      const task = active;
      if (!task || task.sessionId !== input.sessionId)
        throw new Error("No matching active task to cancel");
      const commandId = crypto.randomUUID();
      const command: CommandEnvelope = {
        protocolVersion: 1,
        sessionId: input.sessionId,
        provider: "gemini",
        connectionEpoch: input.connectionEpoch,
        eventId: crypto.randomUUID(),
        commandId,
        taskId: task.taskId,
        source: "gemini",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskCancel",
        payload: { reason: "User explicitly requested cancellation by voice" },
      };
      ledger.commitCommand(
        command,
        (value) => decision(value, active, operatorSettling),
        service.publish,
      );
      const pending = ledger.pendingOperatorAction(commandId);
      if (!pending) throw new Error(`Missing operator action ${commandId}`);
      await dispatchControl(pending);
      const result = { status: "cancellation_requested" } as const;
      current.calls.get(message.providerCallId)!.result = result;
      sendGeminiResult(input.sessionId, current, message.providerCallId, message.name, result);
      return;
    }
    if (
      ledger.delegationForProviderCall(
        input.sessionId,
        message.logicalCallId,
        message.providerCallId,
      )
    )
      throw new Error("Duplicate Gemini delegation call");
    const delegationId = crypto.randomUUID();
    const delegatedTaskId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const command: CommandEnvelope = {
      protocolVersion: 1,
      sessionId: input.sessionId,
      provider: "gemini",
      connectionEpoch: input.connectionEpoch,
      eventId: crypto.randomUUID(),
      commandId,
      taskId: delegatedTaskId,
      source: "gemini",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "TaskSteer",
      payload: { instruction: message.arguments.instruction },
    };
    ledger.commitCommand(
      command,
      (value) => decision(value, active, operatorSettling),
      service.publish,
      {
        delegationId,
        sessionId: input.sessionId,
        taskId: delegatedTaskId,
        commandId,
        providerSessionId: message.logicalCallId,
        providerCallId: message.providerCallId,
      },
    );
    const pending = ledger.taskDispatchForCommand(commandId);
    if (!pending) throw new Error(`Missing task dispatch ${commandId}`);
    await dispatchPending(pending);
  };

  try {
    service = createControlService({
      ...options,
      ledger,
      prepareSession,
      prepareReset,
      executeDeletion,
      retryDeletion,
      handleGeminiMessage: handleGeminiControl,
      createGeminiEphemeralToken: options.createGeminiEphemeralToken,
      createOpenAiCall: options.openAiRealtime
        ? async ({ sessionId, connectionEpoch, sdp }) => {
            ledger.assertCurrentConnection(sessionId, "openai", connectionEpoch);
            const binding = ledger.operatorBinding(sessionId);
            if (!binding)
              throw new Error(`Voice session ${sessionId} has no active OpenCode binding`);
            const snapshotRequest = {
              snapshotId: `openai-startup:${crypto.randomUUID()}`,
              voiceSessionId: sessionId,
              connectionEpoch,
              expectedThreadGeneration: binding.threadGeneration,
              expectedContextEpoch: binding.contextEpoch,
            };
            const initialContext = ledger.captureContextSnapshot(snapshotRequest).snapshot;
            const settings = ledger.sessionSettings(sessionId);
            const persona = ledger.personaSnapshot(sessionId);
            const call = await options.openAiRealtime!.createCall({
              voiceSessionId: sessionId,
              sdp,
              settings: settings.desired,
              persona: {
                effectiveLiveInstructions: persona.effective.live,
                voice: persona.voices.openai,
              },
              contextSnapshot: initialContext,
            });
            try {
              ledger.restoreContextSnapshot(snapshotRequest);
            } catch (error) {
              options.openAiRealtime!.closeCall(sessionId);
              throw error;
            }
            openAiConnections.set(sessionId, {
              connectionEpoch,
              providerSessionId: call.providerSessionId,
              owner: ledger.sessionOwner(sessionId),
              state: "ready",
            });
            if (settings.state !== "applied")
              ledger.completeSessionSettingsApply(sessionId, settings.desiredRevision);
            return { answerSdp: call.answerSdp };
          }
        : undefined,
      endOpenAiCall: options.openAiRealtime
        ? ({ sessionId, connectionEpoch }) => {
            ledger.assertCurrentConnection(sessionId, "openai", connectionEpoch);
            const connection = openAiConnections.get(sessionId);
            if (!connection) return { closed: false };
            if (connection.connectionEpoch !== connectionEpoch)
              throw new Error("OpenAI call does not match the current control connection");
            if (connection.state === "closed") return { closed: false };
            connection.state = "closed";
            closedOpenAiCalls.set(connection.providerSessionId, {
              connectionEpoch,
              originEventSequence: ledger.sessionEventSequence(sessionId),
            });
            options.openAiRealtime!.closeCall(sessionId);
            const eligible = ledger.eligibleDelegation(sessionId, connection.providerSessionId);
            if (eligible?.terminalEventSequence) {
              const terminal = ledger
                .replay(sessionId, eligible.terminalEventSequence - 1)
                .events.find((event) => event.sequence === eligible.terminalEventSequence);
              if (terminal) void deliverTerminalCallback(terminal);
            }
            return { closed: true };
          }
        : undefined,
      applySessionAudioSettings: options.openAiRealtime?.updateSession
        ? async ({ sessionId, connectionEpoch, expectedRevision, audio }) => {
            ledger.assertCurrentConnection(sessionId, "openai", connectionEpoch);
            const connection = openAiConnections.get(sessionId);
            if (!connection || connection.connectionEpoch !== connectionEpoch)
              throw Object.assign(new Error("Voice session has no active OpenAI call"), {
                code: "unavailable",
              });
            const staged = ledger.stageSessionAudioSettings(
              sessionId,
              connectionEpoch,
              expectedRevision,
              audio.input,
            );
            try {
              await options.openAiRealtime!.updateSession!({
                voiceSessionId: sessionId,
                providerSessionId: connection.providerSessionId,
                audio: staged.desired.realtime.audio,
              });
              ledger.assertCurrentConnection(sessionId, "openai", connectionEpoch);
              return ledger.completeSessionSettingsApply(sessionId, staged.desiredRevision);
            } catch (error) {
              ledger.failSessionSettingsApply(sessionId, staged.desiredRevision, {
                code:
                  typeof error === "object" && error !== null && "code" in error
                    ? String((error as { code: unknown }).code)
                    : "apply_failed",
                message: error instanceof Error ? error.message : "Settings application failed",
                retryable: !(
                  typeof error === "object" &&
                  error !== null &&
                  "code" in error &&
                  (error as { code: unknown }).code === "provider_rejected"
                ),
              });
              throw error;
            }
          }
        : undefined,
      decide: (command) => decision(command, active, operatorSettling),
      onSession: (session) => {
        if (session.provider === "openai") {
          const connection = openAiConnections.get(session.sessionId);
          if (connection) connection.connectionEpoch = session.connectionEpoch;
        }
        if (session.provider === "gemini") {
          const connection = geminiConnections.get(session.sessionId);
          // A terminal Gemini call is immutable. A control reconnect receives a new
          // service epoch, but must not rebase the closed call or replay its callback.
          if (connection?.state === "closed") return;
          if (connection) {
            connection.connectionEpoch = session.connectionEpoch;
            const eligible = ledger.eligibleDelegation(session.sessionId, connection.logicalCallId);
            if (eligible?.terminalEventSequence) {
              const terminal = ledger
                .replay(session.sessionId, eligible.terminalEventSequence - 1)
                .events.find((event) => event.sequence === eligible.terminalEventSequence);
              if (terminal) void deliverTerminalCallback(terminal);
            }
          }
          const binding = ledger.operatorBinding(session.sessionId);
          if (!binding)
            throw new Error(`Voice session ${session.sessionId} has no active OpenCode binding`);
          const snapshotRequest = {
            snapshotId: `gemini-reconstruction:${crypto.randomUUID()}`,
            voiceSessionId: session.sessionId,
            connectionEpoch: session.connectionEpoch,
            expectedThreadGeneration: binding.threadGeneration,
            expectedContextEpoch: binding.contextEpoch,
          };
          const snapshot = ledger.captureContextSnapshot(snapshotRequest).snapshot;
          ledger.restoreContextSnapshot(snapshotRequest);
          service.enqueueOwningClientDelivery({
            deliveryId: `gemini-reconstruction:${crypto.randomUUID()}`,
            voiceSessionId: session.sessionId,
            connectionEpoch: session.connectionEpoch,
            expectedThreadGeneration: binding.threadGeneration,
            expectedContextEpoch: binding.contextEpoch,
            payload: { kind: "context_snapshot", snapshot },
          });
        }
      },
      afterCommit: async (command, commit) => {
        if (commit.duplicate) return;
        if (command.type === "TaskSteer") {
          const pending = ledger.taskDispatchForCommand(command.commandId);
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
    eventAbort?.abort();
    if (ownsLedger) ledger.close();
    throw error;
  }

  function handleOperatorEvent(event: OperatorEvent, operatorSessionId: string) {
    const task = active;
    if (!task) {
      if (event.kind === "completed" || event.kind === "cancelled") {
        ledger.setOperatorSettling(false);
        operatorSettling = false;
      }
      return;
    }
    if (ledger.operatorBinding(task.sessionId)?.opencodeSessionId !== operatorSessionId) return;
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
        replayDeferredCoordinatorCompletion();
        break;
      case "completed":
        if (task.lastAssistantText === undefined) return;
        if (ledger.hasOutstandingCoordinatorWork(task.sessionId, task.taskId)) {
          const deferred = ledger.deferCoordinatorParentCompletion({
            sessionId: task.sessionId,
            taskId: task.taskId,
            operatorSessionId,
            eventId: event.eventId,
          });
          deferredCoordinatorCompletion ??= {
            event: {
              kind: "completed",
              eventId: deferred.eventId,
              sessionID: deferred.operatorSessionId,
            },
            operatorSessionId: deferred.operatorSessionId,
          };
          return;
        }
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
          failuresDuringAbort.set(task.taskId, { event, operatorSessionId });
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
        deferredCoordinatorCompletion = undefined;
        break;
      case "cancelled":
        append(task, { ...base, type: "TaskCancelled", payload: {} }, "cancelled");
        active = undefined;
        deferredCoordinatorCompletion = undefined;
        ledger.setOperatorSettling(false);
        operatorSettling = false;
        break;
    }
  }

  function replayDeferredCoordinatorCompletion(): void {
    const deferred = deferredCoordinatorCompletion;
    const task = active;
    if (!deferred || !task || ledger.hasOutstandingCoordinatorWork(task.sessionId, task.taskId))
      return;
    handleOperatorEvent(deferred.event, deferred.operatorSessionId);
    deferredCoordinatorCompletion = undefined;
  }

  if (recoveredOperatorEvents && subscribedOperator && eventAbort)
    startEventLoop(subscribedOperator, recoveredOperatorEvents, eventAbort);

  if (active?.state === "pending") void dispatchPending(active);
  for (const action of recoveredActions) {
    if (action.state === "pending") void dispatchControl(action);
  }
  for (const steer of recoveredSteers) {
    if (steer.state === "pending") void dispatchSteer(steer, false);
  }
  if (ledger.fenceSupersededCoordinatorReports() > 0) deferredCoordinatorCompletion = undefined;
  for (const report of ledger.pendingCoordinatorWorkerReports())
    void queueCoordinatorReport(report);
  for (const delegation of ledger.recoverEligibleDelegations()) {
    if (!delegation.terminalEventSequence) continue;
    const terminal = ledger
      .replay(delegation.sessionId, delegation.terminalEventSequence - 1)
      .events.find((event) => event.sequence === delegation.terminalEventSequence);
    if (terminal) void deliverTerminalCallback(terminal);
  }

  const handleOpenAiFunctionCall = async (call: FunctionCall): Promise<void> => {
    const connection = assertOpenAiCall(call);
    if (call.name === "submit_task_draft") {
      if (!call.draft || call.draft.requestId.length === 0)
        throw new Error("Task draft is missing");
      const task = active;
      const binding = ledger.operatorBinding(call.voiceSessionId);
      if (!task || task.sessionId !== call.voiceSessionId || !binding)
        throw new Error("No matching active task for draft");
      const pending = ledger.pendingTaskRequest(call.voiceSessionId, task.taskId);
      if (
        !pending ||
        pending.requestId !== call.draft.requestId ||
        pending.kind !== call.draft.kind
      )
        throw new Error("Task draft does not match the daemon-authoritative pending request");
      service.sendVoiceNativeDraft(call.voiceSessionId, connection.connectionEpoch, {
        kind: call.draft.kind,
        fence: {
          requestId: call.draft.requestId,
          taskId: task.taskId,
          sessionId: call.voiceSessionId,
          connectionEpoch: connection.connectionEpoch,
          providerGeneration: 1,
          threadGeneration: binding.threadGeneration,
          contextEpoch: binding.contextEpoch,
          owner: connection.owner,
        },
        draft:
          call.draft.kind === "question"
            ? { kind: "question", answers: call.draft.answers ?? [] }
            : {
                kind: "approval",
                decision: call.draft.decision ?? "deny",
                response: call.draft.response,
              },
      });
      // No command is created: provider drafts are non-authoritative by contract.
      await options.openAiRealtime!.sendFunctionOutput({
        voiceSessionId: call.voiceSessionId,
        providerSessionId: call.providerSessionId,
        providerCallId: call.providerCallId,
        output: { status: "draft_received" },
      });
      return;
    }
    if (call.name === "steer_operator") {
      if (!call.instruction) throw new Error("Steering instruction is missing");
      const duplicate = ledger.delegationSteerForProviderCall(
        call.voiceSessionId,
        call.providerSessionId,
        call.providerCallId,
      );
      if (duplicate) return;
      const task = active;
      if (!task || task.state !== "active" || task.sessionId !== call.voiceSessionId)
        throw new Error("No matching active task to steer");
      const delegation = ledger.delegationForTask(task.sessionId, task.taskId);
      if (
        !delegation ||
        delegation.callbackState !== "waiting_terminal" ||
        delegation.providerSessionId !== call.providerSessionId
      )
        throw new Error("No matching active delegation to steer");
      const committed = ledger.commitDelegationSteer({
        steerId: crypto.randomUUID(),
        sessionId: task.sessionId,
        delegationId: delegation.delegationId,
        taskId: task.taskId,
        providerSessionId: call.providerSessionId,
        providerCallId: call.providerCallId,
        connectionEpoch: connection.connectionEpoch,
        instruction: call.instruction,
      });
      if (committed.duplicate) return;
      await dispatchSteer(committed.steer, true);
      return;
    }
    if (call.name === "cancel_operator_task") {
      const task = active;
      if (!task || task.sessionId !== call.voiceSessionId)
        throw new Error("No matching active task to cancel");
      const commandId = crypto.randomUUID();
      const command: CommandEnvelope = {
        protocolVersion: 1,
        sessionId: call.voiceSessionId,
        provider: "openai",
        connectionEpoch: connection.connectionEpoch,
        eventId: crypto.randomUUID(),
        commandId,
        taskId: task.taskId,
        source: "openai",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskCancel",
        payload: { reason: "User explicitly requested cancellation by voice" },
      };
      ledger.commitCommand(
        command,
        (value) => decision(value, active, operatorSettling),
        service.publish,
      );
      const pending = ledger.pendingOperatorAction(commandId);
      if (!pending) throw new Error(`Missing operator action ${commandId}`);
      await dispatchControl(pending);
      await options.openAiRealtime!.sendFunctionOutput({
        voiceSessionId: call.voiceSessionId,
        providerSessionId: call.providerSessionId,
        providerCallId: call.providerCallId,
        output: { status: "cancellation_requested" },
      });
      return;
    }
    if (!call.instruction) throw new Error("Delegation instruction is missing");
    const delegationId = crypto.randomUUID();
    const delegatedTaskId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const command: CommandEnvelope = {
      protocolVersion: 1,
      sessionId: call.voiceSessionId,
      provider: "openai",
      connectionEpoch: connection.connectionEpoch,
      eventId: crypto.randomUUID(),
      commandId,
      taskId: delegatedTaskId,
      source: "openai",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "TaskSteer",
      payload: { instruction: call.instruction },
    };
    ledger.commitCommand(
      command,
      (value) => decision(value, active, operatorSettling),
      service.publish,
      {
        delegationId,
        sessionId: call.voiceSessionId,
        taskId: delegatedTaskId,
        commandId,
        providerSessionId: call.providerSessionId,
        providerCallId: call.providerCallId,
      },
    );
    const pending = ledger.taskDispatchForCommand(commandId);
    if (!pending) throw new Error(`Missing task dispatch ${commandId}`);
    await dispatchPending(pending);
  };

  return {
    ...service,
    captureContextSnapshot(input: unknown) {
      return ledger.captureContextSnapshot(input);
    },
    restoreContextSnapshot(input: unknown) {
      return ledger.restoreContextSnapshot(input);
    },
    voiceUpdateProjection(input: unknown) {
      return ledger.voiceUpdateProjection(input);
    },
    issueCoordinatorWorkerTask(input: { workerTaskId: string; workerPrincipalId: string }) {
      const task = active;
      if (!task || task.state !== "active")
        throw new Error("No active coordinator task can issue child work");
      if (ledger.hasOutstandingCoordinatorWork(task.sessionId, task.taskId))
        throw new Error("The coordinator already has outstanding child work");
      const delegation = ledger.delegationForTask(task.sessionId, task.taskId);
      const binding = ledger.operatorBinding(task.sessionId);
      if (!delegation || delegation.callbackState !== "waiting_terminal" || !binding)
        throw new Error("Active coordinator identity is incomplete");
      return ledger.issueCoordinatorWorkerTask({
        voiceSessionId: task.sessionId,
        delegationId: delegation.delegationId,
        taskId: task.taskId,
        coordinatorOpenCodeSessionId: binding.opencodeSessionId,
        expectedThreadGeneration: binding.threadGeneration,
        expectedContextEpoch: binding.contextEpoch,
        workerTaskId: input.workerTaskId,
        workerPrincipalId: input.workerPrincipalId,
      });
    },
    async submitCoordinatorWorkerReport(
      input: unknown,
      authentication: CoordinatorWorkerReportAuthentication,
    ) {
      const submission = encodeCoordinatorWorkerReport(input, authentication);
      const committed = ledger.commitCoordinatorWorkerReport(submission);
      if (committed.report.deliveryState === "pending")
        await queueCoordinatorReport(committed.report);
      return ledger
        .coordinatorWorkerReports(committed.report.workerTaskId)
        .find((report) => report.reportId === committed.report.reportId)!;
    },
    handleOpenAiFunctionCall,
    async close() {
      await coordinatorReportDelivery;
      await stopEventLoop();
      options.openAiRealtime?.closeAll();
      openAiConnections.clear();
      geminiConnections.clear();
      await service.close();
      if (ownsLedger) ledger.close();
    },
  };
}
