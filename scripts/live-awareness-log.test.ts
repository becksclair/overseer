/** What the daemon's own log and tables settle, from made-up ones. No model is called. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  failedRuns,
  isThinking,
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

test("a request counts for its own call, and one that was turned down says so", () => {
  const request = (at: number, providerCallId: string, session = "this-call") =>
    entry(at, "request", { session, providerCallId, instruction: `Do ${providerCallId}.` });
  const log = [
    request(1_000, "a"),
    request(2_000, "b"),
    entry(2_100, "request.failed", { session: "this-call", providerCallId: "b" }),
    request(3_000, "c", "another"),
  ];

  expect(workRequests(log, "this-call", START)).toEqual([
    { at: 1_000, text: "Do a.", refused: false },
    { at: 2_000, text: "Do b.", refused: true },
  ]);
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

test("only a run that failed is a failure", () => {
  const log = ["completed", "failed", "cancelled"].map((outcome, index) =>
    entry(index, "brain.run_end", { outcome }),
  );
  expect(failedRuns(log)).toEqual([START + 1]);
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
}: {
  jobs?: string[];
  workers?: string[];
  cards?: number;
}) {
  const ledger = new Database(":memory:");
  ledger.run("CREATE TABLE job_alerts (task_id)");
  ledger.run("CREATE TABLE phone_inbox_items (kind, dedupe_key, state)");
  ledger.run("CREATE TABLE brain_worker_runs (seq INTEGER PRIMARY KEY, agent_id, task_id)");
  ledger.run("CREATE TABLE brain_subagents (agent_id, status)");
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
) => {
  using ledger = ledgerOf(tables);
  return waitsOnlyForOwner(ledger, log, cardsUp);
};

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
  ...[seen, log, line, wanted = true]: [
    ReturnType<typeof page>,
    LogEntry[],
    "live" | "rehearsal",
    boolean?,
  ]
) =>
  standbyChecks(seen, log, { line, startedAt: START, wanted }).map(
    ({ status, detail }) => `${status}: ${detail}`,
  );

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
