import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { type BrainTurn, brainThreadId } from "./brain-transcript-store.ts";
import { startBoundSession } from "./test-support.ts";
import { voiceNoteTag } from "./voice-note.ts";

let directories: string[] = [];
afterEach(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories = [];
});

function ledgerWithSession() {
  const directory = mkdtempSync(join(tmpdir(), "brain-transcripts-"));
  directories.push(directory);
  const path = join(directory, "ledger.sqlite");
  const ledger = new Ledger(path);
  ledger.startSessionConnection("voice-1", "openai", "desktop");
  return { ledger, path };
}

// Records are opaque to the store: kinds and payloads here are arbitrary strings.
const user = (text: string) => ({
  kind: "message",
  payload: JSON.stringify({ role: "user", text }),
  capture: { role: "user" as const, text, sources: [] },
});
const assistant = (text: string) => ({
  kind: "message",
  payload: JSON.stringify({ role: "assistant", text }),
  capture: { role: "assistant" as const, text, sources: [] },
});
/** What the operator gets back. What memory may keep of it is only for memory. */
const loaded = ({ kind, payload }: { kind: string; payload: string }) => ({ kind, payload });
const record = (kind: string, payload = "{}") => ({ kind, payload });

describe("brain transcript store", () => {
  test("commits turns in order per generation and loads them back unchanged", () => {
    const { ledger } = ledgerWithSession();
    const { transcripts } = ledger.brainTranscripts;
    const first = brainThreadId("voice-1", 1);
    const second = brainThreadId("voice-1", 2);
    transcripts.commit(first, record("admission", "c1"));
    transcripts.commit(first, user("hello"));
    transcripts.commit(first, record("message", "aborted partial"));
    transcripts.commit(first, assistant("hi"));
    transcripts.commit(second, user("again"));
    expect(transcripts.load(first)).toEqual([
      record("admission", "c1"),
      loaded(user("hello")),
      record("message", "aborted partial"),
      loaded(assistant("hi")),
    ]);
    expect(transcripts.load(second)).toEqual([loaded(user("again"))]);
    expect(transcripts.load(brainThreadId("voice-1", 3))).toEqual([]);
  });

  test("keeps what a reply left for the voice out of memory, and not out of the record", () => {
    const { ledger } = ledgerWithSession();
    const store = ledger.brainTranscripts;
    const tag = voiceNoteTag("voice-1");
    const note = `<${tag}>Give the courier time from your calendar.</${tag}>`;
    const seen: string[] = [];
    store.onCommitted(({ text }) => seen.push(text));
    store.transcripts.commit("voice-1/1", assistant(`Nora wrote.\n\n${note}`));
    store.transcripts.commit("voice-1/1", assistant(note));
    expect(seen).toEqual(["Nora wrote."]);
    expect(store.readPage({ voiceSessionId: "voice-1", threadGeneration: 1 }, 0, 10)).toMatchObject(
      [{ capture: { text: "Nora wrote." } }, { capture: null }],
    );
    expect(store.transcripts.load("voice-1/1")).toEqual([
      loaded(assistant(`Nora wrote.\n\n${note}`)),
      loaded(assistant(note)),
    ]);
  });

  test("survives a reopen of the ledger", () => {
    const { ledger, path } = ledgerWithSession();
    ledger.brainTranscripts.transcripts.commit("voice-1/1", user("kept"));
    ledger.close();
    const reopened = new Ledger(path);
    expect(reopened.brainTranscripts.transcripts.load("voice-1/1")).toEqual([loaded(user("kept"))]);
    reopened.close();
  });

  test("consumers see only captured turns, after their commit, and can read what they missed", () => {
    const { ledger } = ledgerWithSession();
    const store = ledger.brainTranscripts;
    const seen: Array<BrainTurn & { durable: number }> = [];
    const stop = store.onCommitted((turn) =>
      seen.push({
        ...turn,
        durable: store.readPage({ voiceSessionId: "voice-1", threadGeneration: 1 }, 0, 10).length,
      }),
    );
    store.transcripts.commit("voice-1/1", record("admission"));
    store.transcripts.commit("voice-1/1", user("hello"));
    store.transcripts.commit("voice-1/1", record("event"));
    store.transcripts.commit("voice-1/1", assistant("hi"));
    stop();
    store.transcripts.commit("voice-1/2", user("missed"));
    expect(seen).toEqual([
      {
        voiceSessionId: "voice-1",
        threadGeneration: 1,
        sequence: 2,
        role: "user",
        text: "hello",
        durable: 2,
      },
      {
        voiceSessionId: "voice-1",
        threadGeneration: 1,
        sequence: 4,
        role: "assistant",
        text: "hi",
        durable: 4,
      },
    ]);
    // Pages are bounded, stay within one generation, and carry null for rows memory skips.
    const first = { voiceSessionId: "voice-1", threadGeneration: 1 };
    expect(store.readPage(first, 1, 2)).toEqual([
      { sequence: 2, capture: { role: "user", text: "hello", sources: [] } },
      { sequence: 3, capture: null },
    ]);
    expect(store.readPage(first, 3, 10)).toEqual([
      { sequence: 4, capture: { role: "assistant", text: "hi", sources: [] } },
    ]);
    expect(store.readPage({ voiceSessionId: "voice-1", threadGeneration: 2 }, 0, 10)).toEqual([
      { sequence: 1, capture: { role: "user", text: "missed", sources: [] } },
    ]);
    expect(() => store.readPage(first, 0, 0)).toThrow("Invalid page limit");
  });

  test("a failing consumer does not fail the commit", () => {
    const { ledger } = ledgerWithSession();
    ledger.brainTranscripts.onCommitted(() => {
      throw new Error("consumer down");
    });
    expect(() => ledger.brainTranscripts.transcripts.commit("voice-1/1", user("ok"))).not.toThrow();
    expect(ledger.brainTranscripts.transcripts.load("voice-1/1")).toHaveLength(1);
  });

  test("a deleted session takes its transcript with it and accepts no more turns", () => {
    const { ledger } = ledgerWithSession();
    ledger.brainTranscripts.transcripts.commit("voice-1/1", user("private"));
    ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run("voice-1");
    expect(ledger.brainTranscripts.transcripts.load("voice-1/1")).toEqual([]);
    expect(() => ledger.brainTranscripts.transcripts.commit("voice-1/1", user("late"))).toThrow();
    expect(
      ledger.brainTranscripts.readPage({ voiceSessionId: "voice-1", threadGeneration: 1 }, 0, 10),
    ).toEqual([]);
  });

  test("rejects thread ids that are not brain threads", () => {
    const { ledger } = ledgerWithSession();
    for (const threadId of ["voice-1", "voice-1/0", "/1", "voice-1/x"]) {
      expect(() => ledger.brainTranscripts.transcripts.load(threadId)).toThrow(
        "Invalid brain thread",
      );
    }
  });
});

const tables = (ledger: Ledger) =>
  ledger.database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
// Some tables are WITHOUT ROWID; rows are compared in their first column's order.
const rows = (ledger: Ledger, table: string) =>
  ledger.database.query(`SELECT * FROM ${table} ORDER BY 1`).all();

describe("schema 39", () => {
  test("a populated schema 38 ledger upgrades its T3 generations, bound or not, to T3", () => {
    const { ledger, path } = ledgerWithSession();
    ledger.operatorDriver = "t3";
    // voice-1 has an unbound generation; voice-2 a bound one that was Reset to an unbound one.
    startBoundSession(ledger, "voice-2", "openai", "desktop", {
      voiceSessionId: "voice-2",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "t3-thread",
      directory: "t3-project",
      agent: "overseer",
      providerId: "codex",
      modelId: "gpt-5.6-terra",
      variant: "[]",
    });
    ledger.database.exec(`
      UPDATE operator_thread_bindings SET status = 'superseded' WHERE voice_session_id = 'voice-2';
      INSERT INTO operator_thread_bindings (
        voice_session_id, thread_generation, context_epoch, status, context_start_sequence,
        created_at, updated_at
      ) VALUES ('voice-2', 2, 2, 'active', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    `);
    // Back to schema 38 as it shipped: no driver column, no transcript table and no positions.
    ledger.database.exec(`
      DROP TABLE brain_transcript_entries;
      DROP TABLE hindsight_speech_positions;
      DROP TABLE hindsight_call_limits;
      ALTER TABLE operator_thread_bindings DROP COLUMN driver;
      PRAGMA user_version = 38;
    `);
    const before = new Map(tables(ledger).map((table) => [table, rows(ledger, table)]));
    ledger.close();

    const upgraded = new Ledger(path);
    expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(tables(upgraded)).toEqual(
      [
        ...before.keys(),
        "brain_transcript_entries",
        "hindsight_call_limits",
        "hindsight_speech_positions",
      ].toSorted(),
    );
    for (const [table, contents] of before) {
      if (table === "operator_thread_bindings")
        expect(rows(upgraded, table)).toEqual(
          contents.map((row) => Object.assign({}, row, { driver: "t3" })),
        );
      else expect(rows(upgraded, table)).toEqual(contents);
    }
    expect(upgraded.operatorGeneration("voice-1")?.driver).toBe("t3");
    expect(upgraded.operatorGenerationDriver("voice-2", 1)).toBe("t3");
    expect(upgraded.operatorGeneration("voice-2")).toMatchObject({
      threadGeneration: 2,
      driver: "t3",
    });
    // New generations on the upgraded ledger default to brain while existing T3 generations stay pinned.
    upgraded.startSessionConnection("voice-new", "openai", "desktop");
    expect(upgraded.operatorGeneration("voice-new")?.driver).toBe("brain");
    expect(upgraded.operatorGeneration("voice-1")?.driver).toBe("t3");
    expect(upgraded.database.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
    upgraded.close();
  });

  test("the driver column admits only t3 and brain, and bindings must match the generation's driver", () => {
    const { ledger } = ledgerWithSession();
    expect(() => ledger.database.exec("UPDATE operator_thread_bindings SET driver = 'pi'")).toThrow(
      "CHECK constraint failed",
    );
    // voice-1 defaults to brain, so a T3 thread cannot bind to it.
    expect(ledger.operatorGeneration("voice-1")?.driver).toBe("brain");
    expect(
      ledger.bindOperatorThread({
        voiceSessionId: "voice-1",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "t3-thread",
        directory: "t3-project",
        agent: "t3",
        providerId: "codex",
        modelId: "gpt-6.1-terra",
        variant: "[]",
      }),
    ).toBe(false);
    // voice-t3's generation is T3's, so a brain thread cannot bind to it.
    ledger.operatorDriver = "t3";
    ledger.startSessionConnection("voice-t3", "openai", "desktop");
    expect(
      ledger.bindOperatorThread({
        voiceSessionId: "voice-t3",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "voice-t3/1",
        directory: "overseer:brain",
        agent: "brain",
        providerId: "openai-codex",
        modelId: "gpt-6.1-terra",
        variant: "[]",
      }),
    ).toBe(false);
    ledger.close();
  });
});
