/** Loopback providers for a real Brain task in the helper under test. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { command, startHindsightStub, task } from "../apps/control/src/brain-driver-fixture.ts";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";

export async function startBrainRecall(home: string, cleanup: DisposableStack) {
  const credentials = join(home, "brain.json");
  await writeFile(credentials, JSON.stringify(fakeCodexCredentials()), {
    mode: 0o600,
    flag: "wx",
  });

  const instruction = 'call:memory_recall {"query":"Synthetic query"}';
  const codex = startCodexSseFixture();
  cleanup.defer(codex.stop);
  // Hold the answer after the tool call. Cancelling there exercises the return path without
  // producing any assistant text for the daemon's external reply judges.
  const memory = startHindsightStub(() => codex.holdUntilDisconnect(instruction));
  cleanup.defer(memory.stop);
  return {
    environment: {
      OVERSEER_OPERATOR_DRIVER: "brain",
      OVERSEER_BRAIN_CREDENTIALS: credentials,
      OVERSEER_BRAIN_BASE_URL: codex.baseUrl,
      ...memory.environment,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    },
    async recall(socket: WebSocket, sessionId: string, epoch: number) {
      const request = task(sessionId, epoch, "recall", instruction);
      const prompt = codex.nextRequest();
      const result = codex.nextRequest();
      socket.send(JSON.stringify(request));
      await prompt;
      const first = codex.requests[0]!;
      if (first.lastUserText !== instruction || !first.tools.includes("memory_recall"))
        throw new Error("The Brain did not offer memory_recall");
      await result;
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
      const cancelled = Promise.withResolvers<void>();
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (
          message.type === "event" &&
          !message.replay &&
          message.event.type === "TaskCancelled" &&
          message.event.taskId === request.taskId
        )
          cancelled.resolve();
      });
      socket.send(
        JSON.stringify({
          ...command(sessionId, epoch, "stop"),
          type: "TaskCancel",
          taskId: request.taskId,
          payload: {},
        }),
      );
      // Shutdown can also abort the stream. Require both signals while the session is still open.
      await Promise.all([cancelled.promise, codex.firstCancellation]);
    },
    verify() {
      if (memory.recalls !== 1 || codex.requests.length !== 2 || codex.cancelled !== 1)
        throw new Error("Expected one recall, one return to the Brain and one cancelled response");
    },
  };
}
