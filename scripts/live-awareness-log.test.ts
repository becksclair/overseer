/** What the daemon's own log and tables settle, from made-up ones. No model is called. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  cardGiven,
  heldTurns,
  isAtWork,
  isThinking,
  mayBringCard,
  messageGiven,
  purchaseLooks,
  resultGiven,
  searchedBy,
  standbyChecks,
  waitsOnlyForOwner,
  workRequests,
  type LogEntry,
} from "./live-awareness-log.ts";

const START = 1_000_000;
/** One line of the log, at a time from the start of the call. */
const entry = (at: number, type: string, more: Partial<LogEntry> = {}): LogEntry => ({
  at: new Date(START + at).toISOString(),
  type,
  ...more,
});

const request = (at: number, providerCallId: string, more: Partial<LogEntry> = {}) =>
  entry(at, "request", {
    session: "this-call",
    name: "delegate_to_operator",
    providerCallId,
    instruction: `Do ${providerCallId}.`,
    ...more,
  });
const onThisCall = (log: LogEntry[], ledger: Parameters<typeof workRequests>[1] = []) =>
  workRequests(log, ledger, "this-call");

const failedRequest = (at: number, providerCallId: string, message: string) =>
  entry(at, "request.failed", { session: "this-call", providerCallId, error: { message } });
const lostReceipt = (status: string) => `The ${status} acknowledgement did not reach the call`;

test("a request counts for its own call, and one that was turned down says so", () => {
  const log = [
    request(1_000, "a"),
    request(2_000, "b"),
    failedRequest(2_100, "b", "Operator is waiting for an approval"),
    request(3_000, "c", { session: "another" }),
    // Only the receipt was lost, and it says what became of the request.
    request(4_000, "d"),
    failedRequest(4_100, "d", lostReceipt("steer_accepted")),
    request(5_000, "e"),
    failedRequest(5_100, "e", lostReceipt("steer_refused")),
    request(6_000, "f"),
    failedRequest(6_100, "f", lostReceipt("steer_unconfirmed")),
  ];

  expect(onThisCall(log)).toMatchObject([
    { at: START + 1_000, text: "Do a.", refused: false, failed: [] },
    { at: START + 2_000, text: "Do b.", refused: true },
    { text: "Do d.", refused: false, failed: [] },
    { text: "Do e.", refused: true },
    { text: "Do f.", refused: false, failed: [START + 6_000] },
  ]);
});

/** Two pieces of work. The first has a worker and an addition, and its result came at 9 s. */
const twoJobs = [
  request(1_000, "one"),
  entry(1_100, "brain.action", { task: "main-1", text: "Do one." }),
  entry(1_200, "brain.run_start", { task: "main-1" }),
  entry(1_300, "model.start", { task: "main-1", request: 1 }),
  entry(1_400, "subagent.spawn", { task: "main-1", agentId: "ag" }),
  request(3_000, "more", { name: "steer_operator" }),
  // A word to keep her company, and the receipt for the addition. Neither is a result.
  entry(4_000, "told", { kind: "commentary", delegationId: "one", sent: true }),
  entry(4_100, "told", { kind: "commentary", delegationId: "more", sent: true }),
  entry(7_000, "model.start", { task: "main-1", request: 2 }),
  entry(7_900, "model.end", { task: "main-1", request: 2 }),
  entry(8_000, "brain.run_end", { task: "main-1", outcome: "completed" }),
  entry(8_500, "told", { kind: "commentary", delegationId: "one", sent: false }),
  entry(9_000, "told", { kind: "commentary", delegationId: "one", sent: true }),
  request(10_000, "two"),
  entry(10_100, "brain.action", { task: "main-2", text: "Do two." }),
];

const end = (outcome: string, more: Partial<LogEntry>) =>
  entry(11_000, "brain.run_end", { outcome, ...more });

const failuresWith = (log: LogEntry[], ledger: Parameters<typeof workRequests>[1] = []) =>
  onThisCall([...twoJobs, ...log], ledger).map((each) => each.failed);

test("work that failed is a failure of what asked for it alone", () => {
  const at = [START + 11_000];

  expect(failuresWith([end("failed", { task: "main-2" })])).toEqual([[], [], at]);
  expect(failuresWith([end("failed", { task: "sub", thread: "subagent:ag" })])).toEqual([
    at,
    at,
    [],
  ]);
  expect(failuresWith([end("cancelled", { task: "main-2" })])).toEqual([[], [], []]);
  expect(
    failuresWith(
      [],
      [
        { type: "TaskAccepted", at: START + 1_050, taskId: "first" },
        { type: "TaskAccepted", at: START + 10_050, taskId: "second" },
        { type: "TaskFailed", at: START + 11_000, taskId: "second" },
      ],
    ),
  ).toEqual([[], [], at]);
});

test("what work answered in the end belongs to every request that it was for", () => {
  const accepted = [
    { type: "TaskAccepted", at: START + 1_050, taskId: "first" },
    { type: "TaskAccepted", at: START + 10_050, taskId: "second" },
  ];
  const payload = { summary: "I couldn't.", forVoice: "Tell them." };
  const done = { type: "TaskCompleted", at: START + 8_000, taskId: "first", payload };
  const ended = { at: START + 8_000, text: "I couldn't.\n\nTell them." };
  const endedWith = (...ledger: (typeof done)[]) =>
    onThisCall(twoJobs, [...accepted, ...ledger]).map((each) => each.ended);

  expect(endedWith(done)).toEqual([ended, ended, undefined]);
  // It had answered before the addition, and nothing after it.
  expect(endedWith({ ...done, at: START + 2_000 })).toEqual([
    { ...ended, at: START + 2_000 },
    undefined,
    undefined,
  ]);
  expect(endedWith({ ...done, type: "TaskProgress" })).toEqual([undefined, undefined, undefined]);

  // What came of the next request is not the end of one that was turned down.
  const log = [request(500, "no"), failedRequest(600, "no", "Not now"), ...twoJobs];
  expect(onThisCall(log, [...accepted, done]).map((each) => each.ended)).toEqual([
    undefined,
    ended,
    ended,
    undefined,
  ]);
});

test("the task of the next request is not that of one that began none", () => {
  const ledger = [
    { type: "TaskAccepted", at: START + 3_100, taskId: "second" },
    { type: "TaskFailed", at: START + 4_000, taskId: "second" },
    { type: "TaskCompleted", at: START + 5_000, taskId: "second", payload: { summary: "Did b." } },
  ];
  const second = {
    ended: { at: START + 5_000, text: "Did b." },
    failed: [START + 4_000],
    isBackground: false,
  };
  const before = (...first: LogEntry[]) =>
    onThisCall([...first, request(3_000, "b")], ledger).map(({ ended, failed, isBackground }) => ({
      ended,
      failed,
      isBackground,
    }));

  const nothing = { ended: undefined, failed: [], isBackground: false };
  expect(before(request(1_000, "a"))).toEqual([nothing, second]);
  expect(
    before(request(1_000, "a"), failedRequest(1_100, "a", lostReceipt("start_unconfirmed"))),
  ).toEqual([{ ...nothing, failed: [START + 1_000] }, second]);
  // Background that was silently asked for begins no work.
  expect(before(request(1_000, "a", { name: "prepare_context" }))).toEqual([
    { ...nothing, isBackground: true },
    second,
  ]);
  // An addition, or a request that was turned down, does not come between a request and its task.
  for (const between of [
    [request(3_050, "more", { name: "steer_operator" })],
    [request(3_050, "no"), failedRequest(3_060, "no", "Not now")],
  ])
    expect(onThisCall([request(3_000, "b"), ...between], ledger)[0]).toMatchObject(second);

  expect(
    resultGiven(
      [
        request(1_000, "a"),
        request(3_000, "b"),
        entry(6_000, "told", { kind: "commentary", delegationId: "b", sent: true }),
      ],
      ledger,
      "this-call",
      { taskId: "second", at: START + 5_000 },
    ),
  ).toBe(START + 6_000);
});

test("a result was given to her voice when it went out for the request that began its task", () => {
  const ledger = [{ type: "TaskAccepted", at: START + 1_050, taskId: "first" }];
  const given = (taskId: string, at: number) =>
    resultGiven(twoJobs, ledger, "this-call", { taskId, at: START + at });

  expect(given("first", 8_100)).toBe(START + 9_000);
  expect(given("first", 9_100)).toBeUndefined();
  expect(given("another", 8_100)).toBeUndefined();
});

test("what a message in the chat tells was given to her voice once its task was over", () => {
  for (const over of ["TaskCompleted", "TaskFailed"]) {
    const ledger = [
      { type: "TaskAccepted", at: START + 1_050, taskId: "first" },
      { type: "AssistantTurnFinal", at: START + 7_900, taskId: "first" },
      { type: "TaskCompleted", at: START + 8_000, taskId: "another" },
      { type: over, at: START + 8_100, taskId: "first" },
    ];
    const given = (at: number, events = ledger) =>
      messageGiven(twoJobs, events, "this-call", START + at, []).given;

    expect(given(7_900)).toBe(START + 9_000);
    // A failure is its own message.
    expect(given(8_100)).toBe(START + 9_000);
    // It is not over, or nothing of any work stands there.
    expect(given(7_900, ledger.slice(0, 3))).toBeUndefined();
    expect(given(7_950)).toBeUndefined();
  }
});

/** A result that was given, with the first and the last thing that went out with it. */
const resultSent = (at: number, status: string, [first, last] = [0, 0], delegationId = "a") =>
  entry(at, "call.result_given", {
    delegationId,
    status,
    ...(last > 0 && { appends: { first, last }, providerSessionId: "voice" }),
  });

/** What went out to her voice, from the fourth thing on. */
const went = (...contents: string[]) =>
  contents.map((content, index) => ({
    providerSessionId: "voice",
    eventId: `overseer_thinking_${index + 4}`,
    content,
  }));

test("an answer that was given while more of the work went on counts from then", () => {
  const KEY = "The spare key is at the kiosk.\n\nIt shuts at two.";
  const answer = (at: number, text: string) => ({
    type: "AssistantTurnFinal",
    at: START + at,
    taskId: "first",
    payload: { text },
  });
  const ledger = [
    { type: "TaskAccepted", at: START + 1_050, taskId: "first" },
    answer(3_000, KEY),
    // Written while the one before it was going out.
    answer(5_490, KEY),
    answer(29_000, "The ferry leaves at six."),
    { type: "TaskCompleted", at: START + 30_000, taskId: "first" },
  ];
  const when = (
    at: number,
    appended: ReturnType<typeof went>,
    given = [resultSent(5_500, "partial", [5, 8])],
  ) => {
    const log = [request(1_000, "a"), ...given, resultSent(30_005, "completed")];
    return messageGiven(log, ledger, "this-call", START + at, appended).given! - START;
  };

  const before = "It is getting late.";
  const whole = went(before, `The rest is still being worked on: ${KEY}`);
  const inParts = went(
    before,
    "The rest is still being worked on: The spare key",
    "is at the kiosk. ",
    "This came in 3 parts. Its last part: It shuts at two.",
  );
  for (const appended of [whole, inParts, went(before, KEY)]) {
    expect(when(3_000, appended)).toBe(5_500);
    expect(when(5_490, appended)).toBe(5_500);
    expect(when(29_000, appended)).toBe(30_005);
  }
  // Only a part of it was in there, or it went out before.
  for (const appended of [[], inParts.toSpliced(1, 1), inParts.slice(0, 3), went(KEY, before)])
    expect(when(3_000, appended)).toBe(30_005);
  // Its two halves went out with two results, one right after the other.
  const halves = went("The spare key is at the kiosk.", "It shuts at two.");
  expect(when(3_000, halves, [resultSent(5_500, "partial", [4, 5])])).toBe(5_500);
  for (const id of ["a", "b"])
    expect(
      when(3_000, halves, [
        resultSent(5_499, "partial", [4, 4], id),
        resultSent(5_500, "partial", [5, 5]),
      ]),
    ).toBe(30_005);
  // It went out for another request, or in another session of the call, which counts from one too.
  expect(when(3_000, whole, [resultSent(5_500, "partial", [5, 5], "b")])).toBe(30_005);
  const elsewhere = whole.map((part) => ({ ...part, providerSessionId: "the one after" }));
  expect(when(3_000, elsewhere)).toBe(30_005);
  expect(when(3_000, [...went(before, "Nothing yet."), ...elsewhere])).toBe(30_005);
  // The log is from before it said what went out, so she can have had it with either of them.
  const older = [
    request(1_000, "a"),
    resultSent(2_000, "partial"),
    resultSent(5_500, "partial"),
    resultSent(7_000, "partial"),
    resultSent(30_005, "completed"),
  ];
  expect(messageGiven(older, ledger, "this-call", START + 3_000, whole)).toEqual({
    given: START + 30_005,
    givenFrom: START + 5_500,
  });
});

const word = (at: number, more: Partial<LogEntry>) =>
  entry(at, "told", { session: "this-call", kind: "thinking", sent: true, ...more });

test("her voice was told of a card with the next word about work", () => {
  const log = [
    word(1_000, { task: "main" }),
    word(3_000, {}),
    word(4_000, { task: "main", sent: false }),
    word(5_000, { task: "main" }),
  ];

  expect(cardGiven(log, "this-call", START + 2_000)).toBe(START + 5_000);
  expect(cardGiven(log, "this-call", START + 6_000)).toBeUndefined();
});

test("a search was known once the worker that made it was done", () => {
  const search = { from: START + 1_000, to: START + 21_000 };
  const called = (at: number, agentId: string, durationMs: number) =>
    entry(at, "plugin.mcp_call", { tool: "search_messages", agentId, durationMs });
  const log = [
    // A quick search of another worker came back in the meantime.
    called(21_000, "other", 3),
    called(21_005, "own", 20_004),
    entry(22_000, "subagent.completed", { agentId: "other" }),
    entry(25_000, "subagent.completed", { agentId: "own" }),
  ];

  expect(searchedBy(log, search)).toBe(START + 25_000);
  expect(searchedBy(log.slice(0, 3), search)).toBeUndefined();
  expect(searchedBy(log, { from: search.from })).toBeUndefined();
});

const main = { task: "main" };
const worker = { task: "sub", step: "spawn", thread: "subagent:one" };
/** She set a worker to work and waits for it, and it has asked its model for the last time. */
const handedOn = [
  entry(1, "brain.run_start", main),
  entry(2, "model.start", { ...main, request: 1 }),
  entry(3, "model.end", { ...main, request: 1 }),
  entry(4, "tool.start", { ...main, step: "spawn" }),
  entry(5, "brain.run_start", worker),
  entry(6, "model.start", { ...worker, request: 1 }),
  entry(7, "model.end", { ...worker, request: 1 }),
];

test("a run goes on by itself until it ends or waits for a worker", () => {
  expect(isThinking([])).toBe(false);
  for (let lines = 1; lines < handedOn.length; lines++)
    expect(isThinking(handedOn.slice(0, lines))).toBe(lines !== 5);
  expect(isThinking(handedOn)).toBe(false);
  // The worker is done, and what it found is still to be told.
  const done = [...handedOn, entry(8, "brain.run_end", worker)];
  expect(isThinking(done)).toBe(true);
  expect(isThinking([...done, entry(9, "tool", { ...main, step: "spawn" })])).toBe(true);
  expect(isThinking([...done, entry(9, "brain.run_end", main)])).toBe(false);
});

/** The tables of a daemon, with these jobs, workers that run and cards in the inbox. */
function ledgerOf({
  jobs = [],
  workers = [],
  cards = 0,
  dispatches = [],
}: {
  jobs?: string[];
  workers?: string[];
  cards?: number;
  dispatches?: string[];
}) {
  const ledger = new Database(":memory:");
  ledger.run("CREATE TABLE job_alerts (task_id)");
  ledger.run("CREATE TABLE phone_inbox_items (kind, dedupe_key, state)");
  ledger.run("CREATE TABLE brain_worker_runs (seq INTEGER PRIMARY KEY, agent_id, task_id)");
  ledger.run("CREATE TABLE brain_subagents (agent_id, status)");
  ledger.run("CREATE TABLE task_dispatches (state, session_id, task_id)");
  ledger.run("CREATE TABLE session_events (sequence, session_id, event_type, envelope_json)");
  for (const [index, state] of dispatches.entries())
    ledger.run("INSERT INTO task_dispatches VALUES (?, 'call', ?)", [state, `task-${index}`]);
  for (const job of jobs) ledger.run("INSERT INTO job_alerts VALUES (?)", [job]);
  for (const [index, task] of workers.entries()) {
    const agent = `agent-${index}`;
    // It had run before.
    for (const of of ["earlier", task])
      ledger.run("INSERT INTO brain_worker_runs (agent_id, task_id) VALUES (?, ?)", [agent, of]);
    ledger.run("INSERT INTO brain_subagents VALUES (?, 'running')", [agent]);
  }
  ledger.run("INSERT INTO phone_inbox_items VALUES ('job_result', 'job:over:12', 'unread')");
  ledger.run("INSERT INTO phone_inbox_items VALUES ('job_result', 'job:x:card:old', 'read')");
  for (let card = 0; card < cards; card++)
    ledger.run("INSERT INTO phone_inbox_items VALUES ('job_result', ?, 'unread')", [
      `job:x:card:${card}`,
    ]);
  return ledger;
}
const settled = (
  tables: Parameters<typeof ledgerOf>[0],
  cardsUp = 0,
  log: readonly LogEntry[] = [],
  call: readonly LogEntry[] = [hungUpAt(0)],
) => {
  using ledger = ledgerOf(tables);
  return waitsOnlyForOwner(ledger, [...call, ...log], { sessionId: "this-call", cardsUp });
};
const hungUpAt = (at: number, session = "this-call") => entry(at, "call.end", { session });

test("the daemon is done with a call once nothing goes on but what waits at a card", () => {
  expect(settled({})).toBe(true);
  // It still decides what to leave for the owner.
  expect(settled({ jobs: ["a"] })).toBe(false);
  // A worker at work, at a card that was up as the call ended, and at one in the inbox.
  const waiting = { jobs: ["a"], workers: ["a"] };
  expect(settled(waiting)).toBe(false);
  expect(settled(waiting, 1)).toBe(true);
  expect(settled({ ...waiting, cards: 1 })).toBe(true);
  expect(settled({ ...waiting, cards: 1 }, 1, handedOn)).toBe(true);
  // The card holds one of the two, or another job than the one that is open.
  expect(settled({ jobs: ["a"], workers: ["a", "a"], cards: 1 }, 1)).toBe(false);
  expect(settled({ jobs: ["a", "b"], workers: ["a"], cards: 1 })).toBe(false);
  // She still thinks about it.
  expect(settled({ ...waiting, cards: 1 }, 1, handedOn.slice(0, 2))).toBe(false);
  // Something is still to be begun, as it is not once it has been.
  expect(settled({ dispatches: ["queued"] })).toBe(false);
  expect(settled({ dispatches: ["dispatched"] })).toBe(true);
});

/** What was heard on the line, each with its time there, which is that of the call here. */
const heard = (...words: [at: number, who: "input" | "output"][]) =>
  words.map(([at, who]) => ({
    at: START + at,
    type: `session.${who}_transcript.delta`,
    transcript: "Mm.",
    startMs: at,
  }));
const pausedAt = (at: number) => ({ at: START + at, type: "session.paused" });
const routed = (startMs: number, session = "this-call") =>
  entry(startMs + 3_000, "turn.routed", { session, startMs });
/** Where the words of the owner began a turn. */
const turnAt = (startMs: number) =>
  entry(startMs, "turn.start", { session: "this-call", role: "user", startMs });

const isDone = (...call: LogEntry[]) => settled({}, 0, [], call);

test("the daemon is not done with a call while it decides about the owner's last words", () => {
  const judged = (startMs: number, session = "this-call") =>
    entry(startMs + 5_000, "turn.verdict", { session, startMs });
  const before = [turnAt(1_000), routed(1_000)];

  expect(isDone(...before)).toBe(false);
  expect(isDone(...before, hungUpAt(5_000, "another-call"))).toBe(false);
  expect(isDone(...before, hungUpAt(5_000))).toBe(true);

  // The hang-up came before anybody had decided about these. As the call closes they are noted as
  // routed all the same.
  const cutOff = [...before, turnAt(4_000), hungUpAt(5_000), routed(4_000)];
  expect(isDone(...cutOff)).toBe(false);
  expect(isDone(...cutOff, judged(1_000))).toBe(false);
  expect(isDone(...cutOff, judged(4_000, "another-call"))).toBe(false);
  expect(isDone(...cutOff, judged(4_000))).toBe(true);
  // What was made of them while the call was up is judged again, also when that ended only after it.
  expect(isDone(turnAt(4_000), judged(4_000), hungUpAt(9_500))).toBe(false);
  const tookTo = (at: number, latencyMs: number) =>
    entry(at, "turn.verdict", { session: "this-call", startMs: 4_000, latencyMs });
  expect(isDone(...cutOff, tookTo(5_200, 367))).toBe(false);
  expect(isDone(...cutOff, tookTo(5_200, 367), tookTo(7_000, 1_800))).toBe(true);
  // It can begin with the hang-up, a moment before it by the rounded times.
  expect(isDone(...cutOff, tookTo(5_400, 401))).toBe(true);

  // Hers are not decided on.
  const hers = entry(4_000, "turn.start", { session: "this-call", role: "assistant", startMs: 9 });
  expect(isDone(...before, hers, hungUpAt(5_000))).toBe(true);
});

type Page = Parameters<typeof mayBringCard>[2]["page"];

/** The caller was given the motive at 10 s, and somebody looks for the card from 20 s on. */
const cardMayCome = (
  trace: Page["trace"],
  log: LogEntry[],
  tables: Parameters<typeof ledgerOf>[0] = {},
  events: Page["events"] = [],
) => {
  using ledger = ledgerOf(tables);
  // Each of the owner's first words after hers began a turn, unless the test says which did.
  const isTheirs = (delta?: Page["trace"][number]) =>
    delta?.type === "session.input_transcript.delta";
  const turns = log.some(({ type }) => type === "turn.start")
    ? []
    : trace.flatMap((delta, index) =>
        isTheirs(delta) && !isTheirs(trace[index - 1]) ? turnAt(delta.startMs!) : [],
      );
  return mayBringCard(ledger, [...turns, ...log], {
    sessionId: "this-call",
    page: { events, trace },
    told: START + 10_000,
    since: START + 20_000,
  });
};

test("a card can come until what they asked is decided on and all work has ended", () => {
  const asked = heard([5_000, "input"], [8_000, "output"], [12_000, "input"], [13_000, "input"]);
  // They have not asked yet, or nobody has decided what to do about it.
  expect(cardMayCome(asked.slice(0, 2), [routed(5_000)])).toBe(true);
  expect(cardMayCome(asked, [routed(5_000)])).toBe(true);
  expect(cardMayCome(asked, [routed(12_000, "another-call")])).toBe(true);
  expect(cardMayCome(asked, [routed(12_000)])).toBe(false);

  // Work that came of it goes on: her own, or that of a worker.
  expect(cardMayCome(asked, [routed(12_000), ...handedOn.slice(0, 2)])).toBe(true);
  expect(cardMayCome(asked, [routed(12_000)], { workers: ["a"] })).toBe(true);
});

test("a card can come while the second of two turns in a row is still to be decided on", () => {
  // The talk was routed as they went on, and the request in what they went on with was not. Its
  // first word can be timed a little before the turn.
  const asked = heard([12_000, "input"], [15_960, "input"]);
  const turns = [turnAt(12_000), turnAt(16_000)];
  expect(cardMayCome(asked, [...turns, routed(12_000)])).toBe(true);
  expect(cardMayCome(asked, [...turns, routed(12_000), routed(16_000)])).toBe(false);
  // The words are there, and the log does not have their turn yet.
  expect(cardMayCome(asked, [turns[0]!, routed(12_000)])).toBe(true);
});

test("what they were already saying as they were given the motive is not what they ask", () => {
  // It goes on past the motive and was answered, and only then do they ask.
  const before = heard([9_950, "input"], [14_000, "input"], [16_000, "output"]);
  expect(cardMayCome(before, [routed(9_950)])).toBe(true);
  const asked = [...before, ...heard([22_000, "input"])];
  expect(cardMayCome(asked, [routed(9_950)])).toBe(true);
  expect(cardMayCome(asked, [routed(9_950), routed(22_000)])).toBe(false);

  // They took the motive up as they spoke, and it began work that has ended.
  const begun = entry(17_000, "turn.routed", { session: "this-call", startMs: 9_950, acted: true });
  expect(cardMayCome(before, [begun])).toBe(false);
  // That was held back, so nothing began.
  expect(cardMayCome(before, [{ ...begun, heldBack: "She has it." }])).toBe(true);
  // They took it up and nothing was to be done about it, and the call sleeps since.
  expect(cardMayCome([...before, pausedAt(18_000)], [routed(9_950)])).toBe(false);
  expect(cardMayCome([pausedAt(9_000), ...before], [routed(9_950)])).toBe(true);
});

const handoff = (at: number) => [
  { at: START + at, event: { type: "session.delegation.created", delegation: { id: "own" } } },
];

test("a card can come of what she hands over herself, and of what is still queued", () => {
  const asked = heard([12_000, "input"]);
  const talk = [routed(12_000)];
  expect(cardMayCome(asked, talk, {}, handoff(18_000))).toBe(true);
  // Work was asked for with it and has ended, or nothing was to be done about it.
  expect(cardMayCome(asked, [...talk, request(18_400, "own")], {}, handoff(18_000))).toBe(false);
  expect(cardMayCome(asked, [...talk, routed(16_000)], {}, handoff(18_000))).toBe(false);
  // It was answered, or was one from before.
  expect(cardMayCome(asked, [...talk, told(19_000, "own")], {}, handoff(18_000))).toBe(false);
  expect(cardMayCome(asked, talk, {}, handoff(9_000))).toBe(false);

  expect(cardMayCome(asked, talk, { dispatches: ["queued"] })).toBe(true);
  expect(cardMayCome(asked, talk, { dispatches: ["completed"] })).toBe(false);
});

test("words that started nothing are told apart from those beside them that did", () => {
  const turn = (startMs: number, text: string, more: Partial<LogEntry> = {}) =>
    entry(startMs + 2_000, "turn.routed", { session: "this-call", startMs, text, ...more });
  const herTurn = entry(20_000, "turn.start", {
    session: "this-call",
    role: "assistant",
    startMs: 20_000,
  });
  const log = [
    turn(5_000, "That kiln is old."),
    turn(9_000, "What did Ilse write?", { acted: true }),
    herTurn,
    turn(25_000, "Lovely.", { acted: false }),
    turn(26_000, "Look again.", { acted: true, heldBack: "She has it." }),
    turn(27_000, "Hm.", { session: "another-call" }),
  ];

  expect(heldTurns(log, "this-call", START)).toEqual([
    { at: 5_000, routed: 7_000, text: "That kiln is old.", beside: ["What did Ilse write?"] },
    { at: 25_000, routed: 27_000, text: "Lovely.", beside: [] },
    { at: 26_000, routed: 28_000, text: "Look again.", beside: [] },
  ]);
});

test("a line that went to standby has decided, and one that did before they asked has not", () => {
  const asked = heard([12_000, "input"]);
  expect(cardMayCome([...asked, pausedAt(26_000)], [])).toBe(false);
  expect(cardMayCome([pausedAt(9_000), ...asked], [])).toBe(true);
});

test("what they say while the card is waited for does not put it off", () => {
  const asked = heard([12_000, "input"], [16_000, "output"], [25_000, "input"]);
  expect(cardMayCome(asked, [routed(12_000)])).toBe(false);
  // Asked only after somebody began to look for the card, so this is what it waits for.
  const late = heard([5_000, "input"], [8_000, "output"], [25_000, "input"]);
  expect(cardMayCome(late, [routed(5_000)])).toBe(true);
  expect(cardMayCome(late, [routed(25_000)])).toBe(false);
});

const DELEGATED = "session.delegation.created";
const page = (
  events: [at: number, type: string, id?: string][],
  words: readonly number[],
): Parameters<typeof standbyChecks>[0] => ({
  events: events.map(([at, type, id]) => ({
    at: START + at,
    event: { type, ...(id && { delegation: { id } }) },
  })),
  trace: words.map((at) => ({
    at: START + at,
    type: "session.output_transcript.delta",
    transcript: "Mm.",
  })) as Parameters<typeof standbyChecks>[0]["trace"],
});
const told = (at: number, delegationId: string) =>
  entry(at, "told", { kind: "commentary", delegationId });
const awake = (
  ...[seen, log, line, wanted = true, sent = []]: [
    ReturnType<typeof page>,
    LogEntry[],
    "live" | "rehearsal",
    boolean?,
    Parameters<typeof standbyChecks>[2]?,
  ]
) =>
  standbyChecks(seen, log, sent, { line, startedAt: START, wanted }).map(
    ({ status, detail }) => `${status}: ${detail}`,
  );

const out = (at: number, delegationId: string | null) => ({
  at: START + at,
  kind: "commentary",
  delegationId,
});

test("a line that goes to standby with a handoff open is shown, and in rehearsal fails", () => {
  const slept = page(
    [
      [1_000, DELEGATED, "one"],
      [25_000, "session.paused"],
    ],
    [2_000],
  );
  // A hum was asked for on the way. What was said last for it is what concluded it.
  const log = [told(8_000, "one"), told(60_000, "one")];
  const detail = "The line went to standby at 25 s with a handoff open";

  expect(awake(slept, log, "rehearsal", false)).toEqual([`fail: ${detail}`]);
  expect(awake(slept, log, "live", false)).toEqual([`review: ${detail}`]);
  // What really went out decides: the first commentary with the ID, whatever came later.
  const concluded = [out(8_000, "one"), out(60_000, "one")];
  expect(awake(slept, log, "rehearsal", false, concluded)).toEqual([]);
  const without = [out(8_000, null), out(60_000, "one")];
  expect(awake(slept, log.slice(0, 1), "rehearsal", false, without)).toEqual([`fail: ${detail}`]);

  // Once it was concluded, the line may sleep.
  expect(awake(slept, log.slice(0, 1), "rehearsal", false)).toEqual([]);
});

test("a live call shows how much quiet the line stayed awake through", () => {
  const seen = page([[1_000, DELEGATED, "one"]], [2_000, 5_000]);

  expect(awake(seen, [told(30_000, "one")], "live")).toEqual([
    "pass: It stayed awake through 25 s of quiet with a handoff open",
  ]);
  expect(awake(seen, [told(16_000, "one")], "live")).toEqual([
    "unverified: No handoff was open through more than 11 s of quiet",
  ]);
  expect(awake(seen, [told(30_000, "one")], "rehearsal")).toEqual([
    "unverified: Only a live call shows whether GPT-Live stays awake",
  ]);
  expect(awake(seen, [told(30_000, "one")], "live", false)).toEqual([]);
});

test("a request that waits for the owner's answer is not under way until they give it", () => {
  using ledger = ledgerOf({ dispatches: ["queued"], jobs: ["task-0"], cards: 1 });
  const isSettled = () =>
    waitsOnlyForOwner(ledger, [hungUpAt(0)], { sessionId: "this-call", cardsUp: 0 });
  const happens = (sequence: number, type: string) =>
    ledger.run("INSERT INTO session_events VALUES (?, 'call', ?, ?)", [
      sequence,
      type,
      JSON.stringify({ taskId: "task-0" }),
    ]);
  expect(isAtWork(ledger, [])).toBe(true);
  happens(1, "TaskQuestion");
  expect(isAtWork(ledger, [])).toBe(false);
  expect(isSettled()).toBe(true);
  happens(2, "TaskProgress");
  expect(isAtWork(ledger, [])).toBe(true);
  expect(isSettled()).toBe(false);
});

test("a look at a purchase counts as work, unless the reader leaves such looks out", () => {
  using ledger = ledgerOf({ workers: ["buy", "buy"] });
  ledger.run("CREATE TABLE brain_subagent_events (agent_id, event_type, detail_json)");
  const spawned = (agent: string, detail: object) =>
    ledger.run("INSERT INTO brain_subagent_events VALUES (?, 'spawn', ?)", [
      agent,
      JSON.stringify(detail),
    ]);
  const ends = (agent: string) =>
    ledger.run("UPDATE brain_subagents SET status = 'completed' WHERE agent_id = ?", [agent]);
  spawned("agent-0", { taskName: "Look", look_after_purchase: "daemon:plugin:1" });
  spawned("agent-1", { taskName: "Buy" });
  const besidesLooks = { besidesLooks: true };
  expect(isAtWork(ledger, [], besidesLooks)).toBe(true);
  expect(purchaseLooks(ledger)).toEqual({ started: 1, stillRuns: true });

  ends("agent-1");
  expect(isAtWork(ledger, [])).toBe(true);
  expect(isAtWork(ledger, [], besidesLooks)).toBe(false);
  ends("agent-0");
  expect(isAtWork(ledger, [])).toBe(false);
  expect(purchaseLooks(ledger)).toEqual({ started: 1, stillRuns: false });
});
