import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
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
  connectCall,
  conversationReader,
  converse,
  delegate,
  PHONE,
  startLegs,
} from "./conversation-fixture.ts";
import { PositionError, type ConversationReader, type Reader } from "./conversation-reader.ts";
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
import { recordSources } from "./source-labels.ts";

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
    for (const position of ["", "nonsense", through, `${before}~`, `2${before!.slice(1)}`])
      expect(() => conversation.page(DESKTOP, { before: position })).toThrow(PositionError);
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
      { sessionId: "desk-one", kind: "desktop" },
      { sessionId: "phone-one", kind: "phone", name: "Test phone" },
      { sessionId: "phone-two", name: "Test phone" },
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

test("the cost of the newest page does not follow the length of the history", async () => {
  enrollPhone(ledger, PHONE);
  let legs = 0;
  const readers = new Map<number, () => unknown>();
  for (const size of [60, 240]) {
    const own = new Ledger(":memory:");
    for (; legs < size; legs++) {
      startSession(own, `leg-${legs}`);
      for (let turn = 0; turn < 8; turn++)
        exchange(own, `leg-${legs}`, "Question", "Answer", { at: at(legs * 10 + turn) });
    }
    legs = 0;
    const conversation = conversationReader(own);
    conversation.page(DESKTOP);
    readers.set(size, () => conversation.page(DESKTOP));
  }
  expect(await growth((size) => readers.get(size)!(), 60)).toBeLessThan(3);
});
