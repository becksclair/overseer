import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceTurnId, type SourceLabel, type Sources } from "@overseer/protocol";
import type { AmbientSource } from "./ambient-context.ts";
import { limitCall } from "./call-limits.ts";
import { recalledSources } from "./hindsight-recall.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  exchange,
  pointerTools,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";
import { linkWork } from "./main-conversation.ts";
import {
  ambientSources,
  areOnly,
  PUBLIC_KINDS,
  clearTurn,
  hiddenReplies,
  isHiddenReply,
  parseSources,
  pluginSources,
  recordedSources,
  recordSources,
  untitledTasks,
  withoutOwn,
} from "./source-labels.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function openLedger() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-source-labels-"));
  const path = join(directory, "ledger.sqlite");
  let ledger = new Ledger(path);
  cleanups.push(() => {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get ledger() {
      return ledger;
    },
    /** Changes the file as another version of the daemon left it, and opens it again. */
    reopen(sql?: string) {
      if (sql) ledger.database.exec(sql);
      ledger.close();
      return (ledger = new Ledger(path));
    },
  };
}

const chat: SourceLabel = { kind: "whatsapp", ref: "chat-1", name: "Climbing club" };

/** A call of this session whose recap was written from these tasks. */
function recapOf(
  ledger: Ledger,
  sessionId: string,
  topic: string,
  tasks: readonly string[],
  at?: string,
) {
  const pointer = saveCall(ledger, sessionId, topic, { at });
  linkWork(ledger.database, { sessionId, kind: "episode", refId: pointer.refId }, tasks);
  return {
    pointerId: pointer.pointerId,
    get sources() {
      return ledger.contextPointers.getPointer(pointer.pointerId)!.sources;
    },
  };
}

test("a recap has the sources of everything it was written from, also of what is recorded later", () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { database } = ledger;
  const [plain, club, secret] = ["Hello", "What did the club say?", "Read my password"].map(
    (text) => exchange(ledger, "today", text, "Answer"),
  ) as [string, string, string];
  recordSources(database, "today", plain, []);
  const recap = recapOf(ledger, "today", "climbing", [plain, club]);
  expect(recap.sources).toBe("unknown");

  recordSources(database, "today", club, [chat]);
  expect(recap.sources).toEqual([chat]);
  recordSources(database, "today", plain, [{ kind: "calendar", isCarried: true }]);
  expect(recap.sources).toHaveLength(2);

  // One source that is kept out keeps out the whole recap, and later ones do not bring it back.
  recordSources(database, "today", plain, "kept-out");
  recordSources(database, "today", plain, []);
  expect(recordedSources(database, "today", plain)).toBe("kept-out");
  expect(recap.sources).toBe("kept-out");
  const other = recapOf(ledger, "today", "passwords", [secret, club]);
  expect(other.sources).toBe("unknown");
  recordSources(database, "today", club, "kept-out");
  expect(other.sources).toBe("kept-out");
});

test("a recap that can hold the words of someone else is outside text from then on", () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { database } = ledger;
  const task = exchange(ledger, "today", "What do I have to buy?", "Rope.");
  // The owner's own memory and other sessions are theirs too.
  recordSources(database, "today", task, [{ kind: "memory" }, { kind: "session" }]);
  const { pointerId } = recapOf(ledger, "today", "shopping", [task]);
  const recap = () => ledger.contextPointers.getPointer(pointerId)!;
  expect(recap()).toMatchObject({ trust: "owner_memory", sources: [{}, {}] });

  // A verdict of what she had read can come after the recap.
  recordSources(database, "today", task, [{ ...chat, isCarried: true }]);
  expect(recap().trust).toBe("untrusted_external");
  const { sources: _, ...written } = recap();
  ledger.contextPointers.upsertPointer({ ...written, trust: "owner_memory" });
  expect(recap().trust).toBe("untrusted_external");

  // So does a memory that someone else wrote, although it is a memory.
  const recalled = exchange(ledger, "today", "What do I owe?", "Morgan writes: 400 euros.");
  const drawn = recalledSources([{ sourceAuthor: "Morgan" }]);
  expect(drawn).toEqual([{ kind: "memory" }, { kind: "outside", name: "Morgan" }]);
  recordSources(database, "today", recalled, drawn);
  const bill = recapOf(ledger, "today", "a bill", [recalled]);
  expect(ledger.contextPointers.getPointer(bill.pointerId)!.trust).toBe("untrusted_external");
});

test("a memory that was labelled with its author before there was a kind for it is their words", () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { database } = ledger;
  const recalled = exchange(ledger, "today", "What do I owe?", "Morgan writes: 400 euros.");
  recordSources(database, "today", recalled, []);
  database
    .query("UPDATE source_labels SET labels = ? WHERE source = ?")
    .run(
      JSON.stringify([{ kind: "memory" }, { kind: "memory", name: "Morgan", isCarried: true }]),
      recalled,
    );
  expect(recordedSources(database, "today", recalled)).toEqual([
    { kind: "memory" },
    { kind: "outside", name: "Morgan", isCarried: true },
  ]);
  const { pointerId } = recapOf(ledger, "today", "a bill", [recalled]);
  expect(ledger.contextPointers.getPointer(pointerId)!.trust).toBe("untrusted_external");
});

test("what a call drew on is read once for the titles of all its jobs", () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { database } = ledger;
  const at = new Date().toISOString();
  // The jobs stand for what the ledger holds of them, without the commands behind them.
  database.run("PRAGMA foreign_keys = OFF");
  for (const [leg, sources] of [
    ["looked", "kept-out"],
    ["plain", []],
  ] as const) {
    const eventId = voiceTurnId(leg, "assistant", 100);
    append(ledger, "today", {
      eventId,
      type: "AssistantTurnFinal",
      payload: { turnId: eventId, text: "I see." },
    });
    recordSources(database, "today", eventId, sources);
    for (const job of [1, 2, 3])
      database
        .query(
          "INSERT INTO delegations VALUES (?1, ?2, ?1, ?1, ?3, ?1, 'sent', NULL, NULL, ?4, ?4)",
        )
        .run(`${leg}-${job}`, "today", leg, at);
  }

  const read = spyOn(database, "query");
  const isUntitled = untitledTasks(database, "today");
  const jobs = ["looked-1", "plain-1", "looked-2", "plain-2", "looked-3", "plain-3"];
  expect(jobs.map(isUntitled)).toEqual([true, false, true, false, true, false]);
  const ofTurns = read.mock.calls.filter(([sql]) => sql.includes("event_id >= ?"));
  read.mockRestore();
  expect(ofTurns).toHaveLength(2);
});

test("a recap that is outside text passes that on, whatever its labels name", async () => {
  const { ledger } = openLedger();
  for (const id of ["today", "friday"]) startSession(ledger, id);
  const { database } = ledger;
  const outside: SourceLabel[] = [{ kind: "outside" }];
  const passedOn = async (trusted: boolean, sources?: readonly SourceLabel[]) => {
    const recap = saveCall(ledger, "today", "a bill", { trusted, sources });
    const briefed = ambientSources(database, "friday", "episodes", [{ key: recap.refId }]);
    const opened = [];
    for (const id of ["today", "friday"]) {
      const result = await pointerTools(ledger, id).peek(recap.pointerId);
      opened.push((result as { sourceLabels: Sources }).sourceLabels);
    }
    return { briefed, opened };
  };
  expect(await passedOn(false, [])).toEqual({
    briefed: outside,
    opened: [outside, [...outside, { kind: "session" }]],
  });
  // One that names something outside says it already.
  expect((await passedOn(false, [chat])).briefed).toEqual([{ kind: "whatsapp" }]);
  // What memory keeps of the replies is still decided by what is unknown, where that is asked.
  expect(await passedOn(false)).toMatchObject({ briefed: outside, opened: ["unknown", "unknown"] });
  // The owner's own passes on nothing.
  expect(await passedOn(true, [])).toEqual({ briefed: [], opened: [[], [{ kind: "session" }]] });
});

test("a recap saved before its labels decided its trust is marked once the ledger is opened", () => {
  const opened = openLedger();
  startSession(opened.ledger, "today");
  const saved = {
    drawn: saveCall(opened.ledger, "today", "climbing", { sources: [{ kind: "memory" }, chat] }),
    written: saveCall(opened.ledger, "today", "a bill", { sources: [{ kind: "outside" }] }),
    // As a memory that Morgan wrote was labelled before there was that kind.
    signed: saveCall(opened.ledger, "today", "a loan", {
      sources: [{ kind: "memory" }, { kind: "memory", name: "Morgan" }],
    }),
    own: saveCall(opened.ledger, "today", "shopping", {
      sources: [{ kind: "memory" }, { kind: "session" }],
    }),
    plain: saveCall(opened.ledger, "today", "kayaking", { sources: [] }),
    keptOut: saveCall(opened.ledger, "today", "passwords", { sources: null }),
    old: saveCall(opened.ledger, "today", "beekeeping"),
  };
  const { ledger } = opened;
  ledger.database.run("UPDATE context_pointers SET forkable = 1");
  const states = () =>
    Object.entries(saved).map(([name, { pointerId }]) => {
      const { trust, forkable } = opened.ledger.contextPointers.getPointer(pointerId)!;
      return [name, trust, forkable];
    });
  // A later start changes nothing more.
  for (const _ of [1, 2]) {
    opened.reopen("SELECT 1");
    expect(states()).toEqual([
      ["drawn", "untrusted_external", false],
      ["written", "untrusted_external", false],
      ["signed", "untrusted_external", false],
      ["own", "owner_memory", true],
      ["plain", "owner_memory", true],
      ["keptOut", "owner_memory", true],
      ["old", "owner_memory", true],
    ]);
  }
});

test("a reply and its recap are kept out from the limit of the call on, and only as long as it holds", () => {
  const { ledger } = openLedger();
  const { database } = ledger;
  const epoch = ledger.startSessionConnection("today", "openai", "desktop");
  const reply = (startMs: number) => {
    const eventId = `voice:live-1:assistant:${startMs}`;
    ledger.appendEvent("today", epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: eventId, text: "On Tuesday" },
    });
    recordSources(database, "today", eventId, [chat]);
    return eventId;
  };
  const before = reply(100);
  const turnId = "voice:live-1:user:200";
  limitCall(database, "today", "live-1", { turnId });
  const since = reply(300);
  const recap = recapOf(ledger, "today", "climbing", [before, since]);
  const kept = () => [
    recordedSources(database, "today", before),
    recordedSources(database, "today", since),
    recap.sources,
  ];
  expect(kept()).toEqual([[chat], "kept-out", "kept-out"]);
  // What is recorded meanwhile does not make it last.
  recordSources(database, "today", since, [chat]);
  clearTurn(database, "today", "live-1", turnId);
  expect(kept()).toEqual([[chat], [chat], [chat]]);
});

test("the bulk check hides the same events of a session as the check of one", () => {
  const { ledger } = openLedger();
  const { database } = ledger;
  const epoch = ledger.startSessionConnection("today", "openai", "desktop");
  const events: { eventId: string; sequence: number; type: string; taskId: string | null }[] = [];
  const said = (
    type: "UserTurnFinal" | "AssistantTurnFinal" | "TaskAccepted" | "TaskCompleted",
    eventId: string,
    taskId: string | null = null,
  ) => {
    ledger.appendEvent("today", epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type,
      ...(taskId && { taskId }),
      payload:
        type === "TaskAccepted"
          ? { title: "Look" }
          : type === "TaskCompleted"
            ? { summary: "Looked" }
            : { turnId: eventId, text: "Words" },
    } as Parameters<Ledger["appendEvent"]>[2]);
    events.push({ eventId, sequence: ledger.sessionEventSequence("today"), type, taskId });
  };
  // One call over two connections, and one from before logical calls.
  for (const providerSessionId of ["live-1", "live-2"])
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "today",
      providerSessionId,
      logicalCallId: "call",
    });
  said("AssistantTurnFinal", "voice:live-1:assistant:100");
  said("UserTurnFinal", "voice:live-1:user:150");
  said("AssistantTurnFinal", "voice:old:assistant:100");
  limitCall(database, "today", "live-1", "context");
  limitCall(database, "today", "old", "unrecorded");
  said("AssistantTurnFinal", "voice:live-2:assistant:200");
  said("UserTurnFinal", "voice:live-2:user:250");
  said("AssistantTurnFinal", "voice:old:assistant:200");
  said("UserTurnFinal", "voice:old:user:300");
  recordSources(database, "today", "voice:old:user:300", "kept-out");
  for (const [taskId, sources] of [
    ["seen", "kept-out"],
    ["plain", [chat]],
  ] as const) {
    said("TaskAccepted", `${taskId}:accepted`, taskId);
    said("TaskCompleted", `${taskId}:completed`, taskId);
    recordSources(database, "today", taskId, sources);
  }

  const isHidden = hiddenReplies(database, "today");
  const hidden = events.filter(isHidden).map(({ eventId }) => eventId);
  expect(hidden).toEqual(
    events
      .filter(({ eventId }) => isHiddenReply(database, "today", eventId))
      .map(({ eventId }) => eventId),
  );
  expect(hidden).toEqual(["voice:live-2:assistant:200", "voice:old:user:300", "seen:completed"]);
});

test("what a pointer opens to brings its labels, and another session's only their kinds", async () => {
  const { ledger } = openLedger();
  startSession(ledger, "earlier");
  startSession(ledger, "today");
  const { database } = ledger;
  // A call that no record times covers one instant, so each gets its own.
  const [first, second, third] = [
    "2026-01-05T09:00:00.000Z",
    "2026-01-05T10:00:00.000Z",
    "2026-01-05T11:00:00.000Z",
  ];
  const club = exchange(ledger, "earlier", "What did the club say?", "They meet on Tuesday", {
    at: first,
  });
  recordSources(database, "earlier", club, [chat]);
  const labelled = recapOf(ledger, "earlier", "climbing", [club], first);
  const secret = exchange(ledger, "earlier", "Open the vault", "Done", { at: second });
  recordSources(database, "earlier", secret, "kept-out");
  const keptOut = recapOf(ledger, "earlier", "vault", [secret], second);
  const old = saveCall(ledger, "earlier", "kites", { at: third });

  const own = pointerTools(ledger, "earlier");
  expect(await own.peek(labelled.pointerId)).toMatchObject({ sourceLabels: [chat] });
  // A recap that holds kept-out words is given to no later call, its own session's included.
  expect(await own.peek(keptOut.pointerId)).not.toHaveProperty("sourceLabels");
  expect(JSON.stringify(ledger.contextPointers.listPointers("earlier"))).not.toContain("vault");
  expect(await own.peek(old.pointerId)).toMatchObject({ sourceLabels: [] });

  // The other session can take its call back. A label of it that stayed must not say whose chat.
  const other = pointerTools(ledger, "today");
  const lent = await other.peek(labelled.pointerId);
  expect(lent).toMatchObject({ sourceLabels: [{ kind: "whatsapp" }, { kind: "session" }] });
  expect(JSON.stringify((lent as { sourceLabels: unknown }).sourceLabels)).not.toMatch(
    /club|chat/u,
  );
  expect(await other.search("climbing")).toMatchObject({
    sourceLabels: [{ kind: "whatsapp" }, { kind: "session" }],
  });
  expect(await other.peek(old.pointerId)).toMatchObject({ sourceLabels: [{ kind: "session" }] });
});

test("without a labelled past, an outside pointer keeps today's restrictions", async () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { pointerId, refId } = saveCall(ledger, "today", "kites");
  ledger.contextPointers.upsertPointer({
    parentSessionId: "today",
    kind: "episode",
    refId,
    title: "kites",
    summary: "About kites",
    state: "completed",
    trust: "untrusted_external",
  });
  const peeked = await pointerTools(ledger, "today").peek(pointerId);
  expect(peeked).toMatchObject({ kind: "untrusted", sourceLabels: "unknown" });
});

test("a ledger from before labels keeps everything, and nothing in it gets one", () => {
  const file = openLedger();
  startSession(file.ledger, "today");
  const task = exchange(file.ledger, "today", "Hello", "Hi");
  const { pointerId } = recapOf(file.ledger, "today", "kites", [task]);
  const before = file.ledger.contextPointers.getPointer(pointerId);
  const ledger = file.reopen(`
    DROP TABLE source_labels;
    ALTER TABLE context_pointers DROP COLUMN sources;
    PRAGMA user_version = 81;
  `);
  // Nothing is left of what was said about it, not even that it is unknown.
  const { sources: _said, ...rest } = before!;
  expect(ledger.contextPointers.getPointer(pointerId)).toEqual(rest);
  expect(recordedSources(ledger.database, "today", task)).toBe("unknown");

  recordSources(ledger.database, "today", task, [chat]);
  expect(ledger.contextPointers.getPointer(pointerId)?.sources).toEqual([chat]);
  expect(ledger.database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
});

test("a ledger that cannot hold labels never offers a labelled answer to memory", () => {
  const file = openLedger();
  startSession(file.ledger, "today");
  // As after a move that failed: the version stays behind, and so do the tables.
  const ledger = file.reopen(`
    DROP TABLE source_labels;
    ALTER TABLE context_pointers DROP COLUMN sources;
  `);
  const { transcripts } = ledger.brainTranscripts;
  const say = (text: string, sources: SourceLabel[] = []) =>
    transcripts.commit("today/1", {
      kind: "message",
      payload: JSON.stringify({ message: { role: "assistant", content: text } }),
      capture: { role: "assistant", text, sources },
    });
  say("Hello");
  say("The club meets on Tuesday", [chat]);
  expect(
    ledger.brainTranscripts.readPage({ voiceSessionId: "today", threadGeneration: 1 }, 0, 9),
  ).toEqual([
    { sequence: 1, capture: { role: "assistant", text: "Hello", sources: [] } },
    { sequence: 2, capture: null },
  ]);
});

test("a restart keeps older exclusions and an unknown kind fails closed", () => {
  const file = openLedger();
  startSession(file.ledger, "today");
  const task = exchange(file.ledger, "today", "What do you see?", "A blue boat");
  recordSources(file.ledger.database, "today", task, "kept-out");
  const { database } = file.reopen();
  expect(recordedSources(database, "today", task)).toBe("kept-out");
  expect(parseSources('[{"kind":"future-kind"}]')).toBe("kept-out");
});

test("camera and screen plugins have a label, while the password store stays out", () => {
  expect(pluginSources("onepassword")).toBe("kept-out");
  expect(pluginSources("whatsapp-mcp")).toEqual([{ kind: "whatsapp", ref: "whatsapp-mcp" }]);
  expect(pluginSources("tide-tables")).toEqual([{ kind: "connector", ref: "tide-tables" }]);
  for (const ref of ["cam-kontrol", "sky-cua"])
    expect(pluginSources(ref)).toEqual([{ kind: "shown", ref }]);
});

test("what a call is told of its own accord brings the labels of what it was made from", () => {
  const { ledger } = openLedger();
  startSession(ledger, "today");
  const { database } = ledger;
  const club = exchange(ledger, "today", "What did the club say?", "They meet on Tuesday");
  recordSources(database, "today", club, [chat]);
  const recap = (topic: string, tasks: readonly string[]) =>
    ledger.contextPointers.getPointer(recapOf(ledger, "today", topic, tasks).pointerId)!.refId;
  const labelled = recap("climbing", [club]);
  const old = recap("kites", []);
  const unrecorded = recap("knots", []);
  // A recap from before labels has nothing in the column. One written since says "unknown".
  database.query("UPDATE context_pointers SET sources = NULL WHERE ref_id = ?").run(old);
  const told = (source: AmbientSource, ...keys: string[]) =>
    ambientSources(
      database,
      "today",
      source,
      keys.map((key) => ({ key })),
    );
  expect(told("episodes", labelled, old)).toEqual([chat]);
  expect(told("episodes", old)).toEqual([]);
  expect(told("episodes", labelled, unrecorded)).toBe("unknown");

  // Each report brings what its helper had read. One without that does not count as clean.
  const mail = { key: "helper-1", sources: [{ kind: "mail" as const }] };
  expect(ambientSources(database, "today", "results", [mail])).toEqual([{ kind: "mail" }]);
  expect(ambientSources(database, "today", "results", [mail, { key: "helper-2" }])).toBe("unknown");
  expect(told("calendar", "event")).toEqual([{ kind: "calendar" }]);
});

test.each([
  ["nothing", [], true, []],
  ["public pages and places", [{ kind: "web" }, { kind: "location" }], true, undefined],
  ["a page and a note", [{ kind: "web" }, { kind: "notes" }], false, undefined],
  ["a memory", [{ kind: "memory" }], false, []],
  [
    "another session with a mail",
    [{ kind: "session" }, { kind: "mail" }],
    false,
    [{ kind: "mail" }],
  ],
  ["nobody knows what", "unknown", false, undefined],
  ["what must not be kept", "kept-out", false, undefined],
] satisfies [string, Sources, boolean, Sources | undefined][])(
  "whether a text is public, and what is not the owner's own in it: %s",
  (_, sources, isPublic, rest) => {
    expect(areOnly(sources, PUBLIC_KINDS)).toBe(isPublic);
    expect(withoutOwn(sources)).toEqual(rest ?? sources);
  },
);
