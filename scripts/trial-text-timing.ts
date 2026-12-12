import { task } from "../apps/control/src/brain-driver-fixture.ts";
import type { OperatorDriverName, OperatorGeneration } from "../apps/control/src/ledger.ts";
import { parseEventEnvelope } from "../packages/protocol/src/index.ts";

type Trial = {
  driver: OperatorDriverName;
  sessionId: string;
  connectionEpoch: number;
  threadGeneration: number;
  contextEpoch: number;
  afterSequence: number;
  instruction: string;
  expectedAnswer: string;
  timeoutMs: number;
};

type TrialLedger = {
  operatorGeneration(sessionId: string): OperatorGeneration | undefined;
  operatorBinding(sessionId: string): (OperatorGeneration & { agent: string }) | undefined;
};

type Result = { driver: OperatorDriverName } & (
  | { outcome: "matched"; acceptedMs: number; finalAnswerMs: number; terminalMs: number }
  | { outcome: "timeout" | "mismatch" | "failed" | "wrong-driver" }
);

/**
 * Client-observed final answer for one plain-text turn on an authorized, idle OpenAI desktop socket.
 * TaskSteer is eligible for ingestion. Use a disposable trial generation with automatic capture
 * disabled or an isolated memory bank.
 * After SessionReady, take sessionId, connectionEpoch, threadGeneration and contextEpoch
 * from the session handshake. Supply the trial daemon's read-only identity lookups.
 *   await measureTextTurn(socket, ledger, { ...identity, afterSequence: ready.sequence,
 *     driver: "brain", instruction, expectedAnswer, timeoutMs: 30_000 })
 * Durations start at send and include any automatic retries within the task.
 * A timeout ends observation only. Do not retry on the same task.
 */
export async function measureTextTurn(
  socket: Pick<WebSocket, "send" | "addEventListener" | "removeEventListener">,
  ledger: TrialLedger,
  trial: Trial,
  now = () => performance.now(),
): Promise<Result> {
  const {
    driver,
    sessionId,
    connectionEpoch,
    threadGeneration,
    contextEpoch,
    expectedAnswer,
    timeoutMs,
  } = trial;

  function sameGeneration(row: OperatorGeneration) {
    return (
      row.voiceSessionId === sessionId &&
      row.threadGeneration === threadGeneration &&
      row.contextEpoch === contextEpoch
    );
  }
  function verified(phase: "send" | "completion") {
    const generation = ledger.operatorGeneration(sessionId);
    const binding = ledger.operatorBinding(sessionId);
    return (
      generation?.driver === driver &&
      sameGeneration(generation) &&
      (binding ? binding.agent === driver && sameGeneration(binding) : phase === "send")
    );
  }
  if (
    !expectedAnswer.trim() ||
    !trial.instruction.trim() ||
    !sessionId ||
    ![connectionEpoch, threadGeneration, contextEpoch, trial.afterSequence, timeoutMs].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    return { driver, outcome: "failed" };

  const request = task(sessionId, connectionEpoch, crypto.randomUUID(), trial.instruction);
  const bytes = JSON.stringify({ ...request, createdAt: new Date().toISOString() });
  const { promise, resolve } = Promise.withResolvers<Result>();
  const fail = () => resolve({ driver, outcome: "failed" });
  const timeout = () => resolve({ driver, outcome: "timeout" });
  let sequence = trial.afterSequence;
  let start: number;
  let acceptedMs: number | undefined;
  let finalAnswerMs: number | undefined;

  function receive(message: MessageEvent) {
    const elapsed = now() - start;
    if (elapsed >= timeoutMs) return timeout();
    try {
      const frame = JSON.parse(String(message.data));
      if (frame.type === "error" && frame.commandId === request.commandId) return fail();
      if (frame.type !== "event" || frame.replay) return;
      const event = parseEventEnvelope(frame.event);
      if (
        event.sessionId !== sessionId ||
        event.connectionEpoch !== connectionEpoch ||
        event.taskId !== request.taskId ||
        event.commandId !== request.commandId ||
        event.source !== "operator" ||
        event.sequence <= sequence
      )
        return;
      sequence = event.sequence;
      switch (event.type) {
        case "TaskAccepted":
          if (event.payload.queued) return fail();
          acceptedMs ??= elapsed;
          break;
        case "AssistantTurnFinal":
          if (
            acceptedMs !== undefined &&
            !event.payload.displayed &&
            event.payload.text === expectedAnswer
          )
            finalAnswerMs ??= elapsed;
          break;
        case "TaskFailed":
        case "TaskCancelled":
          return fail();
        case "TaskCompleted": {
          if (!verified("completion")) return resolve({ driver, outcome: "wrong-driver" });
          if (
            acceptedMs === undefined ||
            finalAnswerMs === undefined ||
            (event.payload.summary !== undefined && event.payload.summary !== expectedAnswer)
          )
            return resolve({ driver, outcome: "mismatch" });
          resolve({ driver, outcome: "matched", acceptedMs, finalAnswerMs, terminalMs: elapsed });
        }
      }
    } catch {
      fail();
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!verified("send")) return { driver, outcome: "wrong-driver" };
    socket.addEventListener("message", receive);
    socket.addEventListener("close", fail);
    socket.addEventListener("error", fail);
    timer = setTimeout(timeout, timeoutMs);
    start = now();
    socket.send(bytes);
    return await promise;
  } catch {
    return { driver, outcome: "failed" };
  } finally {
    clearTimeout(timer);
    socket.removeEventListener("message", receive);
    socket.removeEventListener("close", fail);
    socket.removeEventListener("error", fail);
  }
}
