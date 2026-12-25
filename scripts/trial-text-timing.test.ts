import { expect, test } from "bun:test";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { getEventListeners } from "node:events";
import { measureTextTurn } from "./trial-text-timing.ts";

ownClock();

const trial = {
  driver: "brain",
  sessionId: "session",
  connectionEpoch: 2,
  threadGeneration: 3,
  contextEpoch: 4,
  afterSequence: 10,
  instruction: "What is 317 plus 29?",
  expectedAnswer: "346",
  timeoutMs: 1000,
} as const;
const generation = {
  voiceSessionId: trial.sessionId,
  threadGeneration: 3,
  contextEpoch: 4,
  driver: trial.driver,
};
type Binding = { agent: string; threadGeneration?: number } | null;
const accepted = { type: "TaskAccepted", sequence: 11, payload: {} };
const answer = {
  type: "AssistantTurnFinal",
  sequence: 12,
  payload: { turnId: "turn", text: "346" },
};
const completed = { type: "TaskCompleted", sequence: 15, payload: { summary: "346" } };

function run(
  changes: {
    before?: Binding;
    after?: Binding;
    timeoutMs?: number;
  } = {},
) {
  let request: Record<string, unknown> | undefined;
  let time = 100;
  const socket = Object.assign(new EventTarget(), {
    send(bytes: string) {
      request = JSON.parse(bytes);
    },
  });
  const ledger = {
    operatorGeneration: () => generation,
    operatorBinding: () => {
      const row = request ? changes.after : changes.before;
      return row === null ? undefined : { ...generation, agent: trial.driver, ...row };
    },
  };
  const result = measureTextTurn(
    socket,
    ledger,
    { ...trial, timeoutMs: changes.timeoutMs ?? trial.timeoutMs },
    () => time++,
  );
  function emit(event: object, replay = false) {
    const data = JSON.stringify({
      type: "event",
      replay,
      event: { ...request, source: "operator", ...event },
    });
    socket.dispatchEvent(new MessageEvent("message", { data }));
  }
  async function finish() {
    const row = await result;
    for (const type of ["message", "close", "error"])
      expect(getEventListeners(socket, type)).toHaveLength(0);
    return row;
  }
  return { emit, finish, socket, request };
}

test("keeps the first offsets on one clock through duplicate frames and a lazy binding", async () => {
  const { emit, finish, request } = run({ before: null });
  expect(request).toMatchObject({ type: "TaskSteer", payload: { instruction: trial.instruction } });
  emit(accepted);
  emit(accepted);
  emit(answer);
  emit({ ...answer, sequence: 13 });
  emit(completed);
  expect(await finish()).toEqual({
    driver: "brain",
    outcome: "matched",
    acceptedMs: 1,
    finalAnswerMs: 3,
    terminalMs: 5,
  });
});

test("only an exact fresh operator final after admission counts, even with a matching summary", async () => {
  for (const change of [
    { payload: { ...answer.payload, text: "346 " } },
    { payload: { ...answer.payload, displayed: true } },
    { type: "TaskProgress", payload: { message: "346" } },
    { source: "openai" },
    { sessionId: "other" },
    { connectionEpoch: 1 },
    { taskId: "other" },
    { commandId: "other" },
    { sequence: 11 },
    { sequence: 9 },
  ]) {
    const { emit, finish } = run();
    emit({ ...answer, sequence: 10 });
    emit(accepted);
    emit(answer, true);
    emit({ ...answer, ...change });
    emit(completed);
    emit({ ...answer, sequence: 16 });
    expect(await finish()).toEqual({ driver: "brain", outcome: "mismatch" });
  }
});

test("checks the existing driver before sending and requires the same bound generation at completion", async () => {
  const refused = run({ before: { agent: "t3" } });
  expect(refused.request).toBeUndefined();
  expect(await refused.finish()).toEqual({ driver: "brain", outcome: "wrong-driver" });
  for (const after of [null, { agent: "t3" }, { agent: "brain", threadGeneration: 4 }]) {
    const { emit, finish } = run({ after });
    emit(accepted);
    emit(answer);
    emit(completed);
    expect(await finish()).toEqual({ driver: "brain", outcome: "wrong-driver" });
  }
});

test("refuses stale acceptance, an early answer, a conflicting summary and queued work", async () => {
  for (const [outcome, ...frames] of [
    ["mismatch", { ...accepted, sequence: 10 }, answer, completed],
    ["mismatch", answer, { ...accepted, sequence: 13 }, completed],
    ["mismatch", accepted, answer, { ...completed, payload: { summary: "wrong" } }],
    ["failed", { ...accepted, payload: { queued: true } }, answer, completed],
  ] as const) {
    const { emit, finish } = run();
    for (const frame of frames) emit(frame);
    expect(await finish()).toEqual({ driver: "brain", outcome });
  }
});

test("failure, disconnection and deadline never report successful timings", async () => {
  for (const terminal of ["TaskCancelled", "TaskFailed", "close", "timeout"]) {
    const { emit, finish, socket } = run({ timeoutMs: terminal === "timeout" ? 5 : 1000 });
    emit(accepted);
    emit(answer);
    if (terminal === "close") socket.dispatchEvent(new Event("close"));
    else if (terminal !== "timeout")
      emit({
        type: terminal,
        sequence: 14,
        payload: { code: "fixture", message: "private", retryable: false },
      });
    expect(await finish()).toEqual({
      driver: "brain",
      outcome: terminal === "timeout" ? "timeout" : "failed",
    });
  }
});
