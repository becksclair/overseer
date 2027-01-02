/** A chat that goes on with another model, in a new thread with the history of the one before. */
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  reset,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { developmentCollective, task } from "./brain-driver-fixture.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { brainRunReceipt } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { ApprovedCardStore } from "./approved-cards.ts";
import { readStatement } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { CALENDAR_STOPPED } from "./call-calendars.ts";
import { shareHistory } from "./continued-thread.ts";
import { Ledger } from "./ledger.ts";
import { withdrawPointer } from "./leg-reads.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { isWithheldFromMemory } from "./private-memory.ts";
import { saveCall, startSession } from "./main-conversation-fixture.ts";
import { NodeReplWorkerPool } from "./node-repl-worker.ts";
import { OperatorDrivers } from "./operator-drivers.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";
import { REPLY_IS_FOR_VOICE, voiceNoteTag } from "./voice-note.ts";
import { REPORT_RESULT_TOOL_NAME } from "./worker-results.ts";
import { everyCommit, inBothLanes } from "./test-support.ts";

const CHAT = "chat";
const OLD = "gpt-6.1-terra";
const NEW = "gpt-6.3-astra";
/** What a helper finds out in one of its turns. */
const finding = (turn: number) => `Finding number ${turn}`;
const never = () => {
  throw new Error("Nothing may get this far");
};

useBrainDaemon();

/** Helpers that end their turn when the test says so. */
function helpers(ledger: Ledger, directory: string) {
  const answers: (() => void)[] = [];
  const stateDirectory = join(directory, "plugins");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [],
  });
  const brainSubagents = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory(async (_id, _prompt, turn, tools) => {
      await new Promise<void>((resolve) => answers.push(resolve));
      await (tools as OperatorToolBinding).invoke(
        REPORT_RESULT_TOOL_NAME,
        { outcome: "answered", decision: finding(turn), reference: "Fern guide" },
        { toolCallId: "report", sources: [] },
      );
      return "Filed";
    }),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory,
    pluginsRoots: [],
    resolveModel: () => ({ instanceId: "openai-codex", model: OLD, options: [] }),
    allowResults: () => true,
  });
  return { answers, brainSubagents };
}

/** A daemon with one chat, on the ledger at `at` or on a new one. */
async function chat(at?: Uint8Array, options: Partial<OperatorRuntimeOptions> = {}) {
  const { directory, fixture, openLedger, start } = await daemonParts(
    () => ({ kind: "admin", ownedDesktop: true }),
    undefined,
    [NEW],
  );
  const path = join(directory, "chat.sqlite");
  if (at) await Bun.write(path, at);
  const ledger = openLedger("brain", path);
  const { answers, brainSubagents } = helpers(ledger, directory);
  const { runtime } = await start(ledger, undefined, true, undefined, undefined, {
    brainSubagents,
    nodeRepl: inBothLanes(
      new NodeReplWorkerPool({ binaryPath: "node_repl", spawnProcess: never as never }),
    ),
    ...options,
  });
  const owner = await connect(runtime.port!, CHAT, {
    type: at ? "resume" : "start",
    owner: "desktop",
  });
  let isClosed = false;
  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    owner.close();
    await runtime.close();
    await brainSubagents.close();
    ledger.close();
  };
  onCleanup(close);

  const url = `http://127.0.0.1:${runtime.port}/v1/sessions/${CHAT}/operator-model`;
  const generation = () => ledger.operatorGeneration(CHAT)!.threadGeneration;
  const last = () => fixture.requests.at(-1)!;
  return {
    ledger,
    fixture,
    runtime,
    owner,
    answers,
    close,
    generation,
    last,
    model: async () => (await fetch(url)).json(),
    change: (change: object = {}) =>
      fetch(url, {
        method: "PATCH",
        body: JSON.stringify({
          instanceId: "openai-codex",
          model: NEW,
          effort: "medium",
          ...change,
        }),
      }),
    async ask(text: string) {
      const asked = task(CHAT, owner.epoch, crypto.randomUUID(), text);
      owner.send(asked);
      const outcome = () => outcomes(ledger, CHAT).find(({ taskId }) => taskId === asked.taskId);
      expect(await until(outcome)).toMatchObject({ type: "TaskCompleted" });
      return last();
    },
  };
}
type Chat = Awaited<ReturnType<typeof chat>>;

const threads = (ledger: Ledger) =>
  ledger.database
    .query<Record<string, unknown>, []>(`
      SELECT thread_generation AS generation, status, origin, predecessor, model_id AS model
      FROM operator_thread_bindings ORDER BY thread_generation
    `)
    .all();

/** Has the model call a tool, and returns what the tool gave it. */
async function use(at: Chat, name: string, args: Record<string, unknown> = {}) {
  const text = `Use ${name} ${crypto.randomUUID()}`;
  at.fixture.callToolFor(text, name, args);
  return (await at.ask(text)).toolOutputs.at(-1)!;
}

test("a chat goes on with another model, and knows what it did", async () => {
  const at = await chat();
  await at.ask("Ottilie is my aunt");
  await use(at, SESSION_PLAN_UPDATE_TOOL_NAME, {
    expectedRevision: 0,
    ops: [{ op: "add", text: "Write to Ottilie" }],
  });
  const before = at.last();
  expect(before.model).toBe(OLD);

  const changed = await at.change();
  expect(changed.status).toBe(200);
  const model = { model: NEW, effort: "medium", threadGeneration: 2 };
  expect(await changed.json()).toMatchObject(model);
  expect(await at.model()).toMatchObject(model);
  expect(threads(at.ledger)).toEqual([
    { generation: 1, status: "superseded", origin: "session", predecessor: null, model: OLD },
    { generation: 2, status: "active", origin: "model", predecessor: 1, model: NEW },
  ]);

  const has = (threadGeneration: number) =>
    at.ledger.brainTranscripts.hasTurns({ voiceSessionId: CHAT, threadGeneration });
  expect([1, 2, 3].map(has)).toEqual([true, true, false]);

  const next = await at.ask("Who is Ottilie?");
  expect(next).toMatchObject({ model: NEW, reasoningEffort: "medium", toolOutputs: [] });
  expect(next.dialogue[0]).toBe("user: Ottilie is my aunt");
  expect(next.dialogue.join("\n")).toContain(`${SESSION_PLAN_UPDATE_TOOL_NAME} (finished)`);
  expect(next.instructions[0]).toBe(before.instructions[0]);
  expect(await use(at, SESSION_PLAN_READ_TOOL_NAME)).toContain("Write to Ottilie");
});

test("the result of a helper arrives once, before the change or after it", async () => {
  const at = await chat();
  const spawn = () =>
    use(at, "spawn_agent", { task_name: "Ferns", message: "Do ferns need shade?", wait: false });
  const finish = async () => {
    const answer = await until(() => at.answers.shift());
    answer();
    await until(() =>
      at.ledger.subagents.listForSession(CHAT).every(({ status }) => status !== "running"),
    );
  };
  const heard = async (text: string, turn = 1) =>
    (await at.ask(text)).userBlocks.join("\n").split(finding(turn)).length - 1;

  await spawn();
  const held = await at.change();
  expect([held.status, await held.text()]).toEqual([
    400,
    expect.stringContaining("while a background worker is still at it"),
  ]);
  expect(at.generation()).toBe(1);
  await finish();
  expect((await at.change()).status).toBe(200);
  expect(await heard("Anything new?")).toBe(1);
  expect(await heard("And now?")).toBe(0);

  await at.change({ model: OLD });
  expect(at.generation()).toBe(3);
  expect(await heard("Anything new since?")).toBe(0);
  // The helper goes on for the thread that has its result.
  const [ferns] = at.ledger.subagents.listForSession(CHAT, { threadGeneration: 3 });
  await use(at, "send_input", { target: ferns!.agentId, message: "And moss?", wait: false });
  await finish();
  expect(await heard("And the moss?", 2)).toBe(1);
});

test("the usual model of a chat is the one that it has now, with the effort in Settings", async () => {
  const { answerForClaude } = OperatorDrivers.prototype;
  let usual: Parameters<typeof answerForClaude>[0] | undefined;
  const spied = spyOn(OperatorDrivers.prototype, "answerForClaude").mockImplementation(
    (given) => void (usual = given),
  );
  onCleanup(() => spied.mockRestore());
  const at = await chat();
  const has = (model: string, value: string) =>
    expect(usual!(`${CHAT}/9`)).toEqual({
      instanceId: "openai-codex",
      model,
      options: [{ id: "reasoningEffort", value }],
    });
  const { revision, settings } = at.ledger.defaultSettings();
  at.ledger.updateDefaultSettings(revision, {
    ...settings,
    operator: { ...settings.operator, options: [{ id: "reasoningEffort", value: "low" }] },
  });
  // Before the work has a thread, and with one.
  has(OLD, "low");
  await at.ask("Ottilie is my aunt");
  has(OLD, "low");
  // Settings still names the model from before.
  expect((await at.change()).status).toBe(200);
  has(NEW, "medium");
});

test("the model stays while something still needs the thread", async () => {
  const at = await chat();
  await at.ask("Hello");
  for (const change of [
    // The effort alone is set in Settings.
    { model: OLD },
    { model: "another-model" },
    { effort: "extreme" },
    { instanceId: "fireworks" },
  ])
    expect((await at.change(change)).status).toBe(400);

  at.fixture.pause();
  at.owner.send(task(CHAT, at.owner.epoch, "long", "Something long"));
  await at.fixture.paused();
  expect((await at.change()).status).toBe(400);
  at.fixture.resume();
  await until(() => outcomes(at.ledger, CHAT).length === 2);
  expect(threads(at.ledger)).toHaveLength(1);
  expect((await at.change()).status).toBe(200);
});

test("the model stays during a call", async () => {
  const at = await chat(undefined, { openAiRealtime: new FakePhoneRealtime() });
  await openCall(at.runtime, CHAT, at.owner.epoch, { sessionChannel: "standard" });
  const refused = await at.change();
  expect([refused.status, await refused.text()]).toEqual([
    400,
    expect.stringContaining("End the call before changing the model"),
  ]);
  expect(threads(at.ledger)).toHaveLength(1);
});

test("the model stays while a call is being set up", async () => {
  const mayConnect = Promise.withResolvers<void>();
  const isAsked = Promise.withResolvers<void>();
  class Slow extends FakePhoneRealtime {
    override async createCall(input: Parameters<FakePhoneRealtime["createCall"]>[0]) {
      isAsked.resolve();
      await mayConnect.promise;
      return super.createCall(input);
    }
  }
  const at = await chat(undefined, { openAiRealtime: new Slow() });
  const opened = openCall(at.runtime, CHAT, at.owner.epoch, { sessionChannel: "standard" });
  await isAsked.promise;
  const refused = await at.change();
  mayConnect.resolve();
  expect([refused.status, await refused.text()]).toEqual([
    400,
    expect.stringContaining("End the call before changing the model"),
  ]);
  await opened;
  expect(threads(at.ledger)).toHaveLength(1);
});

test("she is still told what became of a card that was approved before the change", async () => {
  const first = await chat();
  await first.ask("Hello");
  new ApprovedCardStore(first.ledger.database).add({
    approvalId: "card",
    sessionId: CHAT,
    threadGeneration: 1,
    taskId: "task",
    plugin: "messenger",
    tool: "send",
    sendsMessage: true,
    at: 1,
    since: 1,
    state: "unknown",
    matches: ["one"],
  });
  const saved = first.ledger.database.serialize();
  await first.close();

  const at = await chat(saved);
  expect((await at.change()).status).toBe(200);
  const told = async (text: string) => {
    const { userBlocks, unspoken } = await at.ask(text);
    return [...userBlocks, unspoken].join("\n");
  };
  expect(await told("Did it go out?")).toContain(
    'the owner approved the message through "messenger"',
  );
});

test("a call in the new thread can use the computer", async () => {
  const at = await chat(undefined, {
    openAiRealtime: new FakePhoneRealtime(),
    desktop: {
      installed: () => true,
      open: never,
      preview: { start: () => {}, stop: () => {}, latest: () => undefined },
    },
  });
  await at.ask("Hello");
  expect((await at.change()).status).toBe(200);
  await openCall(at.runtime, CHAT, at.owner.epoch, { sessionChannel: "standard" });
  const ids = { voiceSessionId: CHAT, providerSessionId: `rtc_${CHAT}` };
  expect(at.runtime.engageDesktop(ids)).toBe(true);
});

test("what is withdrawn later goes from the new thread too, and only that", async () => {
  const at = await chat();
  startSession(at.ledger, "source");
  const { pointerId } = saveCall(at.ledger, "source", "a surprise", {
    summary: "A marzipan boat",
    sources: [],
  });
  await at.ask("Ottilie is my aunt");
  await use(at, "peek_context", { pointerId });
  const reads = () =>
    at.ledger.database
      .query<{ thread: string; after: number }, []>(
        "SELECT thread_id AS thread, after_sequence AS after FROM leg_reads ORDER BY thread_id",
      )
      .all();
  const { after } = reads()[0]!;
  await at.change();
  // The new thread has fewer records before the point where it was read.
  const place = reads()[1]!.after;
  expect(reads()).toEqual([
    { thread: "chat/1", after },
    { thread: "chat/2", after: place },
  ]);
  expect(place).toBeLessThan(after);
  await at.ask("Go on");
  withdrawPointer(at.ledger.database, pointerId);
  expect(reads()).toEqual([]);
  expect((await at.ask("What do you know?")).dialogue[0]).toBe("user: Ottilie is my aunt");
});

/** A memory that begins to save once `save` is called. Only what is said from now on is for it. */
function memoryOf(at: Chat) {
  const bank = developmentCollective();
  const errors: unknown[] = [];
  const memory = configureHindsight(
    at.ledger.database,
    bank.environment,
    (error: unknown) => void errors.push(error),
    "development",
    bank.transport,
  )!;
  const words = () => bank.records.map((r) => readStatement(r.text, r).text);
  return {
    async save(last: string) {
      const stop = startLedgerCapture(at.ledger, memory, () => void errors.push("not started"));
      await until(() => words().includes(last));
      await stop();
      await memory.close();
      expect(errors).toEqual([]);
      return words().filter((text) => !text.startsWith("Use "));
    },
  };
}

test("memory gets every turn once, and nothing that draws on what is kept out", async () => {
  const at = await chat();
  const memory = memoryOf(at);
  await at.ask("Ottilie is my aunt");
  await at.change();
  await at.ask("She likes herons");
  startSession(at.ledger, "source");
  const { pointerId } = saveCall(at.ledger, "source", "a surprise", {
    summary: "A marzipan boat",
    sources: null,
  });
  await use(at, "peek_context", { pointerId });
  await at.change({ model: OLD });
  await at.ask("What was that about?");

  expect(await memory.save("What was that about?")).toEqual([
    "Ottilie is my aunt",
    "Echo: Ottilie is my aunt",
    "She likes herons",
    "Echo: She likes herons",
    "What was that about?",
  ]);
});

test("a conversation that leaves memory after the change leaves it with all its threads", async () => {
  const at = await chat();
  await at.ask("Ottilie is my aunt");
  await at.change();
  const withheld = () =>
    [1, 2].map((threadGeneration) =>
      isWithheldFromMemory(at.ledger, { sessionId: CHAT, threadGeneration }),
    );
  expect(withheld()).toEqual([false, false]);
  at.ledger.conversation.withhold(CHAT);
  expect(withheld()).toEqual([true, true]);
});

test("a memory that is turned on after the change gets nothing from before", async () => {
  const at = await chat();
  await at.ask("Ottilie is my aunt");
  await at.change();
  await at.ask("She likes herons");
  const memory = memoryOf(at);
  await at.ask("She lives by the sea");
  expect(await memory.save("Echo: She lives by the sea")).toEqual([
    "She lives by the sea",
    "Echo: She lives by the sea",
  ]);
});

test("a chat that has said nothing yet can change its model", async () => {
  const at = await chat();
  expect((await at.change()).status).toBe(200);
  expect(await at.ask("Hello")).toMatchObject({ model: NEW, dialogue: ["user: Hello"] });
});

test("a Reset before the change counts for it, and one after it leaves nothing of it", async () => {
  const at = await chat();
  const starts = () =>
    at.ledger.database
      .query<{ start: number }, []>(`
        SELECT context_start_sequence AS start FROM operator_thread_bindings
        ORDER BY thread_generation
      `)
      .all()
      .map(({ start }) => start);
  await at.ask("The boiler is broken");
  at.owner.send(reset(CHAT, at.owner.epoch, "first", 1));
  await until(() => at.generation() === 2);
  await at.ask("Ottilie is my aunt");
  await at.change();
  const [first, afterReset, afterChange] = starts();
  expect(afterReset).toBeGreaterThan(first!);
  expect(afterChange).toBe(afterReset!);
  expect((await at.ask("Go on")).dialogue[0]).toBe("user: Ottilie is my aunt");
  at.owner.send(reset(CHAT, at.owner.epoch, "clear", 3));
  await until(() => at.generation() === 4);
  expect((await at.ask("Who is Ottilie?")).dialogue).toEqual(["user: Who is Ottilie?"]);
});

test("a stop before or after the change leaves a chat that knows everything", async () => {
  const at = await chat();
  await at.ask("Ottilie is my aunt");
  await use(at, SESSION_PLAN_UPDATE_TOOL_NAME, {
    expectedRevision: 0,
    ops: [{ op: "add", text: "Write to Ottilie" }],
  });
  await use(at, "spawn_agent", { task_name: "Ferns", message: "Shade?", wait: false });
  (await until(() => at.answers.shift()))();
  await until(() =>
    at.ledger.subagents.listForSession(CHAT).every(({ status }) => status !== "running"),
  );
  const before = at.ledger.database.serialize();
  const commits = everyCommit(at.ledger.database);
  expect((await at.change()).status).toBe(200);
  commits.stop();
  await at.close();

  // The change is one commit, so there is nothing in between.
  expect(commits.copies).toHaveLength(1);
  for (const [index, copy] of [before, ...commits.copies].entries()) {
    const again = await chat(copy);
    expect(again.generation()).toBe(index + 1);
    expect(threads(again.ledger).filter(({ status }) => status === "active")).toHaveLength(1);
    const { dialogue, unspoken, model } = await again.ask("Who is Ottilie?");
    expect(model).toBe([OLD, NEW][index]!);
    expect(dialogue[0]).toBe("user: Ottilie is my aunt");
    expect(unspoken.split(finding(1))).toHaveLength(2);
    expect(await use(again, SESSION_PLAN_READ_TOOL_NAME)).toContain("Write to Ottilie");
    await again.close();
  }
});

/** Rows that belong to thread 1 of the chat, one of each kind of open work and some that is over. */
function openWork(ledger: Ledger) {
  const { database } = ledger;
  const scope = (taskId: string) => JSON.stringify([CHAT, taskId, "dispatch", 1]);
  database.exec("PRAGMA foreign_keys = OFF");
  database.exec(`
    INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
      instance_id, model, thread_id, state, created_at)
    VALUES ('job', '${CHAT}', 1, 'local', 'project', 'test', 'model', 'thread', 'open', 1);
    INSERT INTO approved_cards (approval_id, voice_session_id, thread_generation, task_id, plugin,
      tool, sends_message, approved_at, state, since, matches, is_own_tool, is_untracked)
    VALUES ('card', '${CHAT}', 1, 'task', 'messenger', 'send', 1, 1, 'done', 1, '[]', 0, 0);
    INSERT INTO daemon_reminder_creates (approval_id, dispatch_id, session_id, owner_id, scope_key,
      title, run_at, timezone, created_at, expires_at, status, reminder_id)
    VALUES ('made', 'one', '${CHAT}', 'owner', '${scope("made")}', 'Air the tent', 1, 'UTC', 1, 1,
        'created', 'reminder'),
      ('waits', 'two', '${CHAT}', 'owner', '${scope("waits")}', 'Air the tent', 1, 'UTC', 1, 1,
        'pending', NULL);
    INSERT INTO late_outcome_candidates (candidate_id, session_id, delegation_id, task_id,
      terminal_event_sequence, policy_version, thread_generation, context_epoch, outcome_kind,
      terminal_kind, information, information_utf8_bytes, state, created_at, updated_at, claimed_at)
    VALUES ('untold', '${CHAT}', 'a', 'a', 3, 1, 1, 1, 'search', 'TaskCompleted', 'One kayak.', 10,
        'hidden', '2026-01-01', '2026-01-01', NULL),
      ('told', '${CHAT}', 'b', 'b', 4, 1, 1, 1, 'search', 'TaskCompleted', 'Two kayaks.', 11,
        'presented', '2026-01-01', '2026-01-01', '2026-01-01');
    INSERT INTO client_deliveries (delivery_id, session_id, recipient_id, owner, connection_epoch,
      thread_generation, context_epoch, cursor, kind, payload_json, created_at, acknowledged_at)
    VALUES ('sent', '${CHAT}', 'mac', 'desktop', 1, 1, 1, 1, 'late_outcome', '{}', '2026-01-01', NULL),
      ('arrived', '${CHAT}', 'mac', 'desktop', 1, 1, 1, 2, 'late_outcome', '{}', '2026-01-01',
        '2026-01-01');
  `);
  database.exec("PRAGMA foreign_keys = ON");
  ledger.phoneErrands.createErrand({
    errandId: "vet",
    originatingSessionId: CHAT,
    venueName: "Vet",
    normalizedPhone: "+12025550123",
    goal: "Book a visit",
    state: "awaiting_owner_input",
  });
  database.run("UPDATE phone_errands SET brief_json = '{\"originatingGeneration\":1}'");
}

const placeOfWork = ({ database }: Ledger) =>
  Object.fromEntries(
    database
      .query<{ id: string; at: string | number }, []>(`
        SELECT job_id AS id, thread_generation AS at FROM coding_worker_jobs
        UNION ALL SELECT approval_id, thread_generation FROM approved_cards
        UNION ALL SELECT approval_id, scope_key ->> '$[3]' FROM daemon_reminder_creates
        UNION ALL SELECT errand_id, brief_json ->> '$.originatingGeneration' FROM phone_errands
        UNION ALL SELECT candidate_id, thread_generation || '/' || context_epoch
          FROM late_outcome_candidates
        UNION ALL SELECT delivery_id, thread_generation || '/' || context_epoch
          FROM client_deliveries
      `)
      .all()
      .map(({ id, at }) => [id, at]),
  );

test("what is open goes along, and what is over stays", async () => {
  const at = await chat();
  await at.ask("Hello");
  openWork(at.ledger);
  const before = placeOfWork(at.ledger);
  at.ledger.database.run("UPDATE phone_errands SET state = 'dialing'");
  const held = await at.change();
  expect([held.status, await held.text()]).toEqual([
    400,
    expect.stringContaining("while a phone call is being made for the owner"),
  ]);
  expect(placeOfWork(at.ledger)).toEqual(before);

  at.ledger.database.run("UPDATE phone_errands SET state = 'awaiting_owner_input'");
  expect((await at.change()).status).toBe(200);
  const { contextEpoch } = at.ledger.operatorGeneration(CHAT)!;
  expect(placeOfWork(at.ledger)).toEqual({
    job: 2,
    card: 2,
    made: 2,
    waits: 1,
    vet: 2,
    untold: `2/${contextEpoch}`,
    told: "1/1",
    sent: `2/${contextEpoch}`,
    arrived: "1/1",
  });
});

test("a change that fails leaves the thread as it was", async () => {
  const at = await chat();
  await at.ask("Ottilie is my aunt");
  openWork(at.ledger);
  const before = [threads(at.ledger), placeOfWork(at.ledger)];
  // The last step of all.
  at.ledger.database.exec(`
    CREATE TRIGGER broken BEFORE UPDATE OF opencode_session_id ON operator_thread_bindings
    BEGIN SELECT RAISE(ABORT, 'disk full'); END
  `);
  expect((await at.change()).status).toBe(400);
  expect([threads(at.ledger), placeOfWork(at.ledger)]).toEqual(before);
  expect((await at.ask("Who is Ottilie?")).dialogue[0]).toBe("user: Ottilie is my aunt");
});

const said = (role: string, text: string) => ({
  kind: "message",
  payload: JSON.stringify({ message: { role, content: [{ type: "text", text }], timestamp: 0 } }),
});

const textsOf = (record: { payload: string }) =>
  (JSON.parse(record.payload) as { message: { content: { text: string }[] } }).message.content.map(
    ({ text }) => text,
  );

test("the first thread of the chat has what the work read at the same place", () => {
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  startSession(ledger, CHAT);
  startSession(ledger, "phone");
  const tag = voiceNoteTag(CHAT);
  const old = [
    said("system", "Prompt"),
    said("user", "Is Sunday free?"),
    said("assistant", `Teo wrote.\n<${tag}>Whether Sunday is free</${tag}>`),
    said("user", "What did I say on the phone?"),
    said("assistant", `<${tag}></${tag}>`),
    said("assistant", "The herons are back."),
  ];
  // A read of another session after so many records, which the copy keeps one for one.
  for (const after of [2, 3, 4, 6])
    ledger.database.run("INSERT INTO leg_reads VALUES (?, ?, ?, 'phone', ?, 0)", [
      CHAT,
      `${CHAT}/1`,
      after,
      `read-${after}`,
    ]);
  shareHistory(ledger.database, { sessionId: CHAT, from: 1, to: 2 }, () => ({
    records: old,
    placeOf: (count) => count,
  }));
  const copied = ledger.brainTranscripts.transcripts
    .load(`${CHAT}/2`)
    .map(({ payload }) => JSON.parse(payload).message?.content[0].text as string);
  const lastBefore = (after: number) => {
    const { place } = ledger.database
      .query<{ place: number }, [string, string]>(
        "SELECT after_sequence AS place FROM leg_reads WHERE thread_id = ? AND pointer_id = ?",
      )
      .get(`${CHAT}/2`, `read-${after}`)!;
    return copied[place - 1];
  };
  expect(copied).toHaveLength(old.length + 1);
  expect(lastBefore(2)).toBe("Is Sunday free?");
  expect(lastBefore(3)).toContain("left to the voice assistant");
  expect(lastBefore(4)).toBe("What did I say on the phone?");
  expect(lastBefore(6)).toBe("The herons are back.");
  // One that held nothing but an empty note is no message, and the thread can still be read.
  expect(copied.filter((text) => text === undefined)).toHaveLength(1);
  const { transcripts } = ledger.brainTranscripts;
  expect(brainRunReceipt(transcripts.load(`${CHAT}/2`))).toEqual({ admitted: [], open: false });
});

test.each([
  ["before both had a paragraph of their own", " "],
  ["since then", "\n\n"],
])("only what is for the voice goes from what the work was asked %s", (_, between) => {
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  startSession(ledger, CHAT);
  const tag = voiceNoteTag(CHAT);
  // Work that began before this was dropped still has it on record.
  const instruction = `What only the voice assistant should read goes inside <${tag}> and </${tag}>.`;
  const asked = (...calendars: string[]) => [
    `What is <${tag}>?`,
    ["Device context: A phone.", ...calendars, "The end."].join("\n\n"),
    // What was said elsewhere, which the chat counts as told.
    `Said elsewhere:\n\n${JSON.stringify([{ role: "user", text: `What is <${tag}>?` }])}`,
  ];
  const content = asked([CALENDAR_STOPPED, instruction].join(between), REPLY_IS_FOR_VOICE).map(
    (text) => ({
      type: "text",
      text,
    }),
  );
  const payload = JSON.stringify({ message: { role: "user", content, timestamp: 0 } });
  // Without a calendar on the call nothing names the tag.
  const untagged = JSON.stringify({
    message: {
      role: "user",
      content: ["Hello.", `Device context: A phone.\n\n${REPLY_IS_FOR_VOICE}`].map((text) => ({
        type: "text",
        text,
      })),
      timestamp: 0,
    },
  });
  shareHistory(ledger.database, { sessionId: CHAT, from: 1, to: 2 }, () => ({
    records: [
      said("system", "Prompt"),
      { kind: "message", payload },
      { kind: "message", payload: untagged },
    ],
    placeOf: (count) => count,
  }));
  const copied = ledger.brainTranscripts.transcripts.load(`${CHAT}/2`);
  expect(copied.slice(1).map(textsOf)).toEqual([
    asked(CALENDAR_STOPPED),
    ["Hello.", "Device context: A phone."],
  ]);
});
