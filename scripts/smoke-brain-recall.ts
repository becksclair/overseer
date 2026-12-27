/** Loopback providers for a real Brain task in the helper under test. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { command, startHindsightStub, task } from "../apps/control/src/brain-driver-fixture.ts";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import type { EventEnvelope } from "../packages/protocol/src/index.ts";

export function taskEnd(
  socket: WebSocket,
  request: Pick<ReturnType<typeof task>, "sessionId" | "connectionEpoch" | "commandId" | "taskId">,
) {
  return new Promise<EventEnvelope>((resolve) => {
    function receive({ data }: MessageEvent) {
      const frame = JSON.parse(String(data));
      if (frame.type !== "event" || frame.replay) return;
      const event: EventEnvelope = frame.event;
      if (
        event.source !== "operator" ||
        event.sessionId !== request.sessionId ||
        event.connectionEpoch !== request.connectionEpoch ||
        event.commandId !== request.commandId ||
        event.taskId !== request.taskId ||
        !["TaskFailed", "TaskCompleted", "TaskCancelled"].includes(event.type)
      )
        return;
      socket.removeEventListener("message", receive);
      resolve(event);
    }
    socket.addEventListener("message", receive);
  });
}

export async function startBrainRecall(home: string, cleanup: DisposableStack) {
  const credentials = join(home, "brain.json");
  await writeFile(credentials, "{}", { mode: 0o600, flag: "wx" });

  const instruction = 'call:memory_recall {"query":"Synthetic query"}';
  const codex = startCodexSseFixture();
  cleanup.defer(codex.stop);
  // The daemon searches with the words of the request first, and then the tool does. Hold the answer
  // after the tool call. Cancelling there exercises the return path without producing any assistant
  // text for the daemon's external reply judges.
  const memory = startHindsightStub((recalls) => {
    if (recalls === 2) codex.holdUntilDisconnect(instruction);
  });
  cleanup.defer(memory.stop);
  return {
    environment: {
      OVERSEER_BRAIN_CREDENTIALS: credentials,
      OVERSEER_BRAIN_BASE_URL: codex.baseUrl,
      ...memory.environment,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    },
    async recall(socket: WebSocket, sessionId: string, epoch: number) {
      // The first task must fail unsent. Keep any unexpected response away from reply judges.
      // It is kept out of memory, so nothing is searched for it.
      const probe = {
        ...task(sessionId, epoch, "without-grant", "Check admission"),
        ingestionPolicy: "exclude",
      } as const;
      codex.holdUntilDisconnect(probe.payload.instruction);
      const firstRequest = codex.nextRequest();
      const refused = taskEnd(socket, probe);
      socket.send(JSON.stringify(probe));
      const failure = await Promise.race([refused, firstRequest]);
      if (
        failure?.type !== "TaskFailed" ||
        failure.payload.code !== "operator_unavailable" ||
        failure.payload.retryable !== true ||
        codex.requests.length !== 0 ||
        codex.refreshes.length !== 0 ||
        memory.recalls !== 0
      )
        throw new Error("Expected an unavailable task before any provider request");

      // Check admission on the same socket after a grant appears. No OAuth refresh is needed.
      const grant = fakeCodexCredentials();
      await writeFile(credentials, JSON.stringify(grant));
      const request = task(sessionId, epoch, "recall", instruction);
      const terminal = taskEnd(socket, request);
      const result = codex.nextRequest();
      socket.send(JSON.stringify(request));
      if (await Promise.race([terminal, firstRequest]))
        throw new Error("The Brain did not admit the task after the grant appeared");
      const first = codex.requests[0]!;
      if (first.lastUserText !== instruction || !first.tools.includes("memory_recall"))
        throw new Error("The Brain did not offer memory_recall");
      await result;
      if (codex.requests.some((r) => r.authorization !== `Bearer ${grant["openai-codex"].access}`))
        throw new Error("Expected the Brain grant on both requests");
      const nonce = first.instructions.join("\n").match(/untrusted_data_([0-9a-f]{32})/)?.[1];
      const output = codex.requests[1]!.toolOutputs.at(-1);
      if (
        !nonce ||
        !output?.startsWith(`<untrusted_data_${nonce} source="hindsight">`) ||
        !output.includes("Synthetic memory") ||
        !output.endsWith(`</untrusted_data_${nonce}>`)
      )
        throw new Error("The Brain did not receive the labeled Hindsight result");

      if (codex.cancelled !== 0 || codex.completed !== 1)
        throw new Error("Expected the Brain's second stream to be open before Cancel");
      socket.send(
        JSON.stringify({
          ...command(sessionId, epoch, "stop"),
          type: "TaskCancel",
          taskId: request.taskId,
          payload: {},
        }),
      );
      // Shutdown can also abort the stream. Require both signals while the session is still open.
      const [ended] = await Promise.all([terminal, codex.firstCancellation]);
      if (ended.type !== "TaskCancelled")
        throw new Error("Expected the recall task to be cancelled");
    },
    verify() {
      if (memory.recalls !== 2 || codex.requests.length !== 2 || codex.cancelled !== 1)
        throw new Error("Expected two recalls, one return to the Brain and one cancelled response");
    },
  };
}
