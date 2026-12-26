/** What a thread is told of the typed requests that failed in its session. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { delegate } from "./conversation-fixture.ts";
import { readFailedRequests } from "./failed-requests.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  exchange,
  pointerTools,
  recordInThread,
  reset,
  sendRequest,
  startSession,
} from "./main-conversation-fixture.ts";
import { SAID_BYTES } from "./said-elsewhere.ts";
import { LATER_WORDS_NOT_SHOWN, recordSources } from "./source-labels.ts";

const MAC = "mac";
let ledger: Ledger;
beforeEach(() => {
  setSystemTime(new Date("2026-11-20T14:00:00.000Z"));
  ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, MAC);
});
afterEach(() => {
  ledger.close();
  setSystemTime();
});

/** The owner types a request that fails. `sources` is what its work drew on. */
function fails(
  text: string,
  {
    message = "No ferry",
    code = "operator_failed",
    sources = [] as Sources,
    taskId = `task-${crypto.randomUUID()}`,
    isTyped = true,
  } = {},
) {
  append(ledger, MAC, {
    type: "TaskAccepted",
    payload: { title: text, ...(isTyped && { submission: { text, attachments: [] } }) },
    taskId,
    source: "system",
  });
  recordSources(ledger.database, MAC, taskId, sources);
  append(ledger, MAC, {
    type: "TaskFailed",
    payload: { code, message, retryable: false },
    taskId,
  });
  return taskId;
}
const read = (told: readonly unknown[] = []) =>
  readFailedRequests(ledger.database, { sessionId: MAC, timeZone: "UTC" }, told);
const lines = (told?: readonly unknown[]) => read(told)?.text.split("\n").slice(1);

test("the request, the time and the reason, until a prompt that the thread still has told it", () => {
  fails("Book the ferry");
  const first = read()!;
  expect(first.text.split("\n")).toEqual([
    "Requests that the owner typed here or made on a call, and that ended without an answer, which you were not told of before. Something that was said elsewhere can have come after one of them, so compare the times, which are in UTC.",
    '- Fri, 20 Nov 2026, 14:00:00: "Book the ferry". The work ended before you had finished it. What was done by then stays done. The chat gave the owner this reason: "No ferry"',
  ]);
  expect(first).toMatchObject({ sources: [], untrusted: [] });
  expect(read([first.told])).toBeUndefined();

  fails("Print the map", { message: "No paper" });
  const second = read([{ said: {} }, first.told])!;
  expect(second.text).not.toContain("ferry");
  expect(second.text).toContain("Print the map");
  // The prompt that told the first one was taken back.
  expect(lines([second.told])).toEqual([expect.stringContaining("Book the ferry")]);
});

test("the same request that failed several times for the same reason is one line", () => {
  fails("Book the ferry");
  setSystemTime(Date.now() + 5 * 60_000);
  fails("Book the ferry");
  expect(lines()).toEqual([
    '- 2 times, last on Fri, 20 Nov 2026, 14:05:00: "Book the ferry". The work ended before you had finished it. What was done by then stays done. The chat gave the owner this reason: "No ferry"',
  ]);
  expect((read()!.told as { failed: number[] }).failed).toHaveLength(2);
});

test("a long request is named by its beginning, and given whole if the thread does not have it", () => {
  const long = `Sort this list: ${"kayak ".repeat(100)}end`;
  sendRequest(ledger, MAC, fails(long), long);
  expect(read()!.text).toMatch(/\(\d+ more characters\)\. The work/u);
  expect(read()!.text).not.toContain("kayak end");
  // A summary has taken it out.
  recordInThread(ledger, MAC, "compaction", {});
  expect(read()!.text).toContain('kayak end". The work');
  reset(ledger, MAC);
  fails(long, { code: "operator_unavailable", message: "Not sent", sources: "unknown" });
  expect(lines()).toEqual([
    `- Fri, 20 Nov 2026, 14:00:00: "${long}" never reached you. The chat gave the owner this reason: "Not sent"`,
  ]);
});

test("long requests that never arrived share the room, and say where the rest of each is", async () => {
  const words = ["kayak", "lantern", "marmot", "nutmeg", "orchid"];
  for (const word of words) {
    fails(`Sort this list: ${`${word} `.repeat(15_000)}the end`, { code: "operator_unavailable" });
    setSystemTime(Date.now() + 60_000);
  }
  const { text } = read()!;
  expect(Buffer.byteLength(text)).toBeLessThan(SAID_BYTES + 3_000);
  const found = [
    ...text.matchAll(/more characters\. peek_context opens the whole message: (\w+)\)/gu),
  ];
  expect(found).toHaveLength(5);
  const { peek } = pointerTools(ledger, MAC);
  for (const [index, [, handle]] of found.entries())
    expect(await peek(handle!, "the end")).toMatchObject({
      kind: "ok",
      excerpt: expect.stringContaining(`${words[index]} the end`),
    });
});

test("a request that is too long to give whole can be opened once a summary has taken it out", async () => {
  const long = `Sort this list: ${"kayak ".repeat(3_000)}the end`;
  sendRequest(ledger, MAC, fails(long), long);
  const at = Date.now().toString(36);
  const { peek } = pointerTools(ledger, MAC);
  // The thread has its words.
  expect(await peek(`said_${at}_${at}`)).toMatchObject({ kind: "denied" });
  recordInThread(ledger, MAC, "compaction", {});
  const [, handle] = /opens the whole message: (\w+)\)/u.exec(read()!.text)!;
  expect(handle).toBe(`said_${at}_${at}`);
  expect(await peek(handle!, "the end")).toMatchObject({
    kind: "ok",
    excerpt: expect.stringContaining("kayak the end"),
  });
});

test("a long request names a handle only if that opens it", async () => {
  const long = `Sort this list: ${"kayak ".repeat(3_000)}the end`;
  const at = Date.now().toString(36);
  const { peek } = pointerTools(ledger, MAC);
  // Its answer is kept from later models. The words of the owner are not.
  const taskId = fails(long, { sources: "kept-out" });
  expect(read()!.text).toContain(`peek_context opens the whole message: said_${at}_${at}`);
  expect(await peek(`said_${at}_${at}`)).toMatchObject({ kind: "ok" });

  const { events } = ledger.replay(MAC, 0);
  const asked = events.find((event) => event.taskId === taskId && event.type === "TaskAccepted")!;
  ledger.excludeEvent(asked.eventId);
  expect(await peek(`said_${at}_${at}`)).toMatchObject({ kind: "denied" });
  expect(read()!.text).toMatch(/kayak[^"]*…" \(\d+ more characters\)\. The work/u);
});

test("a long request that ended as never sent opens, though the thread has a record of it", async () => {
  const long = `Sort this list: ${"kayak ".repeat(3_000)}the end`;
  sendRequest(ledger, MAC, fails(long, { code: "operator_unavailable" }), long);
  const [, handle] = /opens the whole message: (\w+)\)/u.exec(read()!.text)!;
  expect(await pointerTools(ledger, MAC).peek(handle!, "the end")).toMatchObject({ kind: "ok" });
});

test("a long request in the work on an objective names no handle, since that opens nothing", async () => {
  fails(`Sort this list: ${"kayak ".repeat(3_000)}the end`);
  ledger.database.run("UPDATE conversation_legs SET kind = 'objective' WHERE session_id = ?", [
    MAC,
  ]);
  const at = Date.now().toString(36);
  expect(await pointerTools(ledger, MAC).peek(`said_${at}_${at}`)).toMatchObject({
    kind: "denied",
  });
  expect(read()!.text).toMatch(/kayak[^"]*…" \(\d+ more characters\)\. The work/u);
});

test("words that are not shown and followed the request leave their sign, and are named", () => {
  const taskId = fails("Book the ferry");
  const { requests, signed } = read()!;
  expect(signed).toEqual([]);
  append(ledger, MAC, {
    eventId: "voice:own:user:1",
    source: "openai",
    ingestionPolicy: "exclude",
    type: "UserTurnFinal",
    payload: { turnId: "voice:own:user:1", text: "For Sunday, I mean." },
  });
  const { events } = ledger.replay(MAC, 0);
  expect([...requests]).toEqual([
    events.find((event) => event.taskId === taskId && event.type === "TaskAccepted")!.sequence,
  ]);
  expect(lines()![0]).toEndWith(` ${LATER_WORDS_NOT_SHOWN}`);
  expect(read()!.signed).toEqual([events.at(-1)!.sequence]);
});

test("a request that Overseer stopped says that it was not the owner, and why", () => {
  const taskId = fails("Book the ferry");
  ledger.database.run(
    `UPDATE session_events SET event_type = 'TaskCancelled', envelope_json = json_set(envelope_json,
       '$.type', 'TaskCancelled', '$.payload', json('{"reason":"Overseer restarted"}'))
     WHERE event_type = 'TaskFailed' AND envelope_json ->> '$.taskId' = ?`,
    [taskId],
  );
  expect(lines()).toEqual([
    '- Fri, 20 Nov 2026, 14:00:00: "Book the ferry". Overseer stopped the work before you had finished it, not the owner. What was done by then stays done. The chat gave the owner this reason: "Overseer restarted"',
  ]);
  ledger.database.run(
    "UPDATE session_events SET envelope_json = json_remove(envelope_json, '$.payload.reason') WHERE event_type = 'TaskCancelled'",
  );
  expect(read()).toBeUndefined();
});

test("the reason carries what the work drew on, or stays out if memory would end over it", () => {
  fails("Read the page", { sources: [{ kind: "web", name: "ferry.example" }] });
  expect(read()).toMatchObject({
    sources: [{ kind: "web", name: "ferry.example", isCarried: true }],
    untrusted: ["background"],
  });
  reset(ledger, MAC);
  for (const sources of ["kept-out", "unknown"] as const) {
    fails("Look at the camera", { message: `A lantern, ${sources}`, sources });
  }
  const { text, sources, untrusted } = read()!;
  expect(text).toContain("Look at the camera");
  expect(text).not.toContain("lantern");
  expect({ sources, untrusted }).toEqual({ sources: [], untrusted: [] });
});

test.each<[string, () => unknown]>([
  // The old version told nothing, and all of it is long past.
  ["was followed by an answered request", () => exchange(ledger, MAC, "Hello", "Hi.")],
  ["is from before a Reset", () => reset(ledger, MAC)],
])("nothing of one that %s", (_, happens) => {
  fails("Book the ferry");
  happens();
  expect(read()).toBeUndefined();
});

test("one that was followed only by a lookup, whose prompt tells nothing", () => {
  fails("Book the ferry");
  const lookup = exchange(ledger, MAC, "What is in this window?", "A map.");
  expect(read()).toBeUndefined();
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO command_receipts (command_id, history_generation, session_id, protocol_version,
       command_type, request_hash, envelope_json, state, outcome_json, received_at, completed_at)
     VALUES ('lookup', 1, ?, 1, 'TaskSteer', '', '{"requiresWindowSelection":true}', 'succeeded', '{}', '', '')`,
    [MAC],
  );
  ledger.database.run(
    "UPDATE session_events SET command_id = 'lookup' WHERE envelope_json ->> '$.taskId' = ?",
    [lookup],
  );
  expect(lines()).toEqual([expect.stringContaining("Book the ferry")]);
});

test("one that was asked for on a call says so, and is named if all that the call drew on is", () => {
  const asks = (text: string, leg: string) => {
    const taskId = fails(text, { isTyped: false });
    sendRequest(ledger, MAC, taskId, text);
    delegate(ledger, MAC, leg, taskId);
  };
  asks(`Book the ferry ${"at nine ".repeat(50)}`, "call");
  asks("Water the plant on the screen", "watching");
  append(ledger, MAC, {
    eventId: "voice:watching:assistant:1",
    type: "AssistantTurnFinal",
    payload: { turnId: "voice:watching:assistant:1", text: "I see a plant." },
  });
  recordSources(ledger.database, MAC, "voice:watching:assistant:1", "kept-out");
  const [ferry, plant] = lines()!;
  expect(ferry).toMatch(
    /"Book the ferry [^"]+" \(114 more characters\), asked for on a call\. The work/u,
  );
  expect(plant).toContain("Something that a call asked for, which is not repeated here. The work");
  expect(read()!.requests).toEqual(new Set());
});

test("nothing of one that a caller asked for", () => {
  const called = fails("Book the ferry", { isTyped: false });
  sendRequest(ledger, MAC, called, "Book the ferry");
  delegate(ledger, MAC, "call", called);
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO command_receipts (command_id, history_generation, session_id, protocol_version,
       command_type, request_hash, envelope_json, state, outcome_json, received_at, completed_at)
     VALUES (?, 1, ?, 1, 'TaskSteer', '',
       '{"source":"openai","payload":{"includeTranscriptTail":false}}', 'succeeded', '{}', '', '')`,
    [called, MAC],
  );
  expect(read()).toBeUndefined();
});

test.each(["operator_failed", "operator_unavailable"])(
  "nothing of one that the owner cancelled, though it ended as a failure with %s",
  async (code) => {
    const taskId = fails("Print the map", { code });
    const at = Date.now().toString(36);
    const { peek } = pointerTools(ledger, MAC);
    expect(lines()).toEqual([expect.stringContaining("Print the map")]);
    expect(await peek(`said_${at}_${at}`)).toMatchObject({
      kind: "ok",
      excerpt: expect.stringContaining("Print the map"),
    });
    ledger.database.exec("PRAGMA foreign_keys = OFF");
    ledger.database.run(
      `INSERT INTO operator_actions (command_id, session_id, task_id, kind, state, created_at, updated_at)
       VALUES ('cancel', ?, ?, 'abort', 'completed', '', '')`,
      [MAC, taskId],
    );
    expect(read()).toBeUndefined();
    expect(await peek(`said_${at}_${at}`)).toMatchObject({ kind: "denied" });
  },
);
