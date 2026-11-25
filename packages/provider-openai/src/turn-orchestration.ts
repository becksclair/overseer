export const OPENAI_RESPONSE_PURPOSE = {
  classification: "turn_classification",
  acknowledgement: "execution_acknowledgement",
  dispatch: "execution_dispatch",
  direct: "direct_answer",
  progress: "verified_progress",
  terminal: "verified_terminal_result",
  greeting: "call_greeting",
} as const;

type SendRealtimeEvent = (event: Record<string, unknown>) => boolean;

type RealtimeEvent = {
  type?: unknown;
  response_id?: unknown;
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
  transcript?: unknown;
  response?: unknown;
};

type ExecutionIntent =
  | { kind: "delegate"; instruction: string }
  | { kind: "steer"; instruction: string }
  | { kind: "cancel" };

type PendingClassification = {
  turnId: string;
  responseId?: string;
};

type PendingAcknowledgement = {
  turnId: string;
  intent: ExecutionIntent;
  responseId?: string;
  transcriptNonEmpty: boolean;
  responseCompleted: boolean;
  playbackStarted: boolean;
  playbackStopped: boolean;
  dispatched: boolean;
};

type PendingDispatch = {
  turnId: string;
  responseId?: string;
  functionCallObserved: boolean;
};

export type OpenAiTurnTransition =
  | "acknowledgement_requested"
  | "acknowledgement_audio_nonempty"
  | "acknowledgement_playback_started"
  | "acknowledgement_response_completed"
  | "acknowledgement_playback_completed"
  | "execution_response_requested"
  | "execution_dispatch_failed"
  | "acknowledgement_failed";

const delegateTool = {
  type: "function",
  name: "delegate_to_operator",
  description: "Perform consequential or tool-using work through Overseer's durable task path.",
  parameters: {
    type: "object",
    properties: { instruction: { type: "string" } },
    required: ["instruction"],
    additionalProperties: false,
  },
} as const;

const activeTaskTools = [
  {
    type: "function",
    name: "cancel_operator_task",
    description: "Cancel the active task after the user explicitly asks to cancel it.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "steer_operator",
    description:
      "Apply a concise user clarification to the active work without starting a new task.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string", minLength: 1, maxLength: 2_000 },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
  },
] as const;

const prepareExecutionTool = {
  type: "function",
  name: "prepare_execution",
  description:
    "Select this only when the latest user request requires consequential or tool-using work.",
  parameters: {
    type: "object",
    properties: { instruction: { type: "string" } },
    required: ["instruction"],
    additionalProperties: false,
  },
} as const;

const prepareSteerTool = {
  type: "function",
  name: "prepare_steer",
  description: "Select this only for a clarification that should change the active work.",
  parameters: {
    type: "object",
    properties: { instruction: { type: "string" } },
    required: ["instruction"],
    additionalProperties: false,
  },
} as const;

const prepareCancellationTool = {
  type: "function",
  name: "prepare_cancellation",
  description: "Select this only when the user explicitly asks to cancel the active work.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
} as const;

const answerDirectlyTool = {
  type: "function",
  name: "answer_directly",
  description:
    "Select this when the latest request can be answered conversationally without execution.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
} as const;

const classificationInstructions =
  "Classify the user's latest complete request without speaking. You must call exactly one available function. Choose an execution function only when work must be performed; otherwise choose answer_directly. Preserve the user's actual request in any instruction argument. Do not answer, acknowledge, or emit dialogue.";

const acknowledgementInstructions =
  "This is the acknowledgement-only phase. Acknowledge that you're beginning the user's request in your active conversational persona. Speak exactly one request-specific clause of six to ten words, then stop the response immediately. Execution will be requested separately after playback. Never say backend, operator, handoff, delegation, tool, agent, component, or internal role, even if the request contains those terms. Do not attempt execution, explain that tools are unavailable, add a second clause, use a stock phrase, or claim that work has completed.";

const dispatchInstructions =
  "Call the one available function immediately with the prepared faithful instruction. Produce no speech, preamble, status claim, or other output.";

const progressInstructions =
  "The input is trusted structured progress state. You already acknowledged this request, so this is a quick check-in, not a recap: one short sentence of a few words in your conversational voice. Do not restate the request, describe steps, or repeat your acknowledgement. State only what this verified state supports. Do not invent completion, evidence, details, or timing. Never mention a backend, operator, handoff, delegation, tool, component, agent, or internal role.";

const greetingInstructions =
  "The call just connected. Greet the user warmly and briefly in your own voice, the way you would answer a call from someone you know: a few words, then let them speak. Do not list what you can do or ask how you can help in a stock way.";

const terminalInstructions =
  "The input is a trusted verified result, not a user request. Tell the user what came of it the way you would in conversation: briefly, in the first person, leading with the answer itself. Keep material outcomes and artifact names. Mention checks only when the result reports them, and never announce a status label such as 'task completed' or 'verification passed'. Do not add facts or mention a backend, operator, handoff, delegation, tool, component, agent, or internal role.";

export function openAiTerminalPresentationEvent(input: {
  information: string;
  voiceSessionId: string;
  connectionEpoch: number;
}) {
  const information = input.information.trim();
  if (!information) throw new Error("Terminal result is empty");
  return {
    type: "response.create",
    response: {
      tools: [],
      tool_choice: "none",
      conversation: "none",
      output_modalities: ["audio"],
      metadata: {
        overseer_purpose: OPENAI_RESPONSE_PURPOSE.terminal,
        voice_session_id: input.voiceSessionId,
        connection_epoch: String(input.connectionEpoch),
      },
      input: [
        {
          type: "message",
          role: "system",
          content: [{ type: "input_text", text: terminalInstructions }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: information }],
        },
      ],
    },
  } as const;
}

function responseId(event: RealtimeEvent): string | undefined {
  if (typeof event.response_id === "string") return event.response_id;
  const response = event.response as { id?: unknown } | undefined;
  return typeof response?.id === "string" ? response.id : undefined;
}

function responseMetadata(event: RealtimeEvent): Record<string, unknown> | undefined {
  const response = event.response as { metadata?: unknown } | undefined;
  return response?.metadata && typeof response.metadata === "object"
    ? (response.metadata as Record<string, unknown>)
    : undefined;
}

export class OpenAiTurnOrchestrator {
  readonly #voiceSessionId: string;
  readonly #connectionEpoch: number;
  readonly #send: SendRealtimeEvent;
  readonly #activeTask: () => boolean;
  readonly #onTransition?: (transition: OpenAiTurnTransition) => void;
  readonly #speechSettleMs: number;
  readonly #dispatchSuppressMs: number;
  readonly #spokenProgress = new Set<string>();
  /** Tasks that may get a spoken check-in, with when each started. */
  readonly #progressEligibleTasks = new Map<string, number>();
  readonly #progressQuietMs: number;
  readonly #now: () => number;
  #classification?: PendingClassification;
  #pending?: PendingAcknowledgement;
  #dispatch?: PendingDispatch;
  #suppressTurnsUntil = 0;
  #speechSettleTimer?: ReturnType<typeof setTimeout>;
  #awaitingTaskStart = false;
  #closed = false;

  constructor(input: {
    voiceSessionId: string;
    connectionEpoch: number;
    send: SendRealtimeEvent;
    activeTask: () => boolean;
    onTransition?: (transition: OpenAiTurnTransition) => void;
    speechSettleMs?: number;
    dispatchSuppressMs?: number;
    /** Quick tasks finish without a check-in; only work running this long gets one. */
    progressQuietMs?: number;
    now?: () => number;
  }) {
    this.#voiceSessionId = input.voiceSessionId;
    this.#connectionEpoch = input.connectionEpoch;
    this.#send = input.send;
    this.#activeTask = input.activeTask;
    this.#onTransition = input.onTransition;
    this.#speechSettleMs = input.speechSettleMs ?? 1_500;
    this.#dispatchSuppressMs = input.dispatchSuppressMs ?? 2_500;
    this.#progressQuietMs = input.progressQuietMs ?? 10_000;
    this.#now = input.now ?? Date.now;
  }

  noteSpeechStarted(): void {
    if (this.#speechSettleTimer) clearTimeout(this.#speechSettleTimer);
    this.#speechSettleTimer = undefined;
  }

  noteSpeechStopped(): void {
    if (this.#closed) return;
    this.noteSpeechStarted();
    this.#speechSettleTimer = setTimeout(() => {
      this.#speechSettleTimer = undefined;
      this.beginTurn();
    }, this.#speechSettleMs);
  }

  beginTurn(): boolean {
    if (
      this.#closed ||
      this.#classification ||
      this.#pending ||
      this.#awaitingTaskStart ||
      Date.now() < this.#suppressTurnsUntil
    )
      return false;
    const turnId = crypto.randomUUID();
    this.#classification = { turnId };
    const tools = this.#activeTask()
      ? [prepareSteerTool, prepareCancellationTool, answerDirectlyTool]
      : [prepareExecutionTool, answerDirectlyTool];
    this.#send({
      event_id: `classify_${turnId}`,
      type: "response.create",
      response: {
        instructions: classificationInstructions,
        tools,
        tool_choice: "required",
        output_modalities: ["text"],
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.classification,
          overseer_turn_id: turnId,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
        },
      },
    });
    return true;
  }

  handle(event: RealtimeEvent): void {
    if (this.#closed || typeof event.type !== "string") return;
    if (this.#handleClassification(event)) return;
    if (this.#handleDispatch(event)) return;
    const pending = this.#pending;
    if (!pending) return;
    const id = responseId(event);
    if (event.type === "response.created") {
      const metadata = responseMetadata(event);
      if (
        metadata?.overseer_purpose !== OPENAI_RESPONSE_PURPOSE.acknowledgement ||
        metadata.overseer_turn_id !== pending.turnId ||
        metadata.voice_session_id !== this.#voiceSessionId ||
        metadata.connection_epoch !== String(this.#connectionEpoch) ||
        !id
      )
        return;
      pending.responseId = id;
      return;
    }
    if (!pending.responseId || id !== pending.responseId) return;
    if (
      event.type === "response.output_audio_transcript.done" &&
      typeof event.transcript === "string" &&
      event.transcript.trim() &&
      !pending.transcriptNonEmpty
    ) {
      pending.transcriptNonEmpty = true;
      this.#onTransition?.("acknowledgement_audio_nonempty");
    } else if (event.type === "output_audio_buffer.started") {
      pending.playbackStarted = true;
      this.#onTransition?.("acknowledgement_playback_started");
    } else if (event.type === "output_audio_buffer.stopped") {
      pending.playbackStopped = true;
      this.#onTransition?.("acknowledgement_playback_completed");
    } else if (event.type === "response.done") {
      const response = event.response as { status?: unknown } | undefined;
      if (response?.status !== "completed") {
        this.#failAcknowledgement();
        return;
      }
      pending.responseCompleted = true;
      this.#onTransition?.("acknowledgement_response_completed");
    } else if (event.type === "error") {
      this.#failAcknowledgement();
      return;
    }
    this.#maybeDispatch();
  }

  presentProgress(input: {
    voiceSessionId: string;
    connectionEpoch: number;
    taskId: string;
    sourceSequence: number;
    phase: "execution";
    activity: "working";
    evidence: "verified_activity";
  }): boolean {
    if (
      this.#closed ||
      this.#classification ||
      this.#pending ||
      this.#now() - (this.#progressEligibleTasks.get(input.taskId) ?? Infinity) <
        this.#progressQuietMs ||
      input.voiceSessionId !== this.#voiceSessionId ||
      input.connectionEpoch !== this.#connectionEpoch
    )
      return false;
    const key = `${input.taskId}:${input.phase}:${input.activity}`;
    if (this.#spokenProgress.has(key)) return false;
    this.#spokenProgress.add(key);
    this.#send({
      type: "response.create",
      response: {
        tools: [],
        tool_choice: "none",
        conversation: "none",
        output_modalities: ["audio"],
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.progress,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
          task_id: input.taskId,
          source_sequence: String(input.sourceSequence),
        },
        input: [
          {
            type: "message",
            role: "system",
            content: [{ type: "input_text", text: progressInstructions }],
          },
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: JSON.stringify({
                  phase: input.phase,
                  activity: input.activity,
                  evidence: input.evidence,
                }),
              },
            ],
          },
        ],
      },
    });
    return true;
  }

  /** Open a new call with a short spoken greeting. */
  greet(): boolean {
    if (this.#closed) return false;
    return this.#send({
      type: "response.create",
      response: {
        tools: [],
        tool_choice: "none",
        output_modalities: ["audio"],
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.greeting,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
        },
        input: [
          {
            type: "message",
            role: "system",
            content: [{ type: "input_text", text: greetingInstructions }],
          },
        ],
      },
    });
  }

  close(): void {
    this.#closed = true;
    if (this.#speechSettleTimer) clearTimeout(this.#speechSettleTimer);
    this.#speechSettleTimer = undefined;
    this.#classification = undefined;
    this.#pending = undefined;
    this.#dispatch = undefined;
    this.#spokenProgress.clear();
    this.#progressEligibleTasks.clear();
    this.#awaitingTaskStart = false;
  }

  noteTaskStarted(taskId: string): void {
    if (!this.#closed && taskId) {
      this.#awaitingTaskStart = false;
      this.#dispatch = undefined;
      if (!this.#progressEligibleTasks.has(taskId))
        this.#progressEligibleTasks.set(taskId, this.#now());
    }
  }

  noteTaskEnded(taskId: string): void {
    this.#progressEligibleTasks.delete(taskId);
    this.#spokenProgress.delete(`${taskId}:execution:working`);
  }

  #maybeDispatch(): void {
    const pending = this.#pending;
    if (
      pending?.responseCompleted &&
      pending.playbackStopped &&
      (!pending.playbackStarted || !pending.transcriptNonEmpty)
    ) {
      this.#failAcknowledgement();
      return;
    }
    if (
      !pending ||
      pending.dispatched ||
      !pending.transcriptNonEmpty ||
      !pending.responseCompleted ||
      !pending.playbackStarted ||
      !pending.playbackStopped
    )
      return;
    pending.dispatched = true;
    this.#suppressTurnsUntil = Date.now() + this.#dispatchSuppressMs;
    const tool =
      pending.intent.kind === "delegate"
        ? delegateTool
        : pending.intent.kind === "steer"
          ? activeTaskTools[1]
          : activeTaskTools[0];
    const tools = [tool];
    const toolChoice = { type: "function", name: tool.name } as const;
    if (pending.intent.kind === "delegate") {
      this.#awaitingTaskStart = true;
      this.#dispatch = {
        turnId: pending.turnId,
        functionCallObserved: false,
      };
    }
    const sent = this.#send({
      event_id: `dispatch_${pending.turnId}`,
      type: "response.create",
      response: {
        instructions: dispatchInstructions,
        tools,
        tool_choice: toolChoice,
        output_modalities: ["text"],
        max_output_tokens: 4_096,
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.dispatch,
          overseer_turn_id: pending.turnId,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
        },
      },
    });
    this.#pending = undefined;
    if (!sent) {
      this.#failDispatch();
      return;
    }
    this.#onTransition?.("execution_response_requested");
  }

  #failAcknowledgement(): void {
    this.#pending = undefined;
    this.#onTransition?.("acknowledgement_failed");
  }

  #failDispatch(): void {
    this.#dispatch = undefined;
    this.#awaitingTaskStart = false;
    this.#suppressTurnsUntil = 0;
    this.#onTransition?.("execution_dispatch_failed");
  }

  #handleDispatch(event: RealtimeEvent): boolean {
    const dispatch = this.#dispatch;
    if (!dispatch) return false;
    const id = responseId(event);
    if (event.type === "response.created") {
      const metadata = responseMetadata(event);
      if (
        metadata?.overseer_purpose !== OPENAI_RESPONSE_PURPOSE.dispatch ||
        metadata.overseer_turn_id !== dispatch.turnId ||
        metadata.voice_session_id !== this.#voiceSessionId ||
        metadata.connection_epoch !== String(this.#connectionEpoch) ||
        !id
      )
        return false;
      dispatch.responseId = id;
      return true;
    }
    if (!dispatch.responseId || id !== dispatch.responseId) return false;
    if (event.type === "response.function_call_arguments.done") {
      if (event.name !== "delegate_to_operator" || typeof event.arguments !== "string") return true;
      try {
        const args = JSON.parse(event.arguments) as { instruction?: unknown };
        dispatch.functionCallObserved =
          typeof args.instruction === "string" && args.instruction.trim().length > 0;
      } catch {
        dispatch.functionCallObserved = false;
      }
      return true;
    }
    if (event.type === "response.done") {
      const response = event.response as { status?: unknown } | undefined;
      if (response?.status !== "completed" || !dispatch.functionCallObserved) this.#failDispatch();
      return true;
    }
    if (event.type === "error") {
      this.#failDispatch();
      return true;
    }
    return false;
  }

  #handleClassification(event: RealtimeEvent): boolean {
    const classification = this.#classification;
    if (!classification) return false;
    const id = responseId(event);
    if (event.type === "response.created") {
      const metadata = responseMetadata(event);
      if (
        metadata?.overseer_purpose !== OPENAI_RESPONSE_PURPOSE.classification ||
        metadata.overseer_turn_id !== classification.turnId ||
        metadata.voice_session_id !== this.#voiceSessionId ||
        metadata.connection_epoch !== String(this.#connectionEpoch) ||
        !id
      )
        return false;
      classification.responseId = id;
      return true;
    }
    if (!classification.responseId || id !== classification.responseId) return false;
    if (event.type === "response.function_call_arguments.done") {
      if (typeof event.call_id !== "string" || typeof event.name !== "string") {
        this.#classification = undefined;
        return true;
      }
      let args: unknown = {};
      try {
        args = typeof event.arguments === "string" ? JSON.parse(event.arguments) : {};
      } catch {
        this.#classification = undefined;
        return true;
      }
      const instruction =
        args &&
        typeof args === "object" &&
        typeof (args as { instruction?: unknown }).instruction === "string"
          ? (args as { instruction: string }).instruction.trim()
          : "";
      const intent: ExecutionIntent | undefined =
        event.name === "prepare_execution" && instruction
          ? { kind: "delegate", instruction }
          : event.name === "prepare_steer" && instruction
            ? { kind: "steer", instruction }
            : event.name === "prepare_cancellation"
              ? { kind: "cancel" }
              : undefined;
      this.#send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: event.call_id,
          output: JSON.stringify({ classified: true }),
        },
      });
      this.#classification = undefined;
      if (!intent) {
        if (event.name === "answer_directly") this.#requestDirectAnswer(classification.turnId);
        return true;
      }
      this.#requestAcknowledgement(classification.turnId, intent);
      return true;
    }
    if (event.type === "error") {
      this.#classification = undefined;
      return true;
    }
    if (event.type === "response.done") {
      this.#classification = undefined;
      return true;
    }
    return false;
  }

  #requestAcknowledgement(turnId: string, intent: ExecutionIntent): void {
    this.#pending = {
      turnId,
      intent,
      transcriptNonEmpty: false,
      responseCompleted: false,
      playbackStarted: false,
      playbackStopped: false,
      dispatched: false,
    };
    const presentationFocus = this.#presentationFocus(intent);
    this.#send({
      event_id: `ack_${turnId}`,
      type: "response.create",
      response: {
        instructions: `${acknowledgementInstructions}\nRequest focus: ${presentationFocus}`,
        tools: [],
        tool_choice: "none",
        conversation: "none",
        output_modalities: ["audio"],
        max_output_tokens: 256,
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.acknowledgement,
          overseer_turn_id: turnId,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
        },
      },
    });
    this.#onTransition?.("acknowledgement_requested");
  }

  #requestDirectAnswer(turnId: string): void {
    this.#send({
      event_id: `direct_${turnId}`,
      type: "response.create",
      response: {
        tools: [],
        tool_choice: "none",
        output_modalities: ["audio"],
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.direct,
          overseer_turn_id: turnId,
          voice_session_id: this.#voiceSessionId,
          connection_epoch: String(this.#connectionEpoch),
        },
      },
    });
  }

  #presentationFocus(intent: ExecutionIntent): string {
    if (intent.kind === "cancel") return "the user's request to stop the active work";
    return intent.instruction
      .replace(
        /\b(?:backend|operator|handoff|delegat(?:e|ed|es|ing|ion)|tool|agent|component)\b/gi,
        "work",
      )
      .replaceAll(/\s+/g, " ")
      .trim()
      .slice(0, 512);
  }
}
