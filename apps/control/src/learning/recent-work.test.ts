import { afterEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { seedWork } from "../learning-executor-fixture.ts";
import { Ledger } from "../ledger.ts";
import { forgetLookedUp, keepLookedUpOut } from "../looked-up-passwords.ts";
import { recordSources } from "../source-labels.ts";
import { startBoundSession } from "../test-support.ts";
import { WorkerResultStore } from "../worker-results.ts";
import { recentWork } from "./recent-work.ts";

const SESSION = "voice-1";
const LONG_AGO = "2020-01-01T00:00:00.000Z";
const AFTER = "2100-01-01T00:00:00.000Z";

let ledger: Ledger;
afterEach(() => {
  ledger.close();
  forgetLookedUp();
});
const open = () => recentWork((ledger = new Ledger(":memory:")).database);

const says = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const calls = (name: string, input: object) => ({
  role: "assistant",
  content: [{ type: "toolCall", id: name, name, arguments: input }],
});
const answers = (toolName: string, text: string, isError = false) => ({
  role: "toolResult",
  toolName,
  isError,
  content: [{ type: "text", text }],
});

/** What she did for a request, in the thread of the chat. */
function did(id: string, ...messages: object[]) {
  const { transcripts } = ledger.brainTranscripts;
  const admission = JSON.stringify({ commandId: id, run: 1, eligible: true });
  transcripts.commit(`${SESSION}/1`, { kind: "admission", payload: admission });
  for (const message of messages)
    transcripts.commit(`${SESSION}/1`, { kind: "message", payload: JSON.stringify({ message }) });
}

/** A worker of a request, which files what it found. */
function worked(agentId: string, taskId: string, worthKeeping: string, ...messages: object[]) {
  const { subagents, database } = ledger;
  const worker = subagents.create({
    agentId,
    voiceSessionId: SESSION,
    threadGeneration: 1,
    agentType: "general",
    taskName: "Look the train up",
    plugins: [],
    model: { instanceId: "openai-codex", model: "fixture", options: [] },
  });
  const results = new WorkerResultStore(database);
  const run = results.begin(worker, { taskId });
  for (const message of messages)
    subagents.transcripts.commit(`subagent:${agentId}`, {
      kind: "message",
      payload: JSON.stringify({ message }),
    });
  return () => results.file(run, { outcome: "answered", decision: "At nine.", worthKeeping }, []);
}

test("a finished request is there with the steps of its workers, and only with its own", () => {
  const work = open();
  seedWork(ledger, "trains", "When does the train to Siena leave?");
  did(
    "trains",
    calls("read_procedure", { name: "italian-trains" }),
    answers("read_procedure", "Ask the planner by station code."),
    says("I am looking."),
  );
  worked(
    "looker",
    "task-trains",
    "The planner takes station codes.",
    calls("public_web_fetch", { url: "https://old.example" }),
    answers("public_web_fetch", "404", true),
  )();
  seedWork(ledger, "music", "Play something");
  did("music", says("Here you go."));

  const { tasks, calls: made } = work.list(LONG_AGO, AFTER);
  expect(made).toEqual([]);
  expect(tasks).toMatchObject([
    {
      id: "trains",
      asked: "When does the train to Siena leave?",
      ended: "completed",
      steps: 2,
      failedSteps: 1,
      workers: 1,
      opened: ["italian-trains"],
      worthKeeping: ["The planner takes station codes."],
    },
    { id: "music", steps: 0, workers: 0, opened: [], worthKeeping: [] },
  ]);
  expect(work.list(tasks.at(-1)!.at, AFTER).tasks).toEqual([]);

  const opened = work.read("trains")!;
  expect(opened.about).toBe("When does the train to Siena leave?");
  expect(opened.steps.map(({ step, by, text }) => [step, by, text])).toEqual([
    [1, undefined, 'calls read_procedure {"name":"italian-trains"}'],
    [2, undefined, "read_procedure answers: Ask the planner by station code."],
    [3, undefined, "I am looking."],
    [4, "worker “Look the train up”", 'calls public_web_fetch {"url":"https://old.example"}'],
    [5, "worker “Look the train up”", "public_web_fetch failed: 404"],
  ]);
  expect(work.read("nothing")).toBeUndefined();
});

test("a worker that ends after its request brings it up again, with the scripts that failed", async () => {
  const work = open();
  seedWork(ledger, "trains");
  const file = worked("looker", "task-trains", "The planner takes station codes.");
  const { subagents } = ledger;
  for (const ok of [false, true]) subagents.appendEvent("looker", SESSION, "codemode_run", { ok });
  const [before] = work.list(LONG_AGO, AFTER).tasks;
  expect(before).toMatchObject({ failedSteps: 1, worthKeeping: [] });

  const since = new Date().toISOString();
  await until(() => new Date().toISOString() > since);
  file();
  const [after] = work.list(since, AFTER).tasks;
  expect(after).toMatchObject({ id: "trains", worthKeeping: ["The planner takes station codes."] });
  expect(after!.at > since).toBe(true);
  expect(work.list(after!.at, AFTER).tasks).toEqual([]);
});

test("nothing from before a Reset is there", async () => {
  const work = open();
  seedWork(ledger, "before");
  const cleared = new Date().toISOString();
  ledger.conversation.clear(SESSION, 0, cleared);
  await until(() => new Date().toISOString() > cleared);
  seedWork(ledger, "after");
  expect(work.list(LONG_AGO, AFTER).tasks.map(({ id }) => id)).toEqual(["after"]);
  expect(work.read("before")).toBeUndefined();
});

test("long work comes in parts, and every step can be read whole", () => {
  const work = open();
  seedWork(ledger, "long");
  const pages = Array.from({ length: 60 }, (_, i) => `${i + 1}: ${"word ".repeat(1_000)}end`);
  did("long", ...pages.map(says));

  const seen: number[] = [];
  let from: number | undefined = 1;
  while (from !== undefined) {
    const part: ReturnType<typeof work.read> = work.read("long", { from });
    seen.push(...part!.steps.map(({ step }) => step));
    from = part!.next;
  }
  expect(seen).toEqual(pages.map((_, i) => i + 1));
  expect(work.read("long")!.steps[0]!.text).toEndWith(`(${pages[0]!.length} characters)`);
  expect(work.read("long", { step: 41 })!.steps).toMatchObject([{ step: 41, text: pages[40] }]);
});

test("work with a password lookup is there, without the password and the PIN", () => {
  const work = open();
  const sessionId = SESSION;
  keepLookedUpOut({ reference: "op://v/pool/password", value: "Marigold-Kiln-58", sessionId });
  keepLookedUpOut({ reference: "op://v/pool/pin", value: "4821", sessionId });
  seedWork(ledger, "pool", "Book lane 4 at the pool");
  did(
    "pool",
    answers("op_resolve_secret", "Marigold-Kiln-58 and 4821"),
    says("I signed in with Marigold-Kiln-58. Lanes open at 7."),
  );
  recordSources(ledger.database, SESSION, "task-pool", [{ kind: "connector", ref: "onepassword" }]);
  seedWork(ledger, "year", "How many came in 4821 visits?");

  const { tasks } = work.list(LONG_AGO, AFTER);
  expect(tasks.map(({ asked }) => asked)).toEqual([
    "Book lane 4 at the pool",
    "How many came in 4821 visits?",
  ]);
  expect(work.read("pool")?.steps.map(({ text }) => text)).toEqual([
    "op_resolve_secret answers: [password] and [password]",
    "I signed in with [password]. Lanes open at 7.",
  ]);
});

test("what the owner keeps out of memory is not there, and what an app began says so", () => {
  const work = open();
  for (const id of ["private", "woken", "mail"]) {
    seedWork(ledger, id);
    did(id, says("Done."));
  }
  const sources = (id: string, from: Parameters<typeof recordSources>[3]) =>
    recordSources(ledger.database, SESSION, `task-${id}`, from);
  sources("private", "kept-out");
  sources("woken", "kept-out");
  sources("mail", [{ kind: "mail" }]);
  ledger.appendEvent(SESSION, ledger.currentSessionConnection(SESSION)!.connectionEpoch, {
    eventId: "woken-by",
    source: "system",
    ingestionPolicy: "exclude",
    taskId: "task-woken",
    type: "TaskAccepted",
    payload: { wake: { from: "messenger", text: "A message came in" } },
  });

  expect(work.list(LONG_AGO, AFTER).tasks.map(({ id }) => id)).toEqual(["woken", "mail"]);
  expect(work.read("private")).toBeUndefined();
  expect(work.read("woken")!.sources).toEqual([{ kind: "outside" }]);
  expect(work.read("mail")!.sources).toEqual([{ kind: "mail" }]);
});

test("a phone call is there with what both said, and how it ended", () => {
  const work = open();
  const epoch = startBoundSession(ledger, "call", "openai", "desktop", {
    voiceSessionId: "call",
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: "call/1",
    directory: "brain",
    agent: "brain",
    providerId: "openai-codex",
    modelId: "fixture",
    variant: "[]",
  });
  for (const [type, text] of [
    ["AssistantTurnFinal", "Is there a table for two?"],
    ["UserTurnFinal", "Only from ten."],
  ] as const) {
    ledger.appendEvent("call", epoch, {
      eventId: text,
      source: "openai",
      ingestionPolicy: "exclude",
      type,
      payload: { turnId: text, text },
    });
    // What others say on a call is kept out of memory.
    recordSources(ledger.database, "call", text, "kept-out");
  }
  ledger.phoneErrands.createErrand({
    errandId: "table",
    originatingSessionId: "call",
    venueName: "Casa",
    normalizedPhone: "+34900111222",
    goal: "Book a table for two",
    state: "active",
  });
  ledger.phoneErrands.recordAttempt({
    attemptId: "first",
    errandId: "table",
    direction: "outbound",
    phoneSessionId: "call",
    startedAt: LONG_AGO,
    endedAt: "2020-01-01T00:02:00.000Z",
    connected: true,
    scrubbedSummary: "They have one from ten.",
  });

  expect(work.list(LONG_AGO, AFTER).calls).toMatchObject([
    { id: "first", about: "Book a table for two", summary: "They have one from ten." },
  ]);
  const { sources, steps } = work.read("first")!;
  expect(steps.map(({ by, text }) => [by, text])).toEqual([
    ["you", "Is there a table for two?"],
    ["the other person", "Only from ten."],
  ]);
  expect(sources).toEqual([{ kind: "phone" }]);
});
