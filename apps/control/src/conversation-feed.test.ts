import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type {
  ConversationControlMessage,
  EventEnvelope,
  SessionCall,
  Sources,
} from "@overseer/protocol";
import { limitCall } from "./call-limits.ts";
import { CallRecords } from "./call-records.ts";
import { createConversationFeed } from "./conversation-feed.ts";
import {
  askForSecret,
  connectCall,
  conversationReader,
  countReads,
  delegate,
  numbers,
  PHONE,
} from "./conversation-fixture.ts";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import { Ledger } from "./ledger.ts";
import { recordLegReads, withdrawPointer } from "./leg-reads.ts";
import {
  append,
  beginDeletion,
  enrollPhone,
  reset,
  saveCall,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";
import { clearTurn, recordSources } from "./source-labels.ts";

const TABLET = "tablet-device";

let ledger: Ledger;
let conversation: ConversationReader;
let errors: unknown[];
/** What waits for the ledger to be readable again. */
let retries: (() => void)[];
let feed: ReturnType<typeof createConversationFeed>;
let devices: Device[];
beforeEach(() => {
  setSystemTime(new Date("2026-03-10T09:00:00.000Z"));
  ledger = new Ledger(":memory:");
  enrollPhone(ledger, PHONE);
  enrollPhone(ledger, TABLET);
  startSession(ledger, "desk");
  startSession(ledger, "desk-two");
  startSession(ledger, "phone", { device: PHONE });
  startSession(ledger, "phone-two", { device: PHONE });
  startSession(ledger, "tablet", { device: TABLET });
  devices = [];
  errors = [];
  retries = [];
  start();
});
afterEach(() => {
  feed.close();
  ledger.close();
  setSystemTime();
});

/** What the daemon does when it starts. No device is connected then. */
function start() {
  conversation = conversationReader(ledger);
  conversation.prepare();
  feed = createConversationFeed({
    ledger,
    conversation,
    listeners: () =>
      devices
        .filter(({ isConnected }) => isConnected)
        .map(({ reader: { deviceId }, sessionId, inbox }) => ({
          deviceId,
          sessionId,
          send: (message) => void inbox.push(JSON.parse(message)),
        })),
    retry(run) {
      retries.push(run);
      return () => {
        retries = retries.filter((other) => other !== run);
      };
    },
    onError: (error) => errors.push(error),
  });
}

/** All that was reported until now is told of once this is over. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

/** What the feed does after a while if it could not read the ledger. */
function tryAgain() {
  const due = retries;
  retries = [];
  for (const retry of due) retry();
}

/** Until it is restored, each read of the ledger fails as it does while another one writes. */
function lock() {
  const spy = spyOn(ledger.database, "query").mockImplementation(() => {
    throw new Error("database is locked");
  });
  return () => spy.mockRestore();
}

const textOf = ({ payload }: EventEnvelope) => JSON.stringify(payload);
const cardOf = ({ callId, brief, answers }: SessionCall) =>
  JSON.stringify([callId, brief, answers]);

/** The chat of a device, as its app keeps it. */
class Device {
  isConnected = false;
  readonly inbox: ConversationControlMessage[] = [];
  readonly events = new Map<string, string>();
  readonly cards = new Map<string, string>();
  #through: string | undefined;

  constructor(
    readonly reader: Reader,
    readonly sessionId: string,
  ) {
    devices.push(this);
  }

  /** What it has not gone through by then is lost. */
  disconnect() {
    this.isConnected = false;
    this.inbox.length = 0;
  }

  connect() {
    this.isConnected = true;
    this.catchUp();
    return this;
  }

  /** Reads what it missed, or everything if that no longer is enough. */
  catchUp() {
    for (let hasMore = this.#through !== undefined; hasMore;) {
      const updates = conversation.updates(this.reader, this.#through!);
      if (updates.state !== "current") break;
      this.#add(updates.events, updates.calls);
      ({ hasMore, through: this.#through } = updates);
      if (!hasMore) return;
    }
    this.read(conversation);
  }

  read(from: ConversationReader) {
    this.events.clear();
    this.cards.clear();
    this.#through = undefined;
    let before: string | undefined;
    do {
      const page = from.page(this.reader, { before, limit: 100 });
      this.#add([...page.events, ...page.open], page.calls);
      this.#through ??= page.through;
      before = page.before ?? undefined;
    } while (before);
  }

  #add(
    events: readonly EventEnvelope[],
    calls: readonly { sessionId: string; call: SessionCall }[],
  ) {
    for (const event of events) this.events.set(event.eventId, textOf(event));
    for (const { sessionId, call } of calls)
      // The daemon knows of a call before anything is said on it, and never tells of one like this.
      if (!call.callId.startsWith("late"))
        this.cards.set(`${sessionId} ${call.callId}`, cardOf(call));
  }

  /**
   * Goes through what has come. Returns the types of the messages. Once it has to read everything
   * again, that is newer than the rest.
   */
  open(): string[] {
    const messages = this.inbox.splice(0);
    if (messages.some(({ type }) => type === "conversation.reload")) this.read(conversation);
    else
      for (const message of messages)
        if (message.type === "conversation.event") this.#add([message.event], []);
        else if (message.type === "conversation.call") this.#add([], [message]);
    return messages.map(({ type }) => type.replace("conversation.", ""));
  }

  /** What it shows, in no particular order. */
  get chat() {
    return [this.events, this.cards].map((of) => Object.fromEntries([...of].toSorted()));
  }
}

const phone = () => new Device({ deviceId: PHONE }, "phone").connect();

/** Says something in a leg and tells of it, as the daemon does inside of the transaction. */
function say(
  sessionId: string,
  eventId: string,
  {
    text = eventId,
    ...event
  }: { text?: string; type?: "UserTurnFinal" | "AssistantTurnFinal" } = {},
) {
  const added = append(ledger, sessionId, {
    eventId,
    type: "UserTurnFinal",
    payload: { turnId: eventId, text },
    ...event,
  });
  feed.event(added);
  return added;
}
const label = (sessionId: string, source: string, sources: Parameters<typeof recordSources>[3]) =>
  recordSources(ledger.database, sessionId, source, sources);

function abandon(work: () => void) {
  expect(() =>
    ledger.database.transaction(() => {
      work();
      throw new Error("Rolled back");
    })(),
  ).toThrow("Rolled back");
}

describe("a device in another leg", () => {
  test("gets an event as it was committed, not as it was rolled back before", async () => {
    const other = phone();
    abandon(() => say("desk", "words", { text: "A draft" }));
    say("desk", "words", { text: "The final words" });
    await settle();
    expect(other.inbox).toMatchObject([{ event: { payload: { text: "The final words" } } }]);
  });

  test.each([
    ["is kept back", [], "kept-out"],
    ["is free", undefined, []],
  ] as const)("reads again once a turn from before it connected %s", async (_, first, verdict) => {
    ledger.conversation.withhold("desk");
    await settle();
    say("desk", "words");
    if (first) label("desk", "words", [...first]);
    await settle();
    // From here on somebody has seen it.
    const other = phone();
    expect(other.events.has("words")).toBe(first !== undefined);

    label("desk", "words", verdict === "kept-out" ? verdict : [...verdict]);
    await settle();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.has("words")).toBe(first === undefined);
  });

  test("reads again if a leg is withheld and deleted at once", async () => {
    say("desk-two", "words");
    const other = phone();
    ledger.conversation.withhold("desk-two");
    beginDeletion(ledger, "desk", "desk-two")();
    await settle();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.size).toBe(0);
  });

  test("reads again once a secret was asked for, also if nothing else happens", async () => {
    say("desk", "words");
    const other = phone();
    askForSecret(ledger, "desk");
    await settle();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.size).toBe(0);
  });

  test("reads again once a Reset shows it more", async () => {
    // It left memory for another reason, so no request for a secret is on record.
    ledger.conversation.withhold("desk");
    say("desk", "words");
    await settle();
    const other = phone();
    expect(other.events.size).toBe(0);
    reset(ledger, "desk");
    await settle();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.size).toBe(1);
  });

  test("reads again once a connection turns out to be of a call that knew the secret", async () => {
    connectCall(ledger, "desk", "call", new Date().toISOString());
    askForSecret(ledger, "desk");
    reset(ledger, "desk");
    limitCall(ledger.database, "desk", "call", "context");
    const other = phone();
    say("desk", "voice:late:user:1");
    await settle();
    expect(other.open()).toEqual(["event"]);
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "desk",
      providerSessionId: "late",
      logicalCallId: "call",
      seconds: 1,
    });
    await settle();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.size).toBe(0);
  });
});

describe("a device that was away", () => {
  test("no longer shows what it got live and what was taken back since", async () => {
    ledger.conversation.withhold("desk");
    await settle();
    const other = phone();
    ledger.database.transaction(() => {
      say("desk", "words");
      label("desk", "words", []);
    })();
    await settle();
    expect(other.open()).toEqual(["event"]);
    other.disconnect();
    label("desk", "words", "kept-out");
    await settle();
    other.connect();
    expect(other.events.size).toBe(0);
  });

  test("no longer shows it after a restart either", async () => {
    ledger.conversation.withhold("desk");
    await settle();
    const other = phone();
    ledger.database.transaction(() => {
      say("desk", "words");
      label("desk", "words", []);
    })();
    await settle();
    expect(other.open()).toEqual(["event"]);
    other.disconnect();
    label("desk", "words", "kept-out");
    feed.close();
    start();
    other.connect();
    expect(other.events.size).toBe(0);
  });

  test("no longer shows a leg that it only heard of live and that was deleted since", async () => {
    const other = phone();
    startSession(ledger, "short");
    say("short", "words");
    await settle();
    expect(other.open()).toEqual(["event"]);
    other.disconnect();
    beginDeletion(ledger, "desk", "short")();
    await settle();
    other.connect();
    expect(other.events.size).toBe(0);
  });

  test("gets the card of a call that has another connection, also if nothing is said on it", () => {
    connectCall(ledger, "desk", "call", new Date().toISOString());
    const { through } = conversation.page({ deviceId: PHONE });
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "desk",
      providerSessionId: "again",
      logicalCallId: "call",
      seconds: 1,
    });
    expect(conversation.updates({ deviceId: PHONE }, through)).toMatchObject({
      calls: [{ call: { callId: "call" } }],
    });
  });
});

describe("while the ledger cannot be read", () => {
  test("what happens waits, and is told in its order", async () => {
    const other = phone();
    say("desk", "one");
    const unlock = lock();
    await settle();
    unlock();
    expect(errors).toHaveLength(1);
    expect(other.inbox).toEqual([]);
    say("desk", "two");
    await settle();
    expect(other.inbox).toMatchObject([
      { event: { eventId: "one" } },
      { event: { eventId: "two" } },
    ]);
    expect(retries).toEqual([]);
  });

  test("it is tried again without anything new", async () => {
    const other = phone();
    say("desk", "one");
    const unlock = lock();
    await settle();
    unlock();
    expect(other.inbox).toEqual([]);
    tryAgain();
    expect(other.open()).toEqual(["event"]);
    expect(retries).toEqual([]);
  });

  test("devices read again at last, once that is possible", async () => {
    const other = phone();
    say("desk", "one");
    feed.call("desk", "call");
    const unlock = lock();
    await settle();
    for (let attempt = 0; attempt < 4; attempt++) tryAgain();
    expect(errors).toHaveLength(5);
    expect(other.inbox).toEqual([]);
    unlock();
    tryAgain();
    expect(other.open()).toEqual(["reload"]);
    expect(other.events.has("one")).toBe(true);
    say("desk", "two");
    await settle();
    expect(other.open()).toEqual(["event"]);
  });
});

test("what is told of a turn does not follow the length of its leg", async () => {
  const costs = [];
  for (const [sessionId, turns] of [
    ["desk", 40],
    ["desk-two", 400],
  ] as const) {
    for (let turn = 0; turn < turns; turn++) say(sessionId, `${sessionId}-${turn}`);
    askForSecret(ledger, sessionId);
    ledger.conversation.withhold(sessionId);
    const other = phone();
    await settle();
    other.open();
    // Both in the leg that is withheld, and after its Reset.
    for (const isReset of [false, true]) {
      if (isReset) reset(ledger, sessionId);
      say(sessionId, `${sessionId}-first-${isReset}`);
      await settle();
      other.open();
      const { rows, queries, restore } = countReads(ledger.database);
      for (let turn = 0; turn < 5; turn++) {
        const eventId = `${sessionId}-later-${isReset}-${turn}`;
        ledger.database.transaction(() => {
          say(sessionId, eventId);
          label(sessionId, eventId, []);
        })();
        await settle();
        label(sessionId, eventId, "kept-out");
        await settle();
      }
      restore();
      costs.push([rows(), queries()]);
      expect(other.inbox.length).toBeGreaterThan(4);
    }
    other.disconnect();
  }
  expect(costs.slice(2)).toEqual(costs.slice(0, 2));
});

/**
 * Whatever happens in whatever order, each device ends up with what somebody sees who reads the
 * conversation for the first time.
 */
test.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "devices agree with the ledger, whatever happens (%i)",
  async (seed) => {
    const pick = numbers(seed);
    const one = <T>(of: readonly T[]) => of[pick(of.length)]!;
    const all = [
      new Device({}, "desk"),
      new Device({ deviceId: PHONE }, "phone"),
      new Device({ deviceId: TABLET }, "tablet"),
    ];
    const own = new Set(all.map(({ sessionId }) => sessionId));
    let legs = ["desk", "desk-two", "phone", "phone-two", "tablet"];
    const records = new CallRecords(ledger.database);
    const sources: { sessionId: string; source: string }[] = [];
    const connections: { sessionId: string; connection: string }[] = [];
    const limits: { sessionId: string; connection: string; turnId: string }[] = [];
    const deletions: (() => void)[] = [];
    const links: (() => void)[] = [];
    let unlock: (() => void) | undefined;
    let count = 0;

    function call(sessionId: string) {
      const connection = `call-${++count}`;
      connectCall(ledger, sessionId, connection, new Date().toISOString());
      records.end(sessionId, connection, new Date().toISOString(), false);
      records.saveBrief(sessionId, connection, "They talked.");
      connections.push({ sessionId, connection });
      feed.call(sessionId, connection);
    }
    for (const sessionId of legs) call(sessionId);

    /** One thing that is said or done, with what is known of it by then. */
    function speak(isKept = true) {
      const sessionId = one(legs);
      const spoken = connections.filter((connection) => connection.sessionId === sessionId);
      const id = ++count;
      const known = [[], "kept-out", [{ kind: "web" }], "unrecorded"] as const;
      const mark = (source: string) => {
        sources.push({ sessionId, source });
        if (pick(2)) label(sessionId, source, one(known));
      };
      const kind = pick(4);
      if (kind === 0) {
        const taskId = `task-${id}`;
        // The fixture cannot do this inside of a transaction.
        if (isKept && pick(2) && spoken.length) {
          const { connection } = one(spoken);
          delegate(
            ledger,
            sessionId,
            connection,
            taskId,
            ledger.sessionEventSequence(sessionId) + 1,
          );
          feed.call(sessionId, connection);
        }
        const accepted = append(ledger, sessionId, {
          type: "TaskAccepted",
          taskId,
          source: "system",
          payload: { title: `Request ${id}` },
        });
        feed.event(accepted);
        mark(taskId);
      } else if (kind === 1) {
        const eventId = `reply-${id}`;
        const [task] = sources
          .filter((source) => source.sessionId === sessionId && source.source.startsWith("task"))
          .slice(-1);
        feed.event(
          append(ledger, sessionId, {
            eventId,
            type: "AssistantTurnFinal",
            ...(task && pick(2) && { taskId: task.source }),
            payload: { turnId: eventId, text: `Reply ${pick(1_000)}` },
          }),
        );
        mark(eventId);
      } else {
        const role = one(["user", "assistant"]);
        const eventId = spoken.length
          ? `voice:${one(spoken).connection}:${role}:${id}`
          : `turn-${id}`;
        say(sessionId, eventId, {
          text: `Words ${pick(1_000)}`,
          type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        });
        mark(eventId);
      }
      if (pick(12) === 0) ledger.conversation.withhold(sessionId);
    }

    const actions: [weight: number, () => void][] = [
      [30, () => speak()],
      [
        8,
        () => {
          // The same is said again, with other words.
          const before = count;
          const lengths = [sources.length, connections.length];
          abandon(() => speak(false));
          [sources.length, connections.length] = lengths as [number, number];
          count = before;
          if (pick(2)) speak();
        },
      ],
      [
        14,
        () => {
          const source = one(sources);
          if (source && legs.includes(source.sessionId))
            label(source.sessionId, source.source, one<Sources>([[], "kept-out"]));
        },
      ],
      [
        6,
        () => {
          const { sessionId, connection } = one(connections);
          if (!legs.includes(sessionId)) return;
          const turnId = `about-${++count}`;
          limitCall(
            ledger.database,
            sessionId,
            connection,
            pick(3) ? { turnId } : one(["context", "unrecorded"]),
          );
          limits.push({ sessionId, connection, turnId });
        },
      ],
      [
        6,
        () => {
          const limit = one(limits);
          if (limit && legs.includes(limit.sessionId))
            clearTurn(ledger.database, limit.sessionId, limit.connection, limit.turnId);
        },
      ],
      [4, () => askForSecret(ledger, one(legs))],
      [
        2,
        () => {
          // What a thread read of a recap is cut from it, together with all that it asked for since.
          const [sessionId, other] = [one(legs), one(legs)];
          const { pointerId } = saveCall(ledger, other, "harbour");
          const { threadGeneration } = ledger.operatorGeneration(sessionId)!;
          const thread = { sessionId, threadId: `${sessionId}/${threadGeneration}` };
          recordLegReads(ledger.database, thread, [
            { pointerId, parentSessionId: other, kind: "episode", refId: "harbour" },
          ]);
          askForSecret(ledger, sessionId);
          withdrawPointer(ledger.database, pointerId);
        },
      ],
      [3, () => ledger.conversation.withhold(one(legs))],
      [2, () => abandon(() => ledger.conversation.withhold(one(legs)))],
      [4, () => reset(ledger, one(legs))],
      [2, () => call(one(legs))],
      [
        1,
        () => {
          const gone = one(
            legs.filter((sessionId) => !own.has(sessionId) && !sessionId.startsWith("phone")),
          );
          if (!gone) return;
          legs = legs.filter((sessionId) => sessionId !== gone);
          if (pick(2)) ledger.conversation.withhold(gone);
          const complete = beginDeletion(ledger, "desk", gone);
          if (pick(2)) complete();
          else deletions.push(complete);
        },
      ],
      [2, () => deletions.pop()?.()],
      [
        2,
        () => {
          const sessionId = `more-${++count}`;
          startSession(ledger, sessionId);
          legs.push(sessionId);
          call(sessionId);
        },
      ],
      [
        10,
        () => {
          const device = one(all);
          if (device.isConnected) device.disconnect();
          else device.connect();
        },
      ],
      [8, () => void one(all).open()],
      [
        2,
        () => {
          // A connection from before is only now known to be of a call.
          const sessionId = one(legs);
          const first = connections.find((connection) => connection.sessionId === sessionId);
          const connection = `late-${++count}`;
          say(sessionId, `voice:${connection}:${one(["user", "assistant"])}:1`);
          if (pick(2)) limitCall(ledger.database, sessionId, connection, "context");
          const { connection: callId } = first!;
          links.push(() => {
            ledger.usage.upsertVoiceUsage({
              voiceSessionId: sessionId,
              providerSessionId: connection,
              logicalCallId: callId,
              seconds: 1,
            });
            feed.call(sessionId, callId);
          });
        },
      ],
      [2, () => links.pop()?.()],
      [
        1,
        () => {
          for (const device of all) device.disconnect();
          feed.close();
          retries = [];
          start();
        },
      ],
    ];
    const total = actions.reduce((sum, [weight]) => sum + weight, 0);

    for (let step = 0; step < 250; step++) {
      tick();
      let at = pick(total);
      actions.find(([weight]) => (at -= weight) < 0)![1]();
      // Several things can happen before anyone is told, and then the ledger may be locked.
      if (pick(3)) continue;
      if (pick(5) === 0) unlock = lock();
      await settle();
      unlock?.();
      unlock = undefined;
      if (pick(4)) continue;

      while (retries.length) tryAgain();
      await settle();
      for (const device of all) {
        if (!device.isConnected) continue;
        device.open();
        const fresh = new Device(device.reader, "");
        devices.pop();
        fresh.read(conversationReader(ledger));
        const [events, cards] = device.chat;
        // The chat of its own leg comes over another way.
        const [theirs, theirCards] = fresh.chat;
        for (const [eventId, text] of Object.entries(theirs!))
          if (ownEvents().get(eventId) === device.sessionId) events![eventId] = text;
        for (const [name, card] of Object.entries(theirCards!))
          if (name.startsWith(`${device.sessionId} `)) cards![name] = card;
        expect([step, events, cards]).toEqual([step, theirs, theirCards] as never);
      }
    }
    for (const error of errors) expect(String(error)).toContain("database is locked");
  },
);

/** The session of each event. */
const ownEvents = () =>
  new Map(
    ledger.database.query("SELECT event_id, session_id FROM session_events").values() as [
      string,
      string,
    ][],
  );
