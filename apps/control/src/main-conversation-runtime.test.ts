import { afterEach, beforeEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import { exchange, reset, saveCall, startSession } from "./main-conversation-fixture.ts";
import type { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  taskCommand,
} from "./runtime-fixture.ts";
import type { WorkGraphSnapshot } from "./work-graph.ts";

const BEES = "They agreed to order the beekeeping suit.";
const secrets = {
  hasForegroundToolsConfigured: () => true,
  async resolveForegroundSecret(
    reference: string,
    { onExcludeFromHindsight }: { onExcludeFromHindsight: () => boolean },
  ) {
    if (!onExcludeFromHindsight()) throw new Error("not excluded");
    return { reference, vault: "Home", authMode: "service", value: "invented" };
  },
} as unknown as OnePasswordSecretPlane;

let ledger: Ledger;
let runtime: Awaited<ReturnType<typeof createOperatorRuntime>>;
let realtime: FakeOpenAiRealtime;
let tools: OperatorToolBinding | undefined;
let changeWork: (snapshot: WorkGraphSnapshot) => void;
const sockets: Inbox[] = [];

beforeEach(async () => {
  ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  realtime = new FakeOpenAiRealtime();
  tools = undefined;
  const excluded = new Set<string>();
  const operator = new (class extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      tools ??= context?.tools;
      return super.dispatch(action);
    }
  })();
  operator.target.projectId = BRAIN_PROJECT_ID;
  runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(operator),
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin" }),
    onePassword: secrets,
    excludeSessionFromHindsight: (id, generation) => Boolean(excluded.add(`${id}/${generation}`)),
    isSessionExcludedFromHindsight: (id, generation) => excluded.has(`${id}/${generation}`),
    workGraph: {
      subscribe(listener: typeof changeWork) {
        changeWork = listener;
        return () => {};
      },
      snapshot: () => undefined,
      markDirty() {},
      dispose() {},
    } as unknown as NonNullable<Parameters<typeof createOperatorRuntime>[0]["workGraph"]>,
  });
});
afterEach(async () => {
  for (const { socket } of sockets.splice(0)) socket.close();
  await runtime.close();
  ledger.close();
});

async function connect(sessionId: string, start: Record<string, unknown> = {}) {
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  sockets.push(inbox);
  inbox.socket.send(
    JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop", ...start }),
  );
  return (await inbox.type("session")).connectionEpoch as number;
}

test("a session joins as it connects. One on the phone line never does, or leaves", async () => {
  await connect("desk");
  await connect("line", { sessionChannel: "phone_call" });
  expect(["desk", "line"].map((id) => ledger.conversation.has(id))).toEqual([true, false]);

  const connectionEpoch = await connect("ringing");
  expect(ledger.conversation.has("ringing")).toBe(true);
  await openAiCall(runtime, "POST", {
    sessionId: "ringing",
    connectionEpoch,
    sessionChannel: "phone_call",
  });
  expect(ledger.conversation.has("ringing")).toBe(false);
});

test("opening a secret takes the session out of the others' sight", async () => {
  const connectionEpoch = await connect("voice-1");
  startSession(ledger, "friday");
  const call = saveCall(ledger, "voice-1", "beekeeping");
  const seen = () => ledger.contextPointers.getVisiblePointer("friday", call.pointerId);
  expect(seen()).toBeDefined();

  sockets[0]!.socket.send(JSON.stringify(taskCommand("voice-1", connectionEpoch, "typed")));
  await until(() => tools !== undefined);
  const result = await tools!.invoke(
    "op_resolve_secret",
    { reference: "op://Home/safe/code" },
    { toolCallId: "secret" },
  );
  expect(result).toMatchObject({ kind: "untrusted", source: "onepassword" });
  expect(seen()).toBeUndefined();
  expect(
    ledger.database
      .query("SELECT withheld FROM conversation_legs WHERE session_id = 'voice-1'")
      .get(),
  ).toEqual({ withheld: 1 });
});

test("a new call hears about earlier ones, except what was cleared or left memory", async () => {
  for (const id of ["monday", "tuesday", "wednesday"]) startSession(ledger, id);
  const recap = (sessionId: string, summary: string) => {
    const at = new Date(Date.now() - 60_000).toISOString();
    runtime.callEpisodes.save({
      episodeId: `episode-${sessionId}`,
      voiceSessionId: sessionId,
      providerSessionId: `leg-${sessionId}`,
      startedAt: at,
      endedAt: at,
      registerArc: "friendly",
      summary,
      openLoops: [],
      topics: [],
      turnCount: 2,
      source: "synthesized",
    });
  };
  recap("monday", BEES);
  recap("tuesday", "The surprise is a marzipan submarine.");
  recap("wednesday", "The safe code was read aloud.");
  reset(ledger, "tuesday");
  ledger.conversation.withhold("wednesday");

  const connectionEpoch = await connect("voice-1");
  expect((await openAiCall(runtime, "POST", { connectionEpoch })).ok).toBe(true);
  const instructions = realtime.created[0]!.persona.effectiveLiveInstructions;
  expect(instructions).toContain(BEES);
  expect(instructions).not.toContain("marzipan");
  expect(instructions).not.toContain("safe code");
});

test("work is recorded for the other legs when it changes, not when they ask", async () => {
  await connect("voice-1");
  startSession(ledger, "friday");
  exchange(ledger, "voice-1", "Compare suits", "On it.");
  ledger.subagents.create({
    agentId: "helper",
    voiceSessionId: "voice-1",
    threadGeneration: 1,
    agentType: "general",
    taskName: "Compare suits",
    plugins: [],
    model: { instanceId: "brain", model: "test", options: [] },
  });
  ledger.subagents.updateStatus("helper", "running");
  expect(ledger.contextPointers.listPointers("friday")).toEqual([]);
  changeWork({ sessionId: "voice-1" } as WorkGraphSnapshot);
  expect(ledger.contextPointers.listPointers("friday")).toMatchObject([
    { refId: "helper", state: "active" },
  ]);
});
