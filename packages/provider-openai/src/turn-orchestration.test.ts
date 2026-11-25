import { describe, expect, test } from "bun:test";
import { OpenAiTurnOrchestrator, OPENAI_RESPONSE_PURPOSE } from "./turn-orchestration.ts";

function harness(activeTask = false) {
  const sent: any[] = [];
  const clock = { now: 0 };
  const transitions: string[] = [];
  const coordinator = new OpenAiTurnOrchestrator({
    voiceSessionId: "voice-1",
    connectionEpoch: 3,
    send: (event) => {
      sent.push(event);
      return true;
    },
    activeTask: () => activeTask,
    onTransition: (transition) => transitions.push(transition),
    speechSettleMs: 10,
    dispatchSuppressMs: 0,
    progressQuietMs: 10_000,
    now: () => clock.now,
  });
  return { coordinator, sent, transitions, clock };
}

function classify(
  coordinator: OpenAiTurnOrchestrator,
  sent: any[],
  name: "prepare_execution" | "prepare_steer" | "prepare_cancellation" | "answer_directly",
) {
  const turnId = sent[0].response.metadata.overseer_turn_id;
  coordinator.handle({
    type: "response.created",
    response: {
      id: "resp_classify",
      metadata: {
        overseer_purpose: OPENAI_RESPONSE_PURPOSE.classification,
        overseer_turn_id: turnId,
        voice_session_id: "voice-1",
        connection_epoch: "3",
      },
    },
  });
  coordinator.handle({
    type: "response.function_call_arguments.done",
    response_id: "resp_classify",
    call_id: "classify_call",
    name,
    arguments:
      name === "prepare_execution" || name === "prepare_steer"
        ? JSON.stringify({ instruction: "Inspect the failing media path" })
        : "{}",
  });
  return turnId;
}

function completeAcknowledgement(
  coordinator: OpenAiTurnOrchestrator,
  turnId: string,
  transcript = "I’ll trace the failing media path first.",
) {
  coordinator.handle({
    type: "response.created",
    response: {
      id: "resp_ack",
      metadata: {
        overseer_purpose: OPENAI_RESPONSE_PURPOSE.acknowledgement,
        overseer_turn_id: turnId,
        voice_session_id: "voice-1",
        connection_epoch: "3",
      },
    },
  });
  coordinator.handle({
    type: "response.output_audio_transcript.done",
    response_id: "resp_ack",
    transcript,
  });
  coordinator.handle({
    type: "output_audio_buffer.started",
    response_id: "resp_ack",
  });
  coordinator.handle({
    type: "response.done",
    response: { id: "resp_ack", status: "completed" },
  });
}

describe("OpenAI execution turn orchestration", () => {
  test("waits for a settled utterance before classifying segmented speech", async () => {
    const { coordinator, sent } = harness();
    coordinator.noteSpeechStopped();
    coordinator.noteSpeechStarted();
    await Bun.sleep(15);
    expect(sent).toHaveLength(0);
    coordinator.noteSpeechStopped();
    await Bun.sleep(15);
    expect(sent).toHaveLength(1);
    expect(sent[0].response.metadata.overseer_purpose).toBe(OPENAI_RESPONSE_PURPOSE.classification);
  });

  test("classifies silently, speaks naturally, then forces execution after local playback", async () => {
    const { coordinator, sent, transitions } = harness();
    expect(coordinator.beginTurn()).toBeTrue();
    expect(sent[0].response).toMatchObject({
      tool_choice: "required",
      output_modalities: ["text"],
      metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.classification },
    });
    expect(sent[0].response.tools.map((tool: any) => tool.name)).toEqual([
      "prepare_execution",
      "answer_directly",
    ]);
    const turnId = classify(coordinator, sent, "prepare_execution");
    expect(sent[1]).toMatchObject({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "classify_call" },
    });
    const acknowledgement = sent[2];
    expect(acknowledgement.response).toMatchObject({
      tools: [],
      tool_choice: "none",
      metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.acknowledgement },
    });
    expect(acknowledgement.response.instructions).toContain("request-specific clause");
    expect(acknowledgement.response.instructions).not.toContain("I'm on it");
    expect(acknowledgement.response.instructions).toContain("Inspect the failing media path");
    expect(acknowledgement.response.instructions.split("Request focus:").at(-1)).not.toMatch(
      /operator|backend|handoff|delegat/i,
    );
    expect(acknowledgement.response.input).toBeUndefined();
    completeAcknowledgement(coordinator, turnId);
    expect(sent).toHaveLength(3);
    coordinator.handle({
      type: "output_audio_buffer.stopped",
      response_id: "resp_ack",
    });
    expect(sent).toHaveLength(4);
    expect(sent[3].response).toMatchObject({
      tool_choice: { type: "function", name: "delegate_to_operator" },
      output_modalities: ["text"],
      metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.dispatch },
    });
    expect(sent[3].response.tools.map((tool: any) => tool.name)).toEqual(["delegate_to_operator"]);
    expect(transitions.indexOf("acknowledgement_playback_completed")).toBeLessThan(
      transitions.indexOf("execution_response_requested"),
    );
    coordinator.noteSpeechStopped();
    await Bun.sleep(15);
    expect(sent).toHaveLength(4);
    coordinator.noteTaskStarted("task-1");
  });

  test("answers direct requests without a false execution acknowledgement", () => {
    const { coordinator, sent, transitions } = harness();
    coordinator.beginTurn();
    classify(coordinator, sent, "answer_directly");
    expect(sent.at(-1)?.response).toMatchObject({
      tools: [],
      tool_choice: "none",
      metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.direct },
    });
    expect(transitions).not.toContain("acknowledgement_requested");
  });

  test("fails closed for empty, failed, stale, duplicate, and post-close acknowledgements", () => {
    const { coordinator, sent } = harness();
    coordinator.beginTurn();
    expect(coordinator.beginTurn()).toBeFalse();
    const turnId = sent[0].response.metadata.overseer_turn_id;
    coordinator.handle({
      type: "response.created",
      response: {
        id: "resp_classify",
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.classification,
          overseer_turn_id: turnId,
          voice_session_id: "other",
          connection_epoch: "3",
        },
      },
    });
    coordinator.handle({
      type: "response.function_call_arguments.done",
      response_id: "resp_classify",
      call_id: "stale",
      name: "prepare_execution",
      arguments: '{"instruction":"inspect"}',
    });
    expect(sent).toHaveLength(1);
    coordinator.handle({
      type: "response.done",
      response: { id: "unknown", status: "failed" },
    });
    coordinator.close();
    expect(coordinator.beginTurn()).toBeFalse();
  });

  test("releases an unambiguously failed dispatch without duplicating an observed tool call", () => {
    const { coordinator, sent, transitions } = harness();
    coordinator.beginTurn();
    const turnId = classify(coordinator, sent, "prepare_execution");
    completeAcknowledgement(coordinator, turnId);
    coordinator.handle({ type: "output_audio_buffer.stopped", response_id: "resp_ack" });
    coordinator.handle({
      type: "response.created",
      response: {
        id: "resp_dispatch",
        metadata: {
          overseer_purpose: OPENAI_RESPONSE_PURPOSE.dispatch,
          overseer_turn_id: turnId,
          voice_session_id: "voice-1",
          connection_epoch: "3",
        },
      },
    });
    coordinator.handle({
      type: "response.done",
      response: { id: "resp_dispatch", status: "failed" },
    });
    expect(transitions).toContain("execution_dispatch_failed");
    expect(coordinator.beginTurn()).toBeTrue();
  });

  test("does not retain the task-start fence when the dispatch event was not sent", () => {
    const sent: any[] = [];
    const transitions: string[] = [];
    const coordinator = new OpenAiTurnOrchestrator({
      voiceSessionId: "voice-1",
      connectionEpoch: 3,
      activeTask: () => false,
      send: (event) => {
        sent.push(event);
        const response = event.response as
          | { metadata?: { overseer_purpose?: unknown } }
          | undefined;
        return response?.metadata?.overseer_purpose !== OPENAI_RESPONSE_PURPOSE.dispatch;
      },
      onTransition: (transition) => transitions.push(transition),
    });
    coordinator.beginTurn();
    const turnId = classify(coordinator, sent, "prepare_execution");
    completeAcknowledgement(coordinator, turnId);
    coordinator.handle({ type: "output_audio_buffer.stopped", response_id: "resp_ack" });
    expect(transitions).toContain("execution_dispatch_failed");
    expect(coordinator.beginTurn()).toBeTrue();
  });

  test("does not release a pending delegation for an unrelated terminal task", () => {
    const { coordinator, sent } = harness();
    coordinator.beginTurn();
    const turnId = classify(coordinator, sent, "prepare_execution");
    completeAcknowledgement(coordinator, turnId);
    coordinator.handle({ type: "output_audio_buffer.stopped", response_id: "resp_ack" });
    coordinator.noteTaskEnded("older-task");
    expect(coordinator.beginTurn()).toBeFalse();
    coordinator.noteTaskStarted("new-task");
    expect(coordinator.beginTurn()).toBeTrue();
  });

  test("renders one bounded progress update only from matching live structured state", () => {
    const { coordinator, sent, clock } = harness();
    const update = {
      voiceSessionId: "voice-1",
      connectionEpoch: 3,
      taskId: "task-1",
      sourceSequence: 8,
      phase: "execution" as const,
      activity: "working" as const,
      evidence: "verified_activity" as const,
    };
    coordinator.noteTaskStarted("task-1");
    clock.now += 10_000;
    expect(coordinator.presentProgress(update)).toBeTrue();
    expect(coordinator.presentProgress({ ...update, sourceSequence: 9 })).toBeFalse();
    expect(
      coordinator.presentProgress({
        ...update,
        taskId: "task-2",
        voiceSessionId: "other",
      }),
    ).toBeFalse();
    expect(sent).toHaveLength(1);
    expect(sent[0].response).toMatchObject({
      conversation: "none",
      tools: [],
      metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.progress },
    });
    expect(sent[0].response.input[1].content[0].text).toBe(
      '{"phase":"execution","activity":"working","evidence":"verified_activity"}',
    );
    coordinator.noteTaskEnded("task-1");
    coordinator.noteTaskStarted("task-1");
    clock.now += 10_000;
    expect(coordinator.presentProgress(update)).toBeTrue();
  });

  test("greets a new call with a short spoken response outside the turn flow", () => {
    const { coordinator, sent } = harness();
    expect(coordinator.greet()).toBeTrue();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "response.create",
      response: {
        tools: [],
        tool_choice: "none",
        metadata: { overseer_purpose: OPENAI_RESPONSE_PURPOSE.greeting },
      },
    });
    expect(sent[0].response.instructions).toBeUndefined();
    coordinator.close();
    expect(coordinator.greet()).toBeFalse();
  });

  test("keeps quick work quiet and checks in only once it has run a while", () => {
    const { coordinator, sent, clock } = harness();
    const update = {
      voiceSessionId: "voice-1",
      connectionEpoch: 3,
      taskId: "task-1",
      sourceSequence: 8,
      phase: "execution" as const,
      activity: "working" as const,
      evidence: "verified_activity" as const,
    };
    coordinator.noteTaskStarted("task-1");
    clock.now += 9_999;
    expect(coordinator.presentProgress(update)).toBeFalse();
    // A repeated start notice does not restart the quiet period.
    coordinator.noteTaskStarted("task-1");
    clock.now += 1;
    expect(coordinator.presentProgress({ ...update, sourceSequence: 9 })).toBeTrue();
    expect(sent).toHaveLength(1);
  });
});
