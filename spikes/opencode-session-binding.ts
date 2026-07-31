import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { createOperatorRuntime, Ledger } from "../apps/control/src/index.ts";
import {
  createOpenCodeOperatorManager,
  type OpenCodeOperatorInterface,
  type OpenCodeOperatorManagerContract,
  type OperatorTarget,
} from "../packages/opencode-operator/src/index.ts";

const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
const baseUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const timeoutMs = Number(process.env.OVERSEER_BINDING_TIMEOUT_MS ?? 120_000);

class TrackingManager implements OpenCodeOperatorManagerContract {
  readonly directory: string;
  readonly profile = "development" as const;
  readonly live = new Map<string, OpenCodeOperatorInterface>();
  readonly discarded: string[] = [];

  constructor(private readonly inner: OpenCodeOperatorManagerContract) {
    this.directory = inner.directory;
  }

  async create(voiceSessionId: string, threadGeneration: number) {
    const operator = await this.inner.create(voiceSessionId, threadGeneration);
    this.live.set(operator.target.sessionID, operator);
    return operator;
  }

  async bind(target: OperatorTarget) {
    const operator = await this.inner.bind(target);
    this.live.set(operator.target.sessionID, operator);
    return operator;
  }

  async discard(operator: OpenCodeOperatorInterface) {
    await this.inner.discard(operator);
    this.live.delete(operator.target.sessionID);
    this.discarded.push(operator.target.sessionID);
  }
}

class Inbox {
  readonly socket: WebSocket;
  readonly messages: Record<string, any>[] = [];
  #wake: (() => void) | undefined;

  private constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", (event) => {
      this.messages.push(JSON.parse(String(event.data)) as Record<string, any>);
      this.#wake?.();
      this.#wake = undefined;
    });
  }

  static async open(url: string): Promise<Inbox> {
    const inbox = new Inbox(url);
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        inbox.socket.addEventListener("open", () => resolve(), { once: true });
        inbox.socket.addEventListener("error", () => reject(new Error("WebSocket failed")), {
          once: true,
        });
      }),
      Bun.sleep(timeoutMs).then(() => {
        throw new Error("Timed out opening control WebSocket");
      }),
    ]);
    return inbox;
  }

  async type(type: string): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0]!;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${type}`);
      await Promise.race([
        new Promise<void>((resolve) => {
          this.#wake = resolve;
        }),
        Bun.sleep(50),
      ]);
    }
  }

  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) =>
      this.socket.addEventListener("close", () => resolve(), { once: true }),
    );
    this.socket.close();
    await Promise.race([closed, Bun.sleep(2_000)]);
  }
}

async function until(read: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(100);
  }
}

function taskCommand(
  sessionId: string,
  connectionEpoch: number,
  commandId: string,
  taskId: string,
  marker: string,
) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type: "TaskSteer",
    payload: {
      instruction: `Reply with exactly ${marker} and nothing else. Do not use tools.`,
    },
  } as const;
}

async function connect(
  port: number,
  mode: "start" | "resume",
  sessionId: string,
): Promise<{ inbox: Inbox; epoch: number }> {
  const inbox = await Inbox.open(`ws://127.0.0.1:${port}/v1/control`);
  inbox.socket.send(
    JSON.stringify({
      type: mode,
      sessionId,
      provider: "openai",
      owner: "desktop",
      ...(mode === "resume" ? { afterSequence: 0 } : {}),
    }),
  );
  const session = await inbox.type("session");
  return { inbox, epoch: Number(session.connectionEpoch) };
}

async function expectError(port: number, message: unknown): Promise<string> {
  const inbox = await Inbox.open(`ws://127.0.0.1:${port}/v1/control`);
  try {
    inbox.socket.send(JSON.stringify(message));
    const response = await inbox.type("error");
    return String(response.error?.message ?? "");
  } finally {
    await inbox.close();
  }
}

async function runTask(
  runtime: Awaited<ReturnType<typeof createOperatorRuntime>>,
  inbox: Inbox,
  sessionId: string,
  epoch: number,
  commandId: string,
  taskId: string,
  marker: string,
) {
  const before = runtime.ledger.replay(sessionId, 0).events.length;
  inbox.socket.send(JSON.stringify(taskCommand(sessionId, epoch, commandId, taskId, marker)));
  await until(
    () => runtime.ledger.replay(sessionId, 0).events.at(-1)?.type === "TaskCompleted",
    `${sessionId} terminal result`,
  );
  const events = runtime.ledger.replay(sessionId, 0).events.slice(before);
  const types = events.map(({ type }) => type);
  const final = events.find(({ type }) => type === "AssistantTurnFinal");
  if (
    types[0] !== "TaskAccepted" ||
    types.at(-2) !== "AssistantTurnFinal" ||
    types.at(-1) !== "TaskCompleted" ||
    final?.type !== "AssistantTurnFinal" ||
    final.payload.text.trim() !== marker
  )
    throw new Error(`${sessionId} produced an invalid ordered terminal loop`);
  return types;
}

const temporary = await mkdtemp(join(tmpdir(), "overseer-binding-"));
const ledgerPath = join(temporary, "ledger.sqlite");
const cleanupClient = createOpencodeClient({ baseUrl, directory });
const firstManager = new TrackingManager(
  createOpenCodeOperatorManager(baseUrl, directory, "development"),
);
const allOperators = new Map<string, OpenCodeOperatorInterface>();
let runtime: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;
let ledger: Ledger | undefined;
const sockets: Inbox[] = [];

try {
  const health = await cleanupClient.global.health();
  if (
    health.error ||
    !health.data ||
    !("version" in health.data) ||
    health.data.version !== "1.18.10"
  )
    throw new Error(
      `Expected OpenCode 1.18.10, received ${JSON.stringify(health.data ?? health.error)}`,
    );

  ledger = new Ledger(ledgerPath);
  runtime = await createOperatorRuntime({ ledger, operators: firstManager });
  const sessionA = await connect(runtime.port, "start", "acceptance-voice-a");
  const sessionB = await connect(runtime.port, "start", "acceptance-voice-b");
  sockets.push(sessionA.inbox, sessionB.inbox);
  const loopA = await runTask(
    runtime,
    sessionA.inbox,
    "acceptance-voice-a",
    sessionA.epoch,
    "acceptance-command-a",
    "acceptance-task-a",
    "OVERSEER_BINDING_A",
  );
  const loopB = await runTask(
    runtime,
    sessionB.inbox,
    "acceptance-voice-b",
    sessionB.epoch,
    "acceptance-command-b",
    "acceptance-task-b",
    "OVERSEER_BINDING_B",
  );
  const bindingA = ledger.operatorBinding("acceptance-voice-a")!;
  const bindingB = ledger.operatorBinding("acceptance-voice-b")!;
  if (bindingA.opencodeSessionId === bindingB.opencodeSessionId)
    throw new Error("Two voice sessions shared one OpenCode thread");
  for (const [id, operator] of firstManager.live) allOperators.set(id, operator);

  const duplicateError = await expectError(runtime.port, {
    type: "start",
    sessionId: "acceptance-voice-a",
    provider: "openai",
    owner: "desktop",
  });
  if (!duplicateError.includes("already exists; resume it") || firstManager.discarded.length !== 1)
    throw new Error(
      `Duplicate start did not fail closed and discard its disposable thread: ${JSON.stringify({
        duplicateError,
        discarded: firstManager.discarded.length,
      })}`,
    );

  for (const socket of sockets.splice(0)) await socket.close();
  await runtime.close();
  runtime = undefined;
  ledger.close();
  ledger = undefined;

  const secondManager = new TrackingManager(
    createOpenCodeOperatorManager(baseUrl, directory, "development"),
  );
  ledger = new Ledger(ledgerPath);
  runtime = await createOperatorRuntime({ ledger, operators: secondManager });
  const resumed = await connect(runtime.port, "resume", "acceptance-voice-a");
  sockets.push(resumed.inbox);
  if (
    ledger.operatorBinding("acceptance-voice-a")?.opencodeSessionId !== bindingA.opencodeSessionId
  )
    throw new Error("Resume did not retain the exact recorded OpenCode thread");
  const resumedLoop = await runTask(
    runtime,
    resumed.inbox,
    "acceptance-voice-a",
    resumed.epoch,
    "acceptance-command-a-resumed",
    "acceptance-task-a-resumed",
    "OVERSEER_BINDING_A_RESUMED",
  );
  for (const [id, operator] of secondManager.live) allOperators.set(id, operator);

  const unknownError = await expectError(runtime.port, {
    type: "resume",
    sessionId: "acceptance-unknown",
    provider: "openai",
    owner: "desktop",
  });
  if (!unknownError.includes("Unknown session"))
    throw new Error("Unknown resume did not fail closed");

  const missingOperator = allOperators.get(bindingB.opencodeSessionId)!;
  await firstManager.discard(missingOperator);
  allOperators.delete(bindingB.opencodeSessionId);
  const missingError = await expectError(runtime.port, {
    type: "resume",
    sessionId: "acceptance-voice-b",
    provider: "openai",
    owner: "desktop",
  });
  if (!missingError.includes("session.get"))
    throw new Error("Missing recorded thread did not fail closed");

  console.log(
    JSON.stringify(
      {
        pass: true,
        serverVersion: health.data.version,
        exclusiveThreads: bindingA.opencodeSessionId !== bindingB.opencodeSessionId,
        orderedTaskLoops: [loopA, loopB, resumedLoop],
        restartResumeExact: true,
        failClosed: {
          duplicateStart: true,
          unknownResume: true,
          missingRecordedThread: true,
        },
        disposableDuplicateCleaned: firstManager.discarded.length === 2,
      },
      null,
      2,
    ),
  );
} finally {
  for (const socket of sockets) await socket.close();
  await runtime?.close();
  ledger?.close();
  for (const operator of allOperators.values()) {
    await cleanupClient.session.delete({
      sessionID: operator.target.sessionID,
      directory: operator.target.directory,
    });
  }
  await rm(temporary, { recursive: true, force: true });
}

// The OpenCode SDK keeps its HTTP pool alive after all disposable resources are closed.
process.exit(0);
