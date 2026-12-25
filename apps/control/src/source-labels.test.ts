import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceLabel } from "@overseer/protocol";
import type { AmbientSource } from "./ambient-context.ts";
import { Ledger } from "./ledger.ts";
import { exchange, pointerTools, saveCall, startSession } from "./main-conversation-fixture.ts";
import { linkWork } from "./main-conversation.ts";
import {
  ambientSources,
  helperSource,
  pluginSources,
  recordedSources,
  recordSources,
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
    reopen(sql: string) {
      ledger.database.exec(sql);
      ledger.close();
      return (ledger = new Ledger(path));
    },
  };
}

const chat: SourceLabel = { kind: "whatsapp", ref: "chat-1", name: "Climbing club" };

/** A call of this session whose recap was written from these tasks. */
function recapOf(ledger: Ledger, sessionId: string, topic: string, tasks: readonly string[]) {
  const pointer = saveCall(ledger, sessionId, topic);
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
  expect(recap.sources).toBeUndefined();

  recordSources(database, "today", club, [chat]);
  expect(recap.sources).toEqual([chat]);
  recordSources(database, "today", plain, [{ kind: "calendar", isCarried: true }]);
  expect(recap.sources).toHaveLength(2);

  // One source that is kept out keeps out the whole recap, and later ones do not bring it back.
  recordSources(database, "today", plain, undefined);
  recordSources(database, "today", plain, []);
  expect(recordedSources(database, "today", plain)).toEqual({ sources: undefined });
  expect(recap.sources).toBeNull();
  const other = recapOf(ledger, "today", "passwords", [secret, club]);
  expect(other.sources).toBeUndefined();
  recordSources(database, "today", club, undefined);
  expect(other.sources).toBeNull();
});

test("what a pointer opens to brings its labels, and another session's only their kinds", async () => {
  const { ledger } = openLedger();
  startSession(ledger, "earlier");
  startSession(ledger, "today");
  const { database } = ledger;
  const club = exchange(ledger, "earlier", "What did the club say?", "They meet on Tuesday");
  recordSources(database, "earlier", club, [chat]);
  const labelled = recapOf(ledger, "earlier", "climbing", [club]);
  const secret = exchange(ledger, "earlier", "Open the vault", "Done");
  recordSources(database, "earlier", secret, undefined);
  const keptOut = recapOf(ledger, "earlier", "vault", [secret]);
  const old = saveCall(ledger, "earlier", "kites");

  const own = pointerTools(ledger, "earlier");
  expect(await own.peek(labelled.pointerId)).toMatchObject({ sourceLabels: [chat] });
  expect(await own.peek(keptOut.pointerId)).toMatchObject({ privateContext: true });
  expect(await own.peek(keptOut.pointerId)).not.toHaveProperty("sourceLabels");
  expect(await own.peek(old.pointerId)).toMatchObject({ privateContext: false, sourceLabels: [] });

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
  expect(peeked).toMatchObject({ kind: "untrusted", privateContext: true });
  expect(peeked).not.toHaveProperty("sourceLabels");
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
  expect(ledger.contextPointers.getPointer(pointerId)).toEqual(before);
  expect(recordedSources(ledger.database, "today", task)).toBeUndefined();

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
  const say = (text: string, sources?: SourceLabel[]) =>
    transcripts.commit("today/1", {
      kind: "message",
      payload: JSON.stringify({ message: { role: "assistant", content: text } }),
      capture: { role: "assistant", text, ...(sources && { sources }) },
    });
  say("Hello");
  say("The club meets on Tuesday", [chat]);
  expect(
    ledger.brainTranscripts.readPage({ voiceSessionId: "today", threadGeneration: 1 }, 0, 9),
  ).toEqual([
    { sequence: 1, capture: { role: "assistant", text: "Hello" } },
    { sequence: 2, capture: null },
  ]);
});

test("a plugin is known by its name, and one that shows a camera or a secret stays out", () => {
  expect(pluginSources("whatsapp-mcp")).toEqual([{ kind: "whatsapp", ref: "whatsapp-mcp" }]);
  expect(pluginSources("tide-tables")).toEqual([{ kind: "connector", ref: "tide-tables" }]);
  expect(pluginSources("cam-kontrol")).toBeUndefined();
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
  const told = (source: AmbientSource, ...keys: string[]) =>
    ambientSources(
      database,
      "today",
      source,
      keys.map((key) => ({ key })),
    );
  expect(told("episodes", labelled, old)).toEqual([chat]);
  expect(told("episodes", old)).toEqual([]);

  // A result counts with what its helper read. Without a record nobody knows what that was.
  recordSources(database, "today", helperSource("helper-1"), [{ kind: "mail" }]);
  expect(told("results", "helper-1")).toEqual([{ kind: "mail" }]);
  expect(told("results", "helper-1", "helper-2")).toBeUndefined();
  expect(told("calendar", "event")).toEqual([{ kind: "calendar" }]);
});
