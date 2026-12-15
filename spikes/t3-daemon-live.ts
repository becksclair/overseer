/**
 * Live daemon-level acceptance against the local T3 Code server.
 *
 * Runs the real operator runtime with the real T3 operator manager (signed-in credential, the
 * dedicated operator project) and drives one voice session through: start, OpenAI delegation
 * (which creates the session's thread), mid-run steer, structured question, cancellation, hang-up
 * settle, resume, and deletion. The realtime provider is a local stub; only the operator backend
 * is real.
 *
 * Usage: bun spikes/t3-daemon-live.ts
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope } from "../packages/protocol/src/index.ts";
import { T3McpClient, readT3Credential, t3AccessToken } from "../packages/t3-operator/src/index.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";
import { createT3OperatorManager } from "../apps/control/src/t3-operator-manager.ts";

const SESSION = `voice-live-${Date.now()}`;
const PROVIDER_SESSION = "rtc_live";
const results: Record<string, unknown> = {};
const errors: string[] = [];
const credential = await readT3Credential();
const t3 = new T3McpClient({ origin: credential.origin, accessToken: t3AccessToken() });
const thread = async (threadId: string) =>
  (await t3.call<{ thread: Record<string, unknown> }>("t3_thread_read", { threadId, limit: 1 }))
    .thread;

const outputs: unknown[] = [];
const operators = await createT3OperatorManager({
  workspaceRoot: join(homedir(), ".overseer", "operator"),
  onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
});
const runtime = await createOperatorRuntime({
  operators,
  t3Inspector: operators.readOnlyInspector(),
  hostname: "127.0.0.1",
  port: 0,
  onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
  openAiRealtime: {
    async createCall() {
      return { answerSdp: "v=0\r\nanswer", providerSessionId: PROVIDER_SESSION };
    },
    async waitUntilConnected() {},
    async sendFunctionOutput(input) {
      outputs.push(input.output);
    },
    closeCall() {},
    closeAll() {},
  },
});
runtime.ledger.operatorDriver = "t3";
const base = `http://127.0.0.1:${runtime.port}`;
const headers = { "content-type": "application/json", "x-client-id": "live-desktop" };

function socket() {
  const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
    headers: { "x-client-id": "live-desktop" },
  } as unknown as string[]);
  const messages: Array<Record<string, any>> = [];
  ws.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
  return {
    ws,
    opened: new Promise((resolve) => ws.addEventListener("open", resolve, { once: true })),
    async next(type: string, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = messages.findIndex((message) => message.type === type);
        if (index >= 0) return messages.splice(index, 1)[0]!;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${type}`);
        await Bun.sleep(20);
      }
    },
  };
}

const events = () => runtime.ledger.replay(SESSION, 0).events as EventEnvelope[];
async function waitFor<T>(label: string, read: () => T | undefined, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await Bun.sleep(100);
  }
}
const terminalFor = (taskId: string) =>
  events().find(
    (event) =>
      event.taskId === taskId &&
      ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(event.type),
  );
const latestTaskId = () => runtime.ledger.recoverTaskDispatches()[0]?.taskId;

let epoch = 0;
const command = (type: string, payload: Record<string, unknown>, taskId?: string) => {
  const commandId = `${type}-${crypto.randomUUID()}`;
  return {
    protocolVersion: 1,
    sessionId: SESSION,
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `event-${commandId}`,
    commandId,
    ...(taskId ? { taskId } : {}),
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type,
    payload,
  };
};

async function step(name: string, run: () => Promise<Record<string, unknown>>) {
  const started = Date.now();
  try {
    results[name] = { ok: true, seconds: (Date.now() - started) / 1000, ...(await run()) };
    (results[name] as { seconds: number }).seconds = (Date.now() - started) / 1000;
  } catch (error) {
    results[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  console.log(`${name}: ${JSON.stringify(results[name])}`);
}

let threadId = "";
let control = socket();
try {
  await step("capabilities", async () => {
    const body = (await (await fetch(`${base}/v1/settings/capabilities`)).json()) as {
      operator: { available: boolean; providers: Array<{ instance_id: string }> };
    };
    return {
      available: body.operator.available,
      providers: body.operator.providers.map((provider) => provider.instance_id),
    };
  });

  await step("start", async () => {
    await control.opened;
    control.ws.send(
      JSON.stringify({ type: "start", sessionId: SESSION, provider: "openai", owner: "desktop" }),
    );
    epoch = (await control.next("session", 60_000)).connectionEpoch;
    await fetch(`${base}/v1/openai/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: SESSION, connectionEpoch: epoch, sdp: "v=0\r\n" }),
    });
    // The session's thread is created by its first delegation, not at start.
    return { threadBound: runtime.ledger.operatorBinding(SESSION) !== undefined };
  });

  await step("delegate", async () => {
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: PROVIDER_SESSION,
      providerCallId: "call-delegate",
      name: "delegate_to_operator",
      instruction: "Reply with exactly: live check ok",
    });
    const taskId = latestTaskId()!;
    const binding = runtime.ledger.operatorBinding(SESSION);
    if (!binding) throw new Error("The first delegation did not create the session's thread");
    threadId = binding.opencodeSessionId;
    const shell = await thread(threadId);
    const terminal = await waitFor("delegate terminal", () => terminalFor(taskId));
    await waitFor("function output", () => outputs.length > 0 || undefined, 10_000);
    return {
      threadId,
      runtimeMode: shell.runtimeMode,
      terminal: terminal.type,
      payload: terminal.payload,
      voiceOutputs: outputs.length,
    };
  });

  await step("steer", async () => {
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: PROVIDER_SESSION,
      providerCallId: "call-steer-task",
      name: "delegate_to_operator",
      instruction: "Run the shell command `sleep 8`, then reply with just: done",
    });
    const taskId = latestTaskId()!;
    await waitFor("command progress", () =>
      events().find((event) => event.taskId === taskId && event.type === "TaskProgress"),
    );
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: PROVIDER_SESSION,
      providerCallId: "call-steer",
      name: "steer_operator",
      instruction: 'Also add the word "steered" to your reply.',
    });
    const terminal = await waitFor("steer terminal", () => terminalFor(taskId));
    return { terminal: terminal.type, payload: terminal.payload };
  });

  await step("question", async () => {
    const taskId = `task-question-${Date.now()}`;
    control.ws.send(
      JSON.stringify(
        command(
          "TaskSteer",
          {
            instruction:
              "Use your structured user-input question tool (request_user_input) to ask me whether I prefer tea or coffee (two options), then reply with just my choice.",
          },
          taskId,
        ),
      ),
    );
    const asked = await waitFor("question", () =>
      events().find((event) => event.taskId === taskId && event.type === "TaskQuestion"),
    );
    const questionId = (asked.payload as { questionId: string }).questionId;
    control.ws.send(
      JSON.stringify(command("QuestionRespond", { questionId, answers: [["Tea"]] }, taskId)),
    );
    const terminal = await waitFor("question terminal", () => terminalFor(taskId));
    return {
      questions: (asked.payload as { questions: unknown }).questions,
      terminal: terminal.type,
      payload: terminal.payload,
    };
  });

  await step("cancel", async () => {
    const taskId = `task-cancel-${Date.now()}`;
    control.ws.send(
      JSON.stringify(
        command(
          "TaskSteer",
          { instruction: "Without using any tools, write a 2000-word essay about lighthouses." },
          taskId,
        ),
      ),
    );
    // A pure-text reply reports no progress items until it finishes, so wait on T3 itself.
    const deadline = Date.now() + 60_000;
    while ((await thread(threadId)).status !== "running") {
      if (Date.now() > deadline) throw new Error("timed out: essay running");
      await Bun.sleep(200);
    }
    await Bun.sleep(1_500);
    control.ws.send(JSON.stringify(command("TaskCancel", {}, taskId)));
    const terminal = await waitFor("cancel terminal", () => terminalFor(taskId));
    await waitFor(
      "operator settled",
      () => !runtime.ledger.operatorSettling() || undefined,
      60_000,
    );
    return { terminal: terminal.type, t3Status: (await thread(threadId)).status };
  });

  await step("hang-up settle", async () => {
    // The clients' End action ends the realtime call; that is the hang-up.
    await fetch(`${base}/v1/openai/calls`, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ sessionId: SESSION, connectionEpoch: epoch }),
    });
    const deadline = Date.now() + 30_000;
    let settled = false;
    while (!settled && Date.now() < deadline) {
      settled = (await thread(threadId)).settled === true;
      if (!settled) await Bun.sleep(1_000);
    }
    return { settled };
  });

  await step("resume and delete", async () => {
    control.ws.close();
    control = socket();
    await control.opened;
    control.ws.send(
      JSON.stringify({
        type: "resume",
        sessionId: SESSION,
        provider: "openai",
        owner: "desktop",
        afterSequence: 0,
      }),
    );
    epoch = (await control.next("session", 30_000)).connectionEpoch;
    const preview = (await (
      await fetch(`${base}/v1/history/deletion-previews`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: { kind: "session", sessionId: SESSION } }),
      })
    ).json()) as { confirmationToken: string };
    control.ws.send(
      JSON.stringify(
        command("HistoryDeleteSession", {
          targetSessionId: SESSION,
          confirmationToken: preview.confirmationToken,
        }),
      ),
    );
    const outcome = await control.next("command", 30_000);
    const shell = await thread(threadId);
    return {
      status: outcome.outcome?.status,
      deletion: outcome.outcome?.deletion?.state,
      archived: shell.archived,
    };
  });
} finally {
  control.ws.close();
  await runtime.close();
  console.log(`errors: ${JSON.stringify(errors)}`);
  console.log(`RESULT=${JSON.stringify(results)}`);
}
