import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  conversationPageSchema,
  conversationUpdatesSchema,
  type ConversationPage,
  type EventEnvelope,
} from "@overseer/protocol";
import { growth, temporaryDirectories } from "@overseer/test-support";
import { CallRecords } from "./call-records.ts";
import {
  decodeBefore,
  decodeSnapshot,
  encodeBefore,
  encodeSnapshot,
} from "./conversation-snapshot.ts";
import {
  askForSecret,
  connectCall,
  toldOn,
  conversationReader,
  converse,
  countReads,
  delegate,
  PHONE,
  startLegs,
} from "./conversation-fixture.ts";
import {
  PositionError,
  StalePositionError,
  type ConversationReader,
  type Reader,
} from "./conversation-reader.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  enrollPhone,
  excludeTask,
  exchange,
  reset,
  startSession,
} from "./main-conversation-fixture.ts";
import { limitCall } from "./call-limits.ts";
import type { Work } from "./request-work.ts";
import { noteMade, noteReceipt, noteWork } from "./requests.ts";
import { helperSource, recordSources } from "./source-labels.ts";
import { WorkerResultStore } from "./worker-results.ts";

const directories = temporaryDirectories("overseer-conversation-");
const DESKTOP: Reader = {};
const PHONE_READER: Reader = { deviceId: PHONE };

let ledger: Ledger;
beforeEach(() => {
  setSystemTime(new Date("2026-03-10T09:00:00.000Z"));
  ledger = new Ledger(":memory:");
});
afterEach(() => {
  ledger.close();
  setSystemTime();
  directories.clean();
});

const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 8, minute)).toISOString();
const ids = (events: readonly EventEnvelope[]) => events.map(({ eventId }) => eventId);

function allPages(
  conversation: ConversationReader,
  reader: Reader,
  limit: number,
  before?: string | null,
): ConversationPage[] {
  const pages: ConversationPage[] = [];
  do {
    const page = conversation.page(reader, { limit, before: before ?? undefined });
    expect(conversationPageSchema.parse(page)).toEqual(page);
    pages.push(page);
    before = page.before;
  } while (before);
  return pages;
}

/** A position with characters that it cannot have: at its end, and in each part. */
const spoil = (position: string) => [
  `${position}!`,
  `${position}=`,
  `${position} `,
  ...[...position.matchAll(/[.~]/gu)].map(
    ({ index }) => `${position.slice(0, index + 1)}!${position.slice(index + 1)}`,
  ),
];

/** Everything of the shared history that a chat shows, as the ledger has it. */
const history = () =>
  ledger.database
    .query<{ id: string; at: string }, []>(`
      SELECT e.event_id AS id, e.created_at AS at FROM session_events e
      JOIN conversation_legs USING (session_id)
      WHERE e.event_type NOT IN ('SessionReady', 'SessionOwnerChanged')
      ORDER BY e.session_id, e.sequence
    `)
    .all();

/** All that came later than `since` has to be on this page or on a newer one. */
function expectCompleteDownToSince(pages: readonly ConversationPage[]) {
  const all = history();
  const loaded = new Set<string>();
  for (const { events, since } of pages) {
    for (const id of ids(events)) loaded.add(id);
    const later = all.filter((event) => Date.parse(event.at) > Date.parse(since));
    expect(later.filter(({ id }) => !loaded.has(id))).toEqual([]);
  }
  const times = all.map((event) => event.at).toSorted();
  expect(pages.at(-1)!.since <= times[0]!).toBe(true);
}

describe("pages", () => {
  test.each([1, 2, 5, 40, 100])("of %i requests hold everything once, in order", (limit) => {
    startLegs(ledger);
    converse(ledger, 500, { seed: limit });
    const pages = allPages(conversationReader(ledger), PHONE_READER, limit);

    const loaded = pages.flatMap(({ events }) => ids(events));
    expect(loaded.toSorted()).toEqual(
      history()
        .map(({ id }) => id)
        .toSorted(),
    );
    for (const { events } of pages) {
      const last = new Map<string, number>();
      for (const { sessionId, sequence } of events) {
        expect(sequence).toBeGreaterThan(last.get(sessionId) ?? 0);
        last.set(sessionId, sequence);
      }
    }
    // A request is on one page alone.
    const pageOf = new Map<string, number>();
    for (const [index, { events }] of pages.entries())
      for (const { taskId } of events)
        if (taskId) {
          expect(pageOf.get(taskId) ?? index).toBe(index);
          pageOf.set(taskId, index);
        }
    expectCompleteDownToSince(pages);
  });

  test("go over many legs, of which some rested for long and one was taken up again", () => {
    for (let leg = 0; leg < 30; leg++) {
      startSession(ledger, `leg-${leg}`);
      for (let turn = 0; turn < 3; turn++)
        exchange(ledger, `leg-${leg}`, `Question ${turn}`, "Answer", { at: at(leg * 10 + turn) });
    }
    exchange(ledger, "leg-4", "One more thing", "Sure", { at: at(1_000) });
    const pages = allPages(conversationReader(ledger), DESKTOP, 7);
    expect(pages[0]!.events[0]!.sessionId).toBe("leg-28");
    expect(pages[0]!.events.at(-1)!.sessionId).toBe("leg-4");
    expect(new Set(pages.flatMap(({ events }) => ids(events))).size).toBe(history().length);
    expectCompleteDownToSince(pages);
  });

  test("say how far down they are complete with equal times and a clock that was set back", () => {
    startSession(ledger, "one");
    startSession(ledger, "two");
    for (const [index, [sessionId, minute]] of (
      [
        ["one", 9],
        ["one", 3],
        ["two", 3],
        ["two", 3],
        ["one", 3],
        ["two", 1],
        ["one", 4],
      ] as const
    ).entries())
      append(ledger, sessionId, {
        eventId: `turn-${index}`,
        type: "UserTurnFinal",
        payload: { turnId: `turn-${index}`, text: "Hello" },
        createdAt: at(minute),
      });
    const pages = allPages(conversationReader(ledger), DESKTOP, 1);
    expect(pages.map(({ events, since }) => [ids(events)[0], since])).toEqual([
      ["turn-0", at(9)],
      ["turn-6", at(4)],
      ["turn-3", at(3)],
      ["turn-2", at(3)],
      ["turn-4", at(3)],
      ["turn-1", at(3)],
      ["turn-5", at(1)],
    ]);
    expectCompleteDownToSince(pages);
  });

  test("have a leg that began while the clock was ahead", () => {
    startSession(ledger, "one");
    exchange(ledger, "one", "Question", "Answer");
    setSystemTime(new Date("2026-03-10T08:00:00.000Z"));
    const conversation = conversationReader(ledger);
    const page = conversation.page(DESKTOP);
    expect(page.events).toHaveLength(3);
    exchange(ledger, "one", "Another", "Yes");
    expect(conversation.updates(DESKTOP, page.through)).toMatchObject({
      events: [{ sequence: 4 }, { sequence: 5 }, { sequence: 6 }],
    });
  });

  test("give the time of the read when there is nothing yet", () => {
    const page = conversationReader(ledger).page(DESKTOP);
    expect(page).toMatchObject({
      events: [],
      calls: [],
      devices: [],
      open: [],
      before: null,
      since: "2026-03-10T09:00:00.000Z",
    });
    expect(conversationReader(ledger).updates(DESKTOP, page.through)).toMatchObject({
      state: "current",
      hasMore: false,
    });
  });

  test("stay the same over a restart, whatever comes meanwhile", () => {
    const path = join(directories.make(), "ledger.sqlite");
    ledger.close();
    ledger = new Ledger(path);
    startLegs(ledger);
    converse(ledger, 300, { seed: 5 });
    setSystemTime(new Date(at(5 * 60)));
    const then = history().map(({ id }) => id);
    const newest = conversationReader(ledger).page(PHONE_READER, { limit: 6 });

    ledger.close();
    ledger = new Ledger(path);
    setSystemTime(new Date("2026-03-10T09:00:00.000Z"));
    converse(ledger, 200, { seed: 6, from: at(5 * 60) });
    for (const minute of [-600, 3, 299])
      exchange(ledger, "desk-two", "Late to arrive", "Yes", { at: at(minute) });
    const open = ledger.database
      .query<{ sessionId: string; taskId: string }, []>(`
        SELECT session_id AS sessionId, json_extract(envelope_json, '$.taskId') AS taskId
        FROM session_events WHERE event_type = 'TaskAccepted' ORDER BY created_at DESC LIMIT 40
      `)
      .all();
    for (const { sessionId, taskId } of open)
      append(ledger, sessionId, {
        type: "TaskProgress",
        payload: { message: "Still at it" },
        taskId,
        createdAt: at(9),
      });
    startSession(ledger, "new-leg");
    exchange(ledger, "new-leg", "And now?", "Now this.", { at: at(1) });

    const conversation = conversationReader(ledger);
    const older = allPages(conversation, PHONE_READER, 6, newest.before);
    const loaded = [newest, ...older].flatMap(({ events }) => ids(events));
    expect(loaded.toSorted()).toEqual(then.toSorted());
    expect(older.every(({ through }) => through === newest.through)).toBe(true);

    const updates = conversation.updates(PHONE_READER, newest.through);
    if (updates.state !== "current") throw new Error("Nothing was taken out");
    expect(conversationUpdatesSchema.parse(updates)).toEqual(updates);
    const now = history().map(({ id }) => id);
    expect([...then, ...ids(updates.events)].toSorted()).toEqual(now.toSorted());
  });

  test("refuse a position that is none of theirs", () => {
    startLegs(ledger);
    converse(ledger, 60);
    const conversation = conversationReader(ledger);
    const { before, through } = conversation.page(DESKTOP, { limit: 1 });
    for (const position of ["", "nonsense", through, `${before}~`, `1${before!.slice(1)}`])
      expect(() => conversation.page(DESKTOP, { before: position })).toThrow(PositionError);
  });

  test("refuse a position with characters that decoding would forgive", () => {
    startLegs(ledger);
    converse(ledger, 60);
    const conversation = conversationReader(ledger);
    const { before, through } = conversation.page(DESKTOP, { limit: 1 });
    for (const position of spoil(before!))
      expect(() => conversation.page(DESKTOP, { before: position })).toThrow(PositionError);
    for (const position of spoil(through))
      expect(conversation.updates(DESKTOP, position)).toEqual({ state: "reload" });
  });

  test("refuse a position in which anything was changed", () => {
    startLegs(ledger);
    converse(ledger, 60);
    const live = [["phone-one", "call-1-41"]] as const;
    const conversation = conversationReader(ledger, { live });
    const { before, through } = conversation.page(DESKTOP, { limit: 1 });
    const { snapshot, check, position } = decodeBefore(before!)!;
    const [row, sequence] = [...snapshot.last][1]!;
    const altered = [
      { ...snapshot, at: snapshot.at + 1 },
      { ...snapshot, calls: snapshot.calls - 1 },
      { ...snapshot, open: [] },
      { ...snapshot, last: new Map(snapshot.last).set(row, sequence - 1) },
    ];
    for (const other of altered) {
      expect(() =>
        conversation.page(DESKTOP, { before: encodeBefore(other, position, check) }),
      ).toThrow(StalePositionError);
      const own = decodeSnapshot(through)!.check;
      expect(conversation.updates(DESKTOP, encodeSnapshot(other, own))).toEqual({
        state: "reload",
      });
    }
    const moved = { ...position, at: position.at - 60_000 };
    expect(() =>
      conversation.page(DESKTOP, { before: encodeBefore(snapshot, moved, check) }),
    ).toThrow(StalePositionError);
    expect(conversation.page(DESKTOP, { before: before! }).events).not.toEqual([]);
  });

  test("refuse a position from before a leg was deleted, also if a new one has its row", () => {
    startLegs(ledger);
    exchange(ledger, "desk-one", "First", "Yes", { at: at(1) });
    startSession(ledger, "last-leg");
    exchange(ledger, "last-leg", "Second", "Yes", { at: at(2) });
    exchange(ledger, "desk-one", "Third", "Yes", { at: at(3) });
    const conversation = conversationReader(ledger);
    const { before } = conversation.page(DESKTOP, { limit: 1 });
    const rowOf = (sessionId: string) =>
      ledger.database
        .query("SELECT rowid FROM conversation_legs WHERE session_id = ?")
        .values(sessionId);
    const row = rowOf("last-leg");
    beginDeletion(ledger, "desk-one", "last-leg")();
    startSession(ledger, "another-leg");
    expect(rowOf("another-leg")).toEqual(row);
    exchange(ledger, "another-leg", "Unrelated", "Yes", { at: at(1) });
    expect(() => conversation.page(DESKTOP, { before: before! })).toThrow(StalePositionError);
  });

  test("name the last event that they hold of the device's own leg", () => {
    startSession(ledger, "next");
    exchange(ledger, "next", "Question", "Answer");
    const conversation = conversationReader(ledger);
    const page = conversation.page(DESKTOP);
    const { afterSequence } = page.leg;
    exchange(ledger, "next", "Another", "Yes");
    const { events } = ledger.replay("next", afterSequence);
    expect([...ids(page.events), ...ids(events)]).toEqual(history().map(({ id }) => id));
    expect(conversation.page(DESKTOP).leg.afterSequence).toBe(afterSequence + events.length);
  });

  test("leave out an event that this version cannot read, and nothing else", () => {
    startSession(ledger, "one");
    exchange(ledger, "one", "Question", "Answer");
    ledger.database.run(`
      UPDATE session_events SET envelope_json = json_remove(envelope_json, '$.payload.text')
      WHERE event_type = 'AssistantTurnFinal'
    `);
    const errors: unknown[] = [];
    const page = conversationReader(ledger, { onError: (error) => errors.push(error) }).page({});
    expect(page.events.map(({ type }) => type)).toEqual(["TaskAccepted", "TaskCompleted"]);
    expect(errors).toHaveLength(1);
  });

  test("bring what runs further back, of every leg", () => {
    startLegs(ledger);
    const running = (sessionId: string, minute: number) => {
      const taskId = `running-${sessionId}`;
      append(ledger, sessionId, {
        eventId: `${taskId}:accepted`,
        type: "TaskAccepted",
        payload: { title: "Long" },
        taskId,
        createdAt: at(minute),
      });
      // The reply does not name the request that it belongs to.
      append(ledger, sessionId, {
        eventId: `${taskId}:reply`,
        type: "AssistantTurnFinal",
        payload: { turnId: taskId, text: "On it." },
        createdAt: at(minute),
      });
      ledger.database.exec("PRAGMA foreign_keys = OFF");
      ledger.database.run(
        `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch,
           instruction, state, queued_at, created_at, updated_at)
         VALUES (?1, ?2, ?1, 1, '', 'queued', '', '', '')`,
        [taskId, sessionId],
      );
      ledger.database.exec("PRAGMA foreign_keys = ON");
      return [`${taskId}:accepted`, `${taskId}:reply`];
    };
    const early = [...running("desk-one", 1), ...running("phone-one", 2)];
    for (let minute = 10; minute < 14; minute++)
      exchange(ledger, "desk-two", "Question", "Answer", { at: at(minute) });
    const late = running("phone-two", 20);

    const conversation = conversationReader(ledger);
    const [newest, older] = allPages(conversation, DESKTOP, 3);
    expect(ids(newest!.open)).toEqual(early);
    expect(ids(newest!.events)).toEqual(expect.arrayContaining(late));
    expect(newest!.devices.map(({ sessionId }) => sessionId)).toEqual([
      "desk-one",
      "desk-two",
      "phone-one",
      "phone-two",
    ]);
    expect(older!.open).toEqual([]);

    append(ledger, "desk-one", {
      type: "TaskCompleted",
      payload: {},
      taskId: "running-desk-one",
      createdAt: at(3),
    });
    expect(ids(conversation.page(DESKTOP, { limit: 3 }).open)).toEqual(early.slice(2));
  });
});

const spoken = (sessionId: string, leg: string, minute: number) =>
  append(ledger, sessionId, {
    eventId: `voice:${leg}:user:${minute}`,
    type: "UserTurnFinal",
    payload: { turnId: `${leg}:${minute}`, text: "Hello there" },
    createdAt: at(minute),
  });

describe("calls", () => {
  test("stay whole over a reconnect, with what was asked on them", () => {
    startSession(ledger, "one");
    connectCall(ledger, "one", "leg-a", at(1));
    spoken("one", "leg-a", 1);
    append(ledger, "one", {
      type: "TaskAccepted",
      payload: { title: "Look it up" },
      taskId: "asked",
      createdAt: at(2),
    });
    delegate(ledger, "one", "leg-a", "asked");
    exchange(ledger, "one", "Typed meanwhile", "Yes", { at: at(3) });
    connectCall(ledger, "one", "leg-b", at(4), "leg-a");
    spoken("one", "leg-b", 5);
    connectCall(ledger, "one", "silent", at(6));

    const pages = allPages(conversationReader(ledger), DESKTOP, 1);
    expect(
      pages.map(({ events, calls }) => [events.length, calls.map((c) => c.call.callId)]),
    ).toEqual([
      [0, ["silent"]],
      [3, ["leg-a"]],
      [3, []],
    ]);
    expect(pages[1]!.calls[0]!.call.legs).toEqual(["leg-a", "leg-b"]);
    expectCompleteDownToSince(pages);
  });

  test("reach a device that was away once they begin, go on or end", () => {
    startLegs(ledger);
    connectCall(ledger, "phone-one", "early", at(1));
    spoken("phone-one", "early", 1);
    const live = [["phone-one", "early"]] as const;
    const { through } = conversationReader(ledger, { live }).page(DESKTOP);

    const records = new CallRecords(ledger.database);
    records.end("phone-one", "early", at(2), false);
    setSystemTime(new Date("2026-03-10T10:00:00.000Z"));
    connectCall(ledger, "phone-two", "late", new Date().toISOString());
    const conversation = conversationReader(ledger);
    const updates = conversation.updates(DESKTOP, through);
    if (updates.state !== "current") throw new Error("Nothing was taken out");
    expect(updates.calls.map(({ call }) => [call.callId, call.endedAt])).toEqual([
      ["early", at(2)],
      ["late", expect.any(String)],
    ]);
    setSystemTime(new Date("2026-03-10T10:01:00.000Z"));
    const { through: now } = conversation.page(DESKTOP);
    expect(conversation.updates(DESKTOP, now)).toMatchObject({ calls: [], events: [] });

    // The brief of a call that was over is asked for again.
    records.saveBrief("phone-one", "early", "You said hello.");
    expect(conversation.updates(DESKTOP, now)).toEqual({ state: "reload" });
  });

  test("that nothing was said on stay in their place when the clock changes", () => {
    startLegs(ledger);
    setSystemTime(new Date(at(60)));
    connectCall(ledger, "phone-one", "early", at(59));
    exchange(ledger, "desk-one", "Question", "Answer", { at: at(60) });
    // The clock was ahead by an hour.
    setSystemTime(new Date(at(1)));
    const conversation = conversationReader(ledger);
    const pages = allPages(conversation, DESKTOP, 1);
    expect(pages.flatMap(({ calls }) => calls.map(({ call }) => call.callId))).toEqual(["early"]);

    const [{ through }] = pages as [ConversationPage];
    connectCall(ledger, "phone-one", "late", at(-30));
    const updates = conversation.updates(DESKTOP, through);
    expect(updates).toMatchObject({ calls: [{ call: { callId: "late" } }] });
    if (updates.state !== "current") throw new Error("Nothing was taken out");
    expect(conversation.updates(DESKTOP, updates.through)).toMatchObject({ calls: [] });
    // One that came after the newest page is on no older one.
    const left = allPages(conversation, DESKTOP, 1, pages[0]!.before);
    expect(left.flatMap(({ calls }) => calls.map(({ call }) => call.callId))).toEqual(["early"]);
  });

  test("come with a leg that was not part of the conversation before", () => {
    startLegs(ledger);
    connectCall(ledger, "phone-one", "early", at(1));
    ledger.database.run("UPDATE conversation_legs SET kind = 'objective' WHERE rowid = 2");
    const conversation = conversationReader(ledger);
    const { through } = conversation.page(DESKTOP);
    ledger.database.run("UPDATE conversation_legs SET kind = 'session' WHERE rowid = 2");
    expect(conversation.updates(DESKTOP, through)).toMatchObject({
      calls: [{ sessionId: "phone-one", call: { callId: "early" } }],
    });
  });

  test("come once after a long absence, also those of a new leg on which nothing was said", () => {
    startLegs(ledger);
    connectCall(ledger, "phone-one", "early", at(1));
    ledger.database.run("UPDATE conversation_legs SET kind = 'objective' WHERE rowid = 2");
    const conversation = conversationReader(ledger);
    let { through } = conversation.page(DESKTOP);
    ledger.database.run("UPDATE conversation_legs SET kind = 'session' WHERE rowid = 2");
    startSession(ledger, "new");
    connectCall(ledger, "new", "silent", at(2));
    // More than one part has, first in the new legs and then in one from before.
    for (const [sessionId, minute] of [
      ["phone-one", 3],
      ["new", 3],
      ["desk-one", 4],
    ] as const)
      for (let turn = 0; turn < 300; turn++)
        exchange(ledger, sessionId, "Question", "Answer", { at: at(minute) });

    const parts: string[][] = [];
    for (let hasMore = true; hasMore;) {
      const updates = conversation.updates(DESKTOP, through);
      if (updates.state !== "current") throw new Error("Nothing was taken out");
      parts.push(updates.calls.map(({ call }) => call.callId));
      ({ hasMore, through } = updates);
    }
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.flat().toSorted()).toEqual(["early", "silent"]);
  });

  test("have no answer from a transaction that was rolled back", () => {
    startLegs(ledger);
    connectCall(ledger, "desk-one", "call", at(1));
    const records = new CallRecords(ledger.database);
    records.end("desk-one", "call", at(2), false);
    records.saveBrief("desk-one", "call", "You asked for a ferry.", { asked: true });
    const last = ledger.sessionEventSequence("desk-one");
    delegate(ledger, "desk-one", "call", "asked", last + 1);
    const answer = (eventId: string, summary: string) =>
      append(ledger, "desk-one", {
        type: "TaskCompleted",
        eventId,
        taskId: "asked",
        payload: { summary },
      });
    const answers = () => {
      const page = conversationReader(ledger).page(DESKTOP);
      return [
        page.calls.flatMap(({ call }) => toldOn(call) ?? []),
        new CallRecords(ledger.database).given("desk-one", ["call"]).map(({ text }) => text),
      ];
    };
    expect(() =>
      ledger.database.transaction(() => {
        answer("abandoned", "At eight.");
        expect(answers()).toEqual([[{ eventIds: ["abandoned"] }], ["At eight."]]);
        throw new Error("Rolled back");
      })(),
    ).toThrow("Rolled back");
    answer("final", "At nine.");
    expect(answers()).toEqual([[{ eventIds: ["final"] }], ["At nine."]]);
  });

  test("say what kind of device held them, and never guess it", () => {
    startLegs(ledger);
    const record = (sessionId: string, leg: string, kind: string) =>
      ledger.database.run(
        `INSERT INTO call_episode_summaries (episode_id, voice_session_id, provider_session_id,
           started_at, ended_at, device_kind, summary, updated_at) VALUES (?1, ?2, ?1, '', '', ?3, '', '')`,
        [leg, sessionId, kind],
      );
    const conversation = conversationReader(ledger);
    record("phone-one", "a", "phone");
    record("phone-two", "b", "phone");
    record("phone-two", "c", "watch");
    expect(conversation.devices(["desk-one", "phone-one", "phone-two", "unknown"])).toEqual([
      { sessionId: "desk-one", kind: "desktop", personaId: "sky" },
      { sessionId: "phone-one", kind: "phone", name: "Test phone", personaId: "sky" },
      { sessionId: "phone-two", name: "Test phone", personaId: "sky" },
    ]);
  });
});

describe("a device that was away", () => {
  test("gets a long absence in parts, each event once", () => {
    startLegs(ledger);
    converse(ledger, 100, { seed: 8 });
    setSystemTime(new Date(at(190)));
    const conversation = conversationReader(ledger);
    let { through } = conversation.page(DESKTOP);
    const before = new Set(history().map(({ id }) => id));
    converse(ledger, 2_500, { seed: 9, from: at(200) });
    // All of this leg waits until the last part.
    setSystemTime(new Date(at(20_000)));
    startSession(ledger, "latest");
    exchange(ledger, "latest", "Question", "Answer");

    const missed: string[] = [];
    for (let hasMore = true, parts = 0; hasMore; parts++) {
      const updates = conversation.updates(DESKTOP, through);
      if (updates.state !== "current") throw new Error("Nothing was taken out");
      missed.push(...ids(updates.events));
      ({ hasMore, through } = updates);
      if (!hasMore) expect(parts).toBeGreaterThan(0);
    }
    expect(missed.toSorted()).toEqual(
      history()
        .map(({ id }) => id)
        .filter((id) => !before.has(id))
        .toSorted(),
    );
  });

  test("reads again after a deletion, and not after a Reset or what is kept out of memory", () => {
    startLegs(ledger);
    const task = exchange(ledger, "desk-one", "Question", "Answer");
    exchange(ledger, "desk-two", "Another", "Yes");
    const conversation = conversationReader(ledger);
    const { through, events } = conversation.page(PHONE_READER);

    reset(ledger, "desk-one");
    excludeTask(ledger, "desk-one", task);
    ledger.setEventIngestionPolicy(events[0]!.eventId, "exclude");
    expect(conversation.updates(PHONE_READER, through)).toMatchObject({ state: "current" });
    expect(ids(conversation.page(PHONE_READER).events)).toEqual(
      expect.arrayContaining(ids(events)),
    );

    const finish = beginDeletion(ledger, "desk-one", "desk-two");
    const left = () => conversation.page(PHONE_READER).events.map(({ sessionId }) => sessionId);
    expect(conversation.updates(PHONE_READER, through)).toEqual({ state: "reload" });
    expect(new Set(left())).toEqual(new Set(["desk-one"]));
    finish();
    expect(conversation.updates(PHONE_READER, through)).toEqual({ state: "reload" });
    expect(new Set(left())).toEqual(new Set(["desk-one"]));
  });

  test.each([
    ["any other leg", false],
    ["a leg with a secret", true],
  ])("reads what is new in %s, and not all of it again with each part", (_, hasSecret) => {
    startSession(ledger, "one");
    if (hasSecret) ledger.conversation.withhold("one");
    const reader = hasSecret ? PHONE_READER : DESKTOP;
    const first = exchange(ledger, "one", "First", "Yes", { at: at(0) });
    recordSources(ledger.database, "one", first, []);
    const conversation = conversationReader(ledger);
    let { through } = conversation.page(reader);
    const accepted = append(ledger, "one", {
      type: "TaskAccepted",
      taskId: "long",
      payload: { title: "A long one" },
      createdAt: at(1),
    });
    recordSources(ledger.database, "one", "long", []);
    for (let minute = 2; minute < 3_000; minute++) {
      const eventId = `reply-${minute}`;
      recordSources(ledger.database, "one", eventId, []);
      append(ledger, "one", {
        eventId,
        type: "AssistantTurnFinal",
        payload: { turnId: `turn-${minute}`, text: "Still at it." },
        createdAt: at(minute),
      });
    }
    const { rows, restore } = countReads(ledger.database);
    const missed: string[] = [];
    for (let hasMore = true; hasMore;) {
      const updates = conversation.updates(reader, through);
      if (updates.state !== "current") throw new Error("Nothing was taken out");
      missed.push(...ids(updates.events));
      ({ hasMore, through } = updates);
    }
    restore();
    expect(missed).toHaveLength(2_999);
    expect(missed[0]).toBe(accepted.eventId);
    // Each event is found once and its envelope is read once.
    expect(rows()).toBeLessThan(2.5 * missed.length);
  });

  test.each([
    ["one after the other", 1, 40],
    ["at the same time", 40, 1],
  ])("reads each event of many legs once if they went on %s", (_, step, legStep) => {
    const legs = 24;
    for (let leg = 0; leg < legs; leg++) startSession(ledger, `leg-${leg}`);
    const conversation = conversationReader(ledger);
    let { through } = conversation.page(DESKTOP);
    for (let leg = 0; leg < legs; leg++)
      for (let turn = 0; turn < 50; turn++)
        exchange(ledger, `leg-${leg}`, "Question", "Answer", {
          at: at((leg * legStep * 50 + turn * step) * 2),
        });
    const { rows, restore } = countReads(ledger.database);
    const missed: string[] = [];
    let parts = 0;
    for (let hasMore = true; hasMore; parts++) {
      const updates = conversation.updates(DESKTOP, through);
      if (updates.state !== "current") throw new Error("Nothing was taken out");
      missed.push(...ids(updates.events));
      ({ hasMore, through } = updates);
      // Whatever is said meanwhile does not make it start over.
      append(ledger, "leg-0", {
        type: "SessionReady",
        source: "system",
        payload: { owner: "desktop", resumed: true },
      });
    }
    restore();
    expect(missed).toHaveLength(24 * 150);
    expect(new Set(missed).size).toBe(missed.length);
    // Its envelope is read as well. Each part may read a few events ahead in each leg.
    expect(rows()).toBeLessThan(2.5 * missed.length + parts * legs * 32);
  });

  test.each(["", "nonsense", "1.a.b.c", "9.lmao.x.AA."])("reads again from %p", (through) => {
    startLegs(ledger);
    expect(conversationReader(ledger).updates(DESKTOP, through)).toEqual({ state: "reload" });
  });
});

/** Two requests, of which one opened the secret, a turn nobody labelled, and a call. */
function openSecret() {
  startLegs(ledger);
  const free = exchange(ledger, "desk-one", "The weather?", "Sunny.");
  const secret = exchange(ledger, "desk-one", "The door code?", "It is 1234.");
  recordSources(ledger.database, "desk-one", free, [{ kind: "web" }]);
  connectCall(ledger, "desk-one", "call", new Date().toISOString());
  for (const [index, sources] of [[], "kept-out"].entries()) {
    const eventId = `voice:call:assistant:${index}`;
    append(ledger, "desk-one", {
      eventId,
      type: "AssistantTurnFinal",
      payload: { turnId: eventId, text: `Words ${index}` },
    });
    recordSources(ledger.database, "desk-one", eventId, sources as []);
  }
  new CallRecords(ledger.database).saveBrief("desk-one", "call", "You asked for the door code.");
  const eventId = "owner-msg:turn:note";
  append(ledger, "desk-one", {
    eventId,
    source: "system",
    ingestionPolicy: "exclude",
    type: "AssistantTurnFinal",
    payload: { turnId: eventId, text: "A note", displayed: true },
  });
  return { free, secret, show: () => ledger.conversation.withhold("desk-one") };
}
const shownTo = (conversation: ConversationReader, reader: Reader) => {
  const page = conversation.page(reader);
  return {
    tasks: new Set(page.events.flatMap(({ taskId }) => taskId ?? [])),
    turns: page.events.flatMap(({ eventId, taskId }) => (taskId ? [] : eventId)),
    brief: page.calls[0]!.call.brief,
    page,
  };
};

/** One that was asked for on the call of `openSecret`. Nobody recorded what it has read. */
function ask(taskId: string) {
  append(ledger, "desk-one", { type: "TaskAccepted", taskId, payload: { title: taskId } });
  return onCall(taskId);
}
function onCall(taskId: string, sessionId = "desk-one"): Work {
  delegate(ledger, sessionId, "call", taskId);
  return { kind: "task", id: taskId, sessionId };
}
/** A request on a call with nothing secret in its leg. */
function openCall() {
  startLegs(ledger);
  connectCall(ledger, "desk-one", "call", at(1));
  const free = exchange(ledger, "desk-one", "The weather?", "Sunny.");
  recordSources(ledger.database, "desk-one", free, [{ kind: "web" }]);
  return { free, task: onCall(free) };
}
/** Has a helper answer for a task, which reads the web for it and what else is named. */
function helped(agentId: string, task: Work, ...read: Parameters<typeof recordSources>[3][]) {
  const helper = {
    agentId,
    voiceSessionId: "desk-one",
    threadGeneration: ledger.operatorGeneration("desk-one")!.threadGeneration,
  };
  ledger.subagents.create({
    ...helper,
    taskName: agentId,
    agentType: "general",
    plugins: [],
    model: { instanceId: "test", model: "test-model", options: [] },
    taskId: task.id,
  });
  const helpers = new WorkerResultStore(ledger.database);
  const run = helpers.begin(helper, { taskId: task.id });
  for (const sources of [[{ kind: "web" }] as const, ...read])
    recordSources(ledger.database, "desk-one", helperSource(agentId), sources as never);
  helpers.file(run, { outcome: "answered", decision: "Sunny", reference: "the web" }, []);
  return run;
}
const rowsOf = (reader: Reader) => {
  const { calls } = conversationReader(ledger).page(reader);
  return calls[0]!.call.requests?.map(({ words }) => words) ?? [];
};

describe("after a secret was opened in a leg", () => {
  test("its own device shows all of it, the others what is known to be free of it", () => {
    const { free, secret, show } = openSecret();
    const conversation = conversationReader(ledger);
    const all = { tasks: new Set([free, secret]), brief: { state: "ready" } };
    expect(shownTo(conversation, PHONE_READER)).toMatchObject(all);
    const { through } = conversation.page(PHONE_READER);
    const own = conversation.page(DESKTOP).through;

    show();
    expect(shownTo(conversation, DESKTOP)).toMatchObject(all);
    expect(shownTo(conversation, DESKTOP).turns).toHaveLength(3);
    expect(shownTo(conversation, PHONE_READER)).toMatchObject({
      tasks: new Set([free]),
      turns: ["voice:call:assistant:0"],
      brief: { state: "none" },
    });
    expect(conversation.updates(PHONE_READER, through)).toEqual({ state: "reload" });
    expect(conversation.updates(DESKTOP, own)).toMatchObject({ state: "current" });
  });

  test("another device reads again once more is known of a request", () => {
    const { free, secret, show } = openSecret();
    show();
    const conversation = conversationReader(ledger);
    const { through } = conversation.page(PHONE_READER);
    expect(conversation.updates(PHONE_READER, through)).toMatchObject({ state: "current" });
    recordSources(ledger.database, "desk-one", free, "kept-out");
    expect(conversation.updates(PHONE_READER, through)).toEqual({ state: "reload" });
    expect(shownTo(conversation, PHONE_READER).tasks).toEqual(new Set());
    expect(shownTo(conversation, DESKTOP).tasks).toEqual(new Set([free, secret]));
  });

  test.each([false, true])(
    "a Reset shows nothing of it to the others (request cut from the thread: %p)",
    (isCut) => {
      startLegs(ledger);
      const harmless = exchange(ledger, "desk-one", "The weather?", "Sunny.");
      reset(ledger, "desk-one");
      const secret = exchange(ledger, "desk-one", "The door code?", "It is 1234.");
      askForSecret(ledger, "desk-one", { isCut });
      ledger.conversation.withhold("desk-one");
      const conversation = conversationReader(ledger);
      const { through } = conversation.page(PHONE_READER);
      const tasks = (reader: Reader) => [
        ...new Set(conversation.page(reader).events.flatMap(({ taskId }) => taskId ?? [])),
      ];
      expect(tasks(PHONE_READER)).toEqual([harmless]);

      reset(ledger, "desk-one");
      expect(tasks(PHONE_READER)).toEqual([harmless]);
      expect(conversation.updates(PHONE_READER, through)).toMatchObject({ events: [] });
      // What comes after it is whole, also what was seen on a camera.
      const camera = exchange(ledger, "desk-one", "What is this?", "A lamp.");
      recordSources(ledger.database, "desk-one", camera, "kept-out");
      expect(tasks(PHONE_READER)).toEqual([harmless, camera]);
      expect(tasks(PHONE_READER)).toEqual([harmless, camera]);
      expect(tasks(DESKTOP)).toEqual([harmless, secret, camera]);
    },
  );

  test("a call that goes on after a Reset still knows it, and a later one does not", () => {
    startLegs(ledger);
    const say = (call: string, role: "user" | "assistant", minute: number) => {
      const eventId = `voice:${call}:${role}:${minute}`;
      append(ledger, "desk-one", {
        eventId,
        source: "openai",
        type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: { turnId: eventId, text: "Something" },
        createdAt: at(minute),
      } as Parameters<typeof append>[2]);
      recordSources(ledger.database, "desk-one", eventId, []);
      return eventId;
    };
    connectCall(ledger, "desk-one", "call", at(1));
    askForSecret(ledger, "desk-one");
    limitCall(ledger.database, "desk-one", "call", "context");
    ledger.conversation.withhold("desk-one");
    reset(ledger, "desk-one");
    say("call", "assistant", 2);
    const question = say("call", "user", 3);
    connectCall(ledger, "desk-one", "next", at(4));
    const answer = say("next", "assistant", 5);
    expect(ids(conversationReader(ledger).page(PHONE_READER).events)).toEqual([question, answer]);
    expect(ids(conversationReader(ledger).page(DESKTOP).events)).toHaveLength(3);
  });

  test("a loaded call does not come again once what was said on it is kept back", () => {
    startLegs(ledger);
    connectCall(ledger, "desk-one", "call", at(1));
    const words = "voice:call:assistant:9";
    append(ledger, "desk-one", {
      eventId: words,
      type: "AssistantTurnFinal",
      payload: { turnId: words, text: "It is 1234" },
      createdAt: at(9),
    });
    exchange(ledger, "phone-one", "Meanwhile", "Yes", { at: at(5) });
    const conversation = conversationReader(ledger);
    const { calls, before } = conversation.page(PHONE_READER, { limit: 1 });
    expect(calls).toHaveLength(1);
    ledger.conversation.withhold("desk-one");
    expect(() => conversation.page(PHONE_READER, { before: before! })).toThrow(StalePositionError);
    // The device that holds the leg reads on.
    const own = conversation.page(DESKTOP, { limit: 1 });
    recordSources(ledger.database, "desk-one", words, []);
    expect(conversation.page(DESKTOP, { before: own.before! }).events).toHaveLength(3);
  });

  test("a call keeps its brief until something of that call is kept back", () => {
    startLegs(ledger);
    const records = new CallRecords(ledger.database);
    connectCall(ledger, "desk-one", "call", at(1));
    const words = "voice:call:assistant:1";
    append(ledger, "desk-one", {
      eventId: words,
      type: "AssistantTurnFinal",
      payload: { turnId: words, text: "Hello" },
      createdAt: at(1),
    });
    recordSources(ledger.database, "desk-one", words, []);
    records.end("desk-one", "call", at(2), false);
    records.saveBrief("desk-one", "call", "You said hello.");
    exchange(ledger, "desk-one", "The door code?", "It is 1234.", { at: at(3) });
    ledger.conversation.withhold("desk-one");
    const conversation = conversationReader(ledger);
    const { calls, through } = conversation.page(PHONE_READER);
    expect(calls).toMatchObject([{ call: { brief: { state: "ready" } } }]);

    delegate(ledger, "desk-one", "call", "asked");
    append(ledger, "desk-one", {
      type: "TaskAccepted",
      taskId: "asked",
      payload: { title: "The code again" },
      createdAt: at(4),
    });
    expect(conversation.updates(PHONE_READER, through)).toMatchObject({
      events: [],
      calls: [{ call: { callId: "call", brief: { state: "none" } } }],
    });
  });

  test("nothing counts as read that another device was not shown", () => {
    const { show } = openSecret();
    const conversation = conversationReader(ledger);
    const last = ledger.sessionEventSequence("desk-one");
    expect(conversation.readThrough(PHONE_READER, "desk-one", 99)).toBe(last);
    show();
    // The weather is three events. The door code comes right after it.
    const [first] = conversation.page(PHONE_READER).events;
    expect(conversation.readThrough(PHONE_READER, "desk-one", 99)).toBe(first!.sequence + 2);
  });

  describe("a request on the card of a call", () => {
    test("is kept back as a whole while something that it says may hold the secret", () => {
      const { free, secret, show } = openSecret();
      const draft = { kind: "draft", plugin: "mail", id: "1" } as const;
      onCall(free);
      onCall(secret);
      // Nothing came of this one, but its words and its draft are of a call that has the secret.
      noteMade(ledger.database, ask("nothing yet"), draft);
      const all = [free, secret, "nothing yet"];
      expect(rowsOf(PHONE_READER)).toEqual(all);

      show();
      expect(rowsOf(DESKTOP)).toEqual(all);
      expect(rowsOf(PHONE_READER)).toEqual([free]);
    });

    test("calls each app by the name that people know", () => {
      const { free, task } = openCall();
      const run = helped("mail", task);
      new WorkerResultStore(ledger.database).noteUse(run, { plugin: "google-mail" }, "worked");
      for (const plugin of ["google-mail", "work-mail"])
        noteMade(ledger.database, task, { kind: "draft", plugin, id: "1" });
      const names = new Map([["google-mail", "Gmail"]]);
      const records = new CallRecords(ledger.database, (plugin) => names.get(plugin));
      const { requests } = records.get("desk-one", "call", {
        writing: () => false,
        canWrite: true,
      })!;
      expect(requests).toMatchObject([
        {
          words: free,
          made: [{ plugin: "Gmail" }, { plugin: "work mail" }],
          lookedAt: [{ place: "Gmail" }],
        },
      ]);
    });

    test("is shown with what a helper found that is known to be free of it", () => {
      const { free, show } = openSecret();
      const task = onCall(free);
      helped("weather", task);
      show();
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      const [{ call }] = conversationReader(ledger).page(PHONE_READER).calls as [
        ConversationPage["calls"][number],
      ];
      expect(call.requests![0]!.results.map(({ by }) => by).toSorted()).toEqual([
        "answer",
        "helper",
      ]);

      // What this one has read is not all known.
      helped("codes", task, "kept-out");
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free]);
    });

    test("goes with a draft that another one wrote the secret into", () => {
      const { free, secret, show } = openSecret();
      const draft = { kind: "draft", plugin: "mail", id: "1" } as const;
      noteMade(ledger.database, onCall(free), draft);
      show();
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      noteMade(ledger.database, onCall(secret), draft);
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free, secret]);
    });

    test("is kept back also on a call of which nothing else is", () => {
      const { free, task } = openCall();
      ledger.conversation.withhold("desk-one");
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      helped("codes", task, "kept-out");
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free]);
    });

    /** What another session can do for a request, each of which its row then has the words of. */
    const ways = {
      "wrote to its draft": (task: Work, other: Work) => {
        for (const by of [task, other])
          noteMade(ledger.database, by, { kind: "draft", plugin: "mail", id: "1" });
      },
      "went on with it": (task: Work, other: Work) => noteWork(ledger.database, other, task),
      "had words for its helper": (task: Work, other: Work) => {
        helped("weather", task);
        noteReceipt(ledger.database, ledger.requests.of(task)[0]!.id, "change", {
          to: { kind: "helper", id: "weather" },
          turn: `accepted:${other.id}`,
        });
      },
    };
    const sessions = [
      { from: "desk-two", other: PHONE_READER, own: DESKTOP },
      { from: "phone-one", other: DESKTOP, own: PHONE_READER },
    ];
    describe.each(Object.entries(ways))("on which a session that opened a secret %s", (_, goOn) => {
      test.each(sessions)("is kept from the other devices ($from)", ({ from, other, own }) => {
        const { free, task } = openCall();
        const later = exchange(ledger, from, "Put the door code in", "It says 1234.");
        goOn(task, onCall(later, from));
        const conversation = conversationReader(ledger);
        const { through } = conversation.page(other);
        const [{ call }] = conversation.page(own).calls as [ConversationPage["calls"][number]];
        /** By each way that a card gets to a device. */
        const rows = (reader: Reader) =>
          [
            conversation.page(reader).calls[0]!.call,
            conversation.call(reader, "desk-one", "call")!,
            ...conversation.shownCalls(reader, "desk-one", [call]),
          ].map(({ requests = [] }) => requests.map(({ words }) => words));
        for (const reader of [other, own]) expect(rows(reader)).toEqual([[free], [free], [free]]);

        ledger.conversation.withhold(from);
        expect(rows(other)).toEqual([[], [], []]);
        expect(rows(own)).toEqual([[free], [free], [free]]);
        expect(conversation.updates(other, through)).toEqual({ state: "reload" });
      });
    });

    test("is shown with what a goal did for it, unless the goal opened a secret", () => {
      const { free, task } = openCall();
      const step = exchange(ledger, "desk-two", "Step", "Finding");
      noteWork(ledger.database, onCall(step, "desk-two"), task);
      ledger.database.run(
        "UPDATE conversation_legs SET kind = 'objective' WHERE session_id = 'desk-two'",
      );
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      ledger.conversation.withhold("desk-two");
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free]);
    });

    test("is shown with what they said of it on the phone line, unless that opened a secret", () => {
      const { free, task } = openCall();
      startSession(ledger, "line", { phoneCall: true });
      noteWork(ledger.database, onCall("a day later", "line"), task);
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      askForSecret(ledger, "line");
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free]);
    });

    test("is gone with a leg that is being deleted, except on the device that had it", () => {
      const { free, task } = openCall();
      const later = exchange(ledger, "desk-two", "And tomorrow?", "Rain.");
      noteWork(ledger.database, onCall(later, "desk-two"), task);
      ledger.database.run("DELETE FROM delegations WHERE task_id = ?", [later]);
      expect(rowsOf(PHONE_READER)).toEqual([free]);
      beginDeletion(ledger, "desk-one", "desk-two");
      expect(rowsOf(PHONE_READER)).toEqual([]);
      expect(rowsOf(DESKTOP)).toEqual([free]);
    });
  });
});

test("what an objective works out stays in its own leg", () => {
  startLegs(ledger);
  exchange(ledger, "desk-one", "Question", "Answer");
  exchange(ledger, "desk-two", "Step", "Finding");
  const legs = () =>
    new Set(
      conversationReader(ledger)
        .page(DESKTOP)
        .events.map(({ sessionId }) => sessionId),
    );
  expect(legs()).toEqual(new Set(["desk-one", "desk-two"]));
  ledger.database.run(
    "UPDATE conversation_legs SET kind = 'objective' WHERE session_id = 'desk-two'",
  );
  expect(legs()).toEqual(new Set(["desk-one"]));
});

test("a scene follows its message when part of a leg is withheld or the leg is deleted", () => {
  startLegs(ledger);
  const sessionId = "desk-one";
  const reply = (id: string) => {
    const { eventId } = append(ledger, sessionId, {
      type: "AssistantTurnFinal",
      payload: { turnId: crypto.randomUUID(), text: `Here. [[apparition:${id}]]` },
    });
    return { eventId, id };
  };
  const reportId = crypto.randomUUID();
  const report = append(ledger, sessionId, {
    type: "AssistantTurnFinal",
    source: "system",
    payload: {
      turnId: crypto.randomUUID(),
      displayed: true,
      text: `Caller said [[apparition:${reportId}]]`,
    },
  });
  const shared = reply(crypto.randomUUID());
  const hidden = reply(crypto.randomUUID());
  recordSources(ledger.database, sessionId, shared.eventId, []);
  recordSources(ledger.database, sessionId, hidden.eventId, "kept-out");
  ledger.conversation.withhold(sessionId);
  const conversation = conversationReader(ledger);
  const sees = ({ eventId, id }: typeof shared, who = PHONE_READER) =>
    conversation.showsScene(who, sessionId, eventId, id);
  expect(sees({ eventId: report.eventId, id: reportId }, DESKTOP)).toBe(false);
  expect(sees(shared)).toBe(true);
  expect(sees(hidden)).toBe(false);
  expect(sees({ ...shared, id: hidden.id })).toBe(false);
  expect(sees(hidden, DESKTOP)).toBe(true);
  beginDeletion(ledger, "desk-two", sessionId);
  expect(sees(shared)).toBe(false);
});

test("a file opens where the shared history shows it", () => {
  startLegs(ledger);
  startSession(ledger, "outside", { persona: "sky", phoneCall: true });
  const show = (sessionId: string, id: string, taskId = `task-${id}`) =>
    append(ledger, sessionId, {
      type: "TaskDisplay",
      payload: {
        text: `Mentions ${id}-only-in-text`,
        assets: [{ id, title: "Chart", kind: "html", mime: "text/html" }],
      },
      taskId,
      ingestionPolicy: "exclude",
    });
  show("desk-one", "chart");
  show("desk-one", "private");
  show("outside", "caller");
  append(ledger, "desk-one", {
    type: "TaskAccepted",
    taskId: "sent",
    payload: {
      submission: {
        text: "",
        attachments: [
          {
            id: "scan",
            filename: "scan.pdf",
            mime: "application/pdf",
            sizeBytes: 3,
            sha256: "a".repeat(64),
          },
        ],
      },
    },
  });
  const conversation = conversationReader(ledger);
  const opens = (sessionId: string, id: string) =>
    conversation.showsAsset(PHONE_READER, sessionId, id);
  expect(opens("desk-one", "chart")).toBe(true);
  expect(opens("desk-one", "scan")).toBe(true);
  expect(opens("desk-two", "chart")).toBe(false);
  expect(opens("desk-one", "chart-only-in-text")).toBe(false);
  expect(opens("desk-one", "unnamed")).toBe(false);
  expect(opens("outside", "caller")).toBe(false);

  recordSources(ledger.database, "desk-one", "task-chart", []);
  recordSources(ledger.database, "desk-one", "task-private", "kept-out");
  ledger.conversation.withhold("desk-one");
  expect(opens("desk-one", "chart")).toBe(true);
  expect(opens("desk-one", "private")).toBe(false);
  beginDeletion(ledger, "desk-two", "desk-one");
  expect(opens("desk-one", "chart")).toBe(false);
});

test("what is read of one leg looks at no other", () => {
  startLegs(ledger);
  const event = append(ledger, "desk-one", {
    eventId: "words",
    type: "UserTurnFinal",
    payload: { turnId: "words", text: "Hello" },
  });
  ledger.conversation.withhold("desk-one");
  const conversation = conversationReader(ledger);
  const asked = new Set<string>();
  const query = ledger.database.query.bind(ledger.database);
  const spy = spyOn(ledger.database, "query").mockImplementation(((sql: string) => {
    asked.add(sql);
    return query(sql);
  }) as typeof query);
  try {
    conversation.hasChangedForOthers("desk-one");
    conversation.event("desk-one", "words");
    conversation.tellOthers(event);
    conversation.isHolder(DESKTOP, "desk-one");
    conversation.call(PHONE_READER, "desk-one", "call");
  } finally {
    spy.mockRestore();
  }
  const steps = [...asked]
    .filter((sql) => /conversation_legs/u.test(sql))
    .flatMap((sql) =>
      ledger.database.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all(),
    )
    .map(({ detail }) => detail)
    .filter((detail) => /^(SCAN|SEARCH) leg\b/u.test(detail));
  expect(steps.length).toBeGreaterThan(0);
  for (const step of steps) expect(step).toContain("session_id=?");
});

test("nothing is kept of a leg that was deleted", () => {
  startLegs(ledger);
  exchange(ledger, "desk-two", "The door code?", "It is 1234.");
  ledger.conversation.withhold("desk-two");
  const conversation = conversationReader(ledger);
  conversation.prepare();
  beginDeletion(ledger, "desk-one", "desk-two")();
  let dropped = 0;
  const remove = Map.prototype.delete;
  const spy = spyOn(Map.prototype, "delete").mockImplementation(function (
    this: Map<any, any>,
    key,
  ) {
    const isThere = remove.call(this, key);
    if (key === "desk-two" && isThere) dropped++;
    return isThere;
  });
  try {
    conversation.page(DESKTOP);
  } finally {
    spy.mockRestore();
  }
  // Its times, its view, up to where that was served, and what may have been shown before.
  expect(dropped).toBe(4);
});

test("reading changes nothing in the ledger", () => {
  startLegs(ledger);
  converse(ledger, 200, { seed: 3 });
  const state = () =>
    ledger.database
      .query("SELECT * FROM sessions ORDER BY session_id")
      .all()
      .concat(ledger.database.query("SELECT * FROM client_cursors").all());
  const before = state();
  const changes = () => ledger.database.query("SELECT total_changes() AS n").get();
  const conversation = conversationReader(ledger);
  const made = changes();
  const [page] = allPages(conversation, PHONE_READER, 5);
  conversation.updates(PHONE_READER, page!.through);
  expect(state()).toEqual(before);
  expect(changes()).toEqual(made);
});

const newestPage = (legs: number) => {
  const own = new Ledger(":memory:");
  for (let leg = 0; leg < legs; leg++) {
    startSession(own, `leg-${leg}`);
    for (let turn = 0; turn < 8; turn++)
      exchange(own, `leg-${leg}`, "Question", "Answer", { at: at(leg * 10 + turn) });
  }
  const conversation = conversationReader(own);
  conversation.page(DESKTOP);
  return () => conversation.page(DESKTOP);
};

test("the cost of the newest page does not follow the length of the history", async () => {
  enrollPhone(ledger, PHONE);
  expect(await growth(60, newestPage, (read) => read())).toBeLessThan(3);
});
