/** What the daemon has on record as done in a request that ended without an answer. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { cutRecords } from "@overseer/brain-operator";
import { PURCHASE_CARD_TOOL, type Sources } from "@overseer/protocol";
import { ApprovedCardStore } from "./approved-cards.ts";
import type { WorkerCard } from "./brain-subagent-store.ts";
import { Ledger } from "./ledger.ts";
import { recordInThread, sendRequest, startSession } from "./main-conversation-fixture.ts";
import { clockIn } from "./owner-clock.ts";
import { type OwnerCard, ownerCardBrief } from "./plugin-approvals.ts";
import { helperSource, recordSources } from "./source-labels.ts";
import { WorkerResultStore } from "./worker-results.ts";
import { haveWorkersWritten, isUntouched, mayHaveActed, workOnRecord } from "./work-on-record.ts";

const MAC = "mac";
const TASK = "task-send";
let ledger: Ledger;
beforeEach(() => {
  setSystemTime(new Date("2026-11-20T14:00:00.000Z"));
  ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, MAC);
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  recordSources(ledger.database, MAC, TASK, []);
});
afterEach(() => {
  ledger.close();
  setSystemTime();
});
const later = () => setSystemTime(Date.now() + 1_000);
const read = (isElsewhere = false) =>
  workOnRecord(ledger.database, MAC, TASK, { isElsewhere, timeZone: "Europe/Madrid" });

const AGENT = "ag_post";
/** A worker takes a turn for a request. */
function works(taskId = TASK, sources: Sources = []) {
  const store = ledger.subagents;
  if (!store.get(AGENT))
    store.create({
      agentId: AGENT,
      voiceSessionId: MAC,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Send a message",
      plugins: ["post"],
      model: { instanceId: "fixture", model: "fixture", options: [] },
    });
  store.updateStatus(AGENT, "running");
  recordSources(ledger.database, MAC, helperSource(AGENT), sources);
  ledger.database.run(
    "INSERT OR IGNORE INTO work_sources (session_id, kind, ref_id, source) VALUES (?, 'subagent', ?, ?)",
    [MAC, AGENT, taskId],
  );
  return new WorkerResultStore(ledger.database).begin(store.get(AGENT)!, { taskId });
}
const card = (state: WorkerCard["state"], id = "one") =>
  ledger.subagents.noteOwnerCard(AGENT, MAC, {
    id,
    plugin: "post",
    tool: "send",
    sendsMessage: true,
    to: "Ada",
    at: new Date().toISOString(),
    state,
  });
const call = (tool: string, more: object = {}) =>
  ledger.subagents.appendEvent(AGENT, MAC, "mcp_call", {
    plugin: "post",
    tool,
    isError: false,
    ...more,
  });

test("an approved message says whom it was for and what came of it, once", () => {
  works();
  card("approved");
  expect(read()).toMatchObject({
    text: expect.stringMatching(
      /the message to "Ada" .* approved it there\. The call is under way\. A worker of it is still at work/u,
    ),
    stated: ["one"],
  });
  card("done");
  call("send", { mayChange: true });
  ledger.subagents.abandonUnsettled();
  const { text } = read();
  expect(text).toMatch(/approved it there\. The plugin answered the call\.$/u);
  expect(text.match(/Ada/gu)).toHaveLength(1);
  // The worker's result states the card where that is told beside this.
  expect(workOnRecord(ledger.database, MAC, TASK, { toldOf: new Set([AGENT]) })).toEqual({
    text: "",
    sources: [],
    stated: ["one"],
  });
});

test("nobody knows what came of a call whose worker ended before the answer", () => {
  works();
  card("approved");
  ledger.subagents.abandonUnsettled();
  expect(read().text).toContain("so nobody knows whether it went through");
});

test("a call without a card may have gone through if its worker ended before the answer", () => {
  works();
  for (const tool of ["publish", "save"])
    ledger.subagents.noteBegun(AGENT, MAC, { id: tool, plugin: "post", tool });
  call("save", { id: "save", mayChange: true });
  for (let start = 0; start < 2; start += 1) ledger.subagents.abandonUnsettled();
  const { text } = read();
  expect(text).toContain('the "post" action "save" (answered)');
  expect(text).toContain('"publish" (ended before an answer, so it may have gone through)');
  expect(text.match(/publish/gu)).toHaveLength(1);
});

test("nothing is said if nothing is on record, or only a card that was not approved", () => {
  expect(read(true)).toEqual({ text: "", sources: [], stated: [] });
  works();
  card("declined");
  call("search");
  ledger.subagents.abandonUnsettled();
  expect(read(true)).toEqual({ text: "", sources: [], stated: [] });
});

test("a card for a tool of Overseer's own is there for other devices, and its worker's only once", () => {
  const approved = {
    approvalId: "own",
    sessionId: MAC,
    threadGeneration: ledger.operatorGeneration(MAC)?.threadGeneration ?? 1,
    taskId: TASK,
    plugin: "phone",
    tool: "send_text",
    sendsMessage: true,
    to: "Ada",
    at: Date.now(),
    since: Date.now(),
    state: "done",
    matches: [],
  } as const;
  const store = new ApprovedCardStore(ledger.database);
  store.add({ ...approved, isOwnTool: true });
  store.add({ ...approved, approvalId: "worker" });
  expect(read()).toEqual({ text: "", sources: [], stated: [] });
  const { text, stated } = read(true);
  expect(text).toBe(
    'On Fri, 20 Nov 2026, 15:00:00 (Europe/Madrid) the owner approved the message to "Ada" through "phone". It ended without an error.',
  );
  expect(stated).toEqual(["own"]);

  recordSources(ledger.database, MAC, TASK, "unknown");
  expect(read(true).text).toContain('approved the message through "phone".');
});

test("a message the owner asked for that a stop held back does not count as sent off", () => {
  const asked: Omit<OwnerCard, "state"> = {
    approvalId: "own",
    sessionId: MAC,
    threadGeneration: 1,
    taskId: TASK,
    plugin: "post",
    tool: "send",
    sendsMessage: true,
    isAsked: true,
    to: "Ada",
    at: Date.now(),
    since: Date.now(),
    cutOff: "cancel",
    matches: [],
  };
  const clock = clockIn("Europe/Madrid", true);
  expect(ownerCardBrief({ ...asked, state: "done" }, clock)).toContain(
    'the message to "Ada" through "post" was sent off without a card',
  );
  expect(ownerCardBrief({ ...asked, state: "not_run" }, clock)).toBe(
    'On Fri, 20 Nov 2026, 15:00:00 (Europe/Madrid) the message to "Ada" through "post" needed no card, as the owner had asked for exactly it. It came to nothing before it reached the plugin. Another try needs their answer on a card. They have not been shown that.',
  );
});

test("another device is told what was to be bought, and that its one click is used up", () => {
  new ApprovedCardStore(ledger.database).add({
    approvalId: "own",
    sessionId: MAC,
    threadGeneration: ledger.operatorGeneration(MAC)?.threadGeneration ?? 1,
    taskId: TASK,
    plugin: "Overseer",
    tool: PURCHASE_CARD_TOOL,
    sendsMessage: false,
    isPurchase: true,
    isOwnTool: true,
    isUntracked: true,
    to: "EUR 23.40 at Paper & Twine",
    at: Date.now(),
    since: Date.now(),
    state: "approved",
    matches: [],
  });
  const { text } = read(true);
  expect(text).toContain('approved one click for a purchase, "EUR 23.40 at Paper & Twine".');
  expect(text).toContain("for one click and is used up");
  expect(text).toContain("never click again for it");

  // The shop stays out where nobody recorded what named it, and the warning does not.
  recordSources(ledger.database, MAC, TASK, "unknown");
  expect(read(true).text).toContain("approved one click for a purchase. That approval was");
});

test("a call that needed no card is there if it may have changed something", () => {
  works();
  call("search");
  call("react", { mayChange: true });
  call("react", { mayChange: true });
  call("archive", { mayChange: true, isError: true });
  expect(read().text).toContain(
    'without a card: the "post" action "react" (answered) 2 times, the "post" action "archive" (ended with an error).',
  );
});

test("each request has what its worker did for it, also if the call ended later", () => {
  works();
  card("approved", "first");
  later();
  works("task-other");
  later();
  card("done", "first");
  card("done", "second");
  expect(read().text.match(/approved it there/gu)).toHaveLength(1);
  expect(read().text).toContain("The plugin answered the call");
  expect(workOnRecord(ledger.database, MAC, "task-other").text).toMatch(/approved it there/u);
});

test("a name stays out if nobody recorded where it came from, and brings its source otherwise", () => {
  works(TASK, [{ kind: "web", name: "ferry.example" }]);
  card("done");
  expect(read().sources).toContainEqual({ kind: "web", name: "ferry.example" });
  recordSources(ledger.database, MAC, TASK, "kept-out");
  expect(read().text).toContain("approved it there");
  expect(read().text).not.toContain("Ada");
  expect(read().sources).toEqual([]);
});

test("the cards that Overseer keeps itself, with how they ended", () => {
  ledger.database.run(
    `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch, instruction,
       state, created_at, updated_at) VALUES ('send', ?, ?, 1, '', 'failed', '', '')`,
    [MAC, TASK],
  );
  const draft = (name: string, status: string) =>
    ledger.database.run(
      `INSERT INTO daemon_drafts (draft_id, revision, revision_hash, dispatch_id, session_id,
         owner_id, scope_key, channel, recipient_name, recipient_address, body, expires_at, status)
       VALUES (?1, 1, '', 'send', ?2, '', '', 'Post', ?1, '', '', 0, ?3)`,
      [name, MAC, status],
    );
  draft("Ada", "sent");
  draft("Ben", "indeterminate");
  draft("Cleo", "cancelled");
  draft("Dora", "pending");
  ledger.database.run(
    `INSERT INTO daemon_reminder_creates (approval_id, dispatch_id, session_id, owner_id, scope_key,
       title, run_at, timezone, created_at, expires_at, status)
     VALUES ('r', 'send', ?, '', '', 'Call the baker', 0, 'UTC', 0, 0, 'created')`,
    [MAC],
  );
  expect(read().text).toBe(
    'The owner approved the message to "Ada" on a card. It was sent. ' +
      'The owner approved the message to "Ben" on a card. How that ended is not known, so it may or may not have been done. ' +
      'The owner approved the new reminder "Call the baker" on a card. It was set.',
  );
});

const haveWritten = (generation = 1) => haveWorkersWritten(ledger.database, MAC, generation);

test("a plugin's call may have written something, unless it only reads or shows a scene", () => {
  works();
  call("look");
  call("present", { plugin: "apparition", mayChange: true });
  expect(haveWritten()).toBe(false);
  call("save", { mayChange: true, isError: true });
  expect(haveWritten()).toBe(true);
  expect(haveWritten(2)).toBe(false);
});

test("a coding job may have written something", () => {
  expect(haveWritten()).toBe(false);
  ledger.database.run(
    `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
       instance_id, model, state, created_at)
     VALUES ('job', ?, 1, 'ns', 'project', 'instance', 'model', 'stopped', 1)`,
    [MAC],
  );
  expect(haveWritten()).toBe(true);
  expect(haveWritten(2)).toBe(false);
});

/** The operator calls a tool for the request. Without `isError`, its answer never came. */
function callsItself(name: string, isError?: boolean, text = "Done") {
  const id = `call-${name}`;
  recordInThread(ledger, MAC, "message", {
    message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] },
  });
  if (isError === undefined) return;
  recordInThread(ledger, MAC, "message", {
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError,
    },
  });
}
/** Something that the thread read before the request is taken back. */
function takesBack() {
  const records = ledger.database
    .query<{ sequence: number; kind: string; payload: string }, []>(
      "SELECT sequence, kind, payload FROM brain_transcript_entries ORDER BY sequence",
    )
    .all();
  for (const [index, payload] of cutRecords(records, 0).changed)
    ledger.database.run("UPDATE brain_transcript_entries SET payload = ? WHERE sequence = ?", [
      payload,
      records[index]!.sequence,
    ]);
}
const stands = () => ({
  acted: mayHaveActed(ledger.database, MAC, TASK),
  untouched: isUntouched(ledger.database, MAC, TASK),
  text: read(true).text,
});

test.each([
  ["ended", "update_standing_instruction", false, { acted: true, untouched: false }],
  ["ended with an error", "update_standing_instruction", true, { acted: true, untouched: false }],
  ["was cut off", "update_standing_instruction", undefined, { acted: true, untouched: false }],
  ["ended", "list_standing_instructions", false, { acted: false, untouched: true }],
  // To look and learn nothing leaves nothing done.
  ["was cut off", "list_standing_instructions", undefined, { acted: false, untouched: true }],
  ["ended", "spawn_agent", false, { acted: true, untouched: false }],
  ["was cut off", "spawn_agent", undefined, { acted: true, untouched: false }],
] as const)(
  "a call that %s, of %s, counts for the same once it was cut out of the thread",
  (how, name, isError, counts) => {
    sendRequest(ledger, MAC, TASK, "It's the Marlin I want");
    callsItself(name, isError);
    const text = `Your tool calls in it, whose results are not shown here: ${name} (${how}).`;
    expect(stands()).toEqual({ ...counts, text });
    takesBack();
    expect(stands()).toEqual({ ...counts, text });
  },
);

test("a call that may have broken off is not said to have ended once it was cut out", () => {
  sendRequest(ledger, MAC, TASK, "It's the Marlin I want");
  callsItself("update_standing_instruction", true, "The tool failed");
  takesBack();
  expect(stands()).toEqual({
    acted: true,
    untouched: false,
    text: expect.stringContaining("update_standing_instruction (was cut off)"),
  });
});

test("a worker that was removed may have acted, also beside one that is on record", () => {
  sendRequest(ledger, MAC, TASK, "Note it in both");
  const run = works();
  expect(run).toBeDefined();
  ledger.subagents.appendEvent(AGENT, MAC, "completed", {});
  callsItself("spawn_agent", false);
  expect(stands().acted).toBe(false);
  recordInThread(ledger, MAC, "message", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "other", name: "spawn_agent", arguments: {} }],
    },
  });
  expect(stands().acted).toBe(true);
});
