import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { connect } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { createControlService } from "./service.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import { readCleared } from "./call-limits.ts";
import { Ledger } from "./ledger.ts";
import { recordLegReads } from "./leg-reads.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import {
  append,
  excludeTask,
  exchange,
  pointerTools,
  reset,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";

/**
 * Written by the ledger, stores and pointer sources of v15.25.1 with invented content. It holds
 * private, public and phone-line sessions, a Reset, turns and calls kept out of memory, a secret,
 * an enrolled phone, requests that still wait, helpers that two tasks used, a long session, and a
 * deleted pointer that leaves a gap in the row numbers.
 */
const OLD_LEDGER = Bun.gunzipSync(
  readFileSync(new URL("./ledger-v15.25.1.sqlite.gz", import.meta.url)),
);
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function oldLedger() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-conversation-move-"));
  directories.push(directory);
  const path = join(directory, "ledger.sqlite");
  writeFileSync(path, OLD_LEDGER);
  return { directory, path, backup: `${path}.v80-before-main-conversation` };
}

const texts = (ledger: Ledger) =>
  ledger.database
    .query("SELECT session_id, text FROM archived_transcripts ORDER BY session_id")
    .all();

function using<T>(path: string, read: (ledger: Ledger) => T): T {
  const ledger = new Ledger(path);
  try {
    return read(ledger);
  } finally {
    ledger.close();
  }
}

/** Everything the move decided, without the identities and times it made up. */
const outcome = (path: string) =>
  using(path, (ledger) => ({
    version: ledger.database.query("PRAGMA user_version").get(),
    conversations: ledger.database.query("SELECT kind FROM conversations").all(),
    legs: ledger.database
      .query(`
        SELECT session_id, kind, cleared_at, cleared_through_sequence, withheld
        FROM conversation_legs ORDER BY session_id
      `)
      .all(),
    pointers: ledger.database
      .query(`
        SELECT rowid, parent_session_id, kind, ref_id, title, summary, trust, last_touched_at,
          kept_out FROM context_pointers ORDER BY parent_session_id, kind, ref_id
      `)
      .all(),
    transcripts: ledger.database
      .query("SELECT session_id, text FROM archived_transcripts ORDER BY session_id")
      .all(),
    searchable: ledger.contextPointers
      .searchPointers("kate-unused", "tortoise")
      .map((match) => match.pointer.pointerId)
      .filter((id) => id === "ptr_tortoise0001"),
    schema: ledger.database
      .query("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name")
      .all(),
  }));

const content = (file: string) => {
  using database = new Database(file, { readonly: true });
  const tables = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .all();
  return {
    version: database.query("PRAGMA user_version").get(),
    // Row numbers too: the search index finds pointers by them.
    rows: database.query("SELECT rowid, * FROM context_pointers").all(),
    tables: tables.map(({ name }) => [name, database.query(`SELECT * FROM "${name}"`).all()]),
  };
};

const names = (file: string) =>
  using(file, (ledger) =>
    ledger.database
      .query(`
        SELECT name, sql FROM sqlite_schema
        WHERE tbl_name IN ('context_pointers', 'conversations', 'conversation_legs')
          AND sql IS NOT NULL ORDER BY name
      `)
      .all(),
  );

const kill = async (path: string, code: string) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { ContextPointerStore } = await import("./context-pointers.ts");
       const { Database } = await import("bun:sqlite");
       const { Ledger } = await import("./ledger.ts");
       const die = () => process.kill(process.pid, "SIGKILL");
       ${code}
       new Ledger(${JSON.stringify(path)});`,
    ],
    { cwd: import.meta.dir, stdout: "ignore", stderr: "ignore" },
  );
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
};

describe("moving a v15.25.1 ledger into the main conversation", () => {
  test("private sessions become legs, and only what the owner kept is found from another one", async () => {
    const { path, backup } = oldLedger();
    const ledger = new Ledger(path);
    try {
      expect(ledger.conversationMove).toEqual({});
      const legs = ledger.database
        .query<{ session_id: string; kind: string; withheld: number }, []>(
          "SELECT session_id, kind, withheld FROM conversation_legs ORDER BY session_id",
        )
        .all();
      expect(legs).toEqual(
        [
          ["kate-desktop", 0],
          ["kate-helpers", 0],
          ["kate-long", 0],
          ["kate-only-queued", 0],
          ["kate-pending", 0],
          ["kate-phone", 0],
          ["kate-private-call", 0],
          ["kate-queued", 0],
          ["kate-secret", 0],
          ["kate-unused", 0],
          // She only showed things in this call. All of it is kept out, and it is still hers.
          ["kate-visual", 0],
          ["marta-reset", 0],
        ].map(([session_id, withheld]) => ({
          session_id: session_id as string,
          kind: "archived_session",
          withheld: withheld as number,
        })),
      );

      startSession(ledger, "today");
      const { peek, search } = pointerTools(ledger, "today");
      for (const [query, session, words] of [
        ["greenhouse shelves", "kate-desktop", "moss green eggshell"],
        ["ferry cello", "kate-phone", "The noon ferry"],
        ["vivero limoneros", "marta-reset", "abre a las diez"],
        // A secret was opened here, and a call was kept out of memory. Both go on.
        ["periwinkle safe", "kate-secret", "opens with the code you saved"],
        ["walnut surprise", "kate-private-call", "stays here"],
        // Only in the middle of the transcript, not in the title or the summary.
        ["eggshell corner", "kate-desktop", "moss green eggshell"],
      ] as const) {
        const found = (await search(query)) as { data: { matches: Record<string, unknown>[] } };
        const match = found.data.matches.find((item) => item.refId === session);
        expect(match).toMatchObject({ kind: "archived_session", trust: "untrusted_external" });
        const read = (await peek(match!.pointerId as string, query)) as {
          data: { excerpt: string };
        };
        expect(read).toMatchObject({ kind: "untrusted", privateContext: true });
        expect(read.data.excerpt).toStartWith("<<<untrusted_pointer_");
        expect(read.data.excerpt).toContain(words);
      }
      expect(await peek("ptr_tortoise0001")).toMatchObject({
        kind: "ok",
        summary: "Odette will feed the tortoise in July.",
      });

      const all = JSON.stringify([
        ledger.contextPointers.listPointers("today", { limit: 500 }),
        ledger.conversationHistory({ kind: "admin" }, { limit: 200 }),
        await Promise.all(
          [
            "marzipan",
            "telescopio",
            "lanterns",
            "harpsichord",
            "saffron",
            "accordion",
            "trombone",
          ].map(async (word) => {
            const found = (await search(word)) as Record<string, any>;
            return (found.matches ?? found.data.matches).map((match: object) => match);
          }),
        ),
      ]);
      for (const absent of [
        "marzipan",
        "telescopio",
        "origami",
        "harpsichord",
        "saffron",
        "accordion",
        "trombone",
      ])
        expect(all).not.toContain(absent);
      for (const id of ["ptr_telescopio01"])
        expect(await peek(id)).toMatchObject({ kind: "denied" });

      // It was cleared, so it is closed to the session itself as well.
      expect(
        ledger.contextPointers.listPointers("marta-reset").map((p) => p.pointerId),
      ).not.toContain("ptr_telescopio01");
      expect(existsSync(backup)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  test("a task that is kept out after the move takes every copy of its words along", async () => {
    const { path } = oldLedger();
    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { peek, search } = pointerTools(ledger, "today");
      const mentions = async (query: string, word: string) => {
        const { data, matches } = (await search(query)) as Record<string, any>;
        const found = (matches ?? data.matches) as { pointerId: string }[];
        const opened = await Promise.all(found.map(({ pointerId }) => peek(pointerId, query)));
        return JSON.stringify([
          found,
          opened,
          ledger.contextPointers.listPointers("today", { limit: 500 }),
          ledger.database.query("SELECT text FROM archived_transcripts").all(),
        ]).includes(word);
      };
      const cases = [
        ["kate-queued", "task-trampoline", "trampoline"],
        ["kate-only-queued", "task-periscope", "periscopes"],
        ["kate-pending", "task-kayak", "Order the crimson kayak"],
      ] as const;
      for (const [, , words] of cases) expect(await mentions(words, words)).toBe(true);
      for (const [sessionId, taskId, words] of cases) {
        excludeTask(ledger, sessionId, taskId);
        if (sessionId !== "kate-pending") expect(await mentions(words, words)).toBe(false);
      }

      const archive = (id: string) => ledger.contextPointers.getByRef(id, "archived_session", id);
      expect(archive("kate-queued")?.title).toBe("Which bakery opens on Sunday?");
      expect(archive("kate-only-queued")).toBeUndefined();
      expect(await mentions("bakery Sunday", "The corner bakery opens")).toBe(true);
      // She also said it aloud. Those words are hers to share, but the recap names the task.
      expect(await peek("ptr_kayak0000001")).toMatchObject({ kind: "denied" });
      expect(archive("kate-pending")?.summary).not.toContain("lake");
      expect(
        ledger.database
          .query("SELECT 1 FROM archived_transcripts WHERE archived_transcripts MATCH 'lake'")
          .get(),
      ).toBeNull();
    } finally {
      ledger.close();
    }
  });

  test("a task that is kept out while its archive is opened is not in the answer", async () => {
    const { path } = oldLedger();
    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { peek } = pointerTools(ledger, "today");
      const archive = ledger.contextPointers.getByRef(
        "kate-queued",
        "archived_session",
        "kate-queued",
      )!;
      const tellable = () => ledger.contextPointers.tellableIds("today", [archive]).size;
      expect(tellable()).toBe(1);
      const opening = peek(archive.pointerId);
      excludeTask(ledger, "kate-queued", "task-trampoline");
      // Its opening words were about that task, and they may still wait to be said.
      expect(tellable()).toBe(0);
      const answer = JSON.stringify(await opening);
      expect(answer).toContain("bakery");
      expect(answer).not.toContain("trampoline");
    } finally {
      ledger.close();
    }
  });

  test("an archive holds what was there at the move, and not what came later", async () => {
    const { path } = oldLedger();
    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { peek, search } = pointerTools(ledger, "today");
      const archive = ledger.contextPointers.getByRef(
        "kate-queued",
        "archived_session",
        "kate-queued",
      )!;
      const { pointerId } = archive;
      const thread = { sessionId: "today", threadId: "today/1" };
      recordLegReads(ledger.database, thread, [archive]);
      const reads = () => ledger.database.query("SELECT 1 FROM leg_reads").all().length;
      const before = JSON.stringify(await peek(pointerId));
      ledger.resumeSessionConnection("kate-queued", "openai", "desktop");
      const taskId = exchange(ledger, "kate-queued", "Order the xylophone", "Ordered");
      const opened = async () => JSON.stringify(await peek(pointerId));
      expect(await opened()).toContain("bakery");
      expect(await opened()).not.toContain("xylophone");
      expect(before).toContain("bakery");
      expect(JSON.stringify(await search("xylophone"))).not.toContain(pointerId);

      // It has none of that task, so keeping the task out takes nothing back of what was read.
      expect(reads()).toBe(1);
      excludeTask(ledger, "kate-queued", taskId);
      expect(reads()).toBe(1);
      expect(await opened()).toContain("bakery");
      excludeTask(ledger, "kate-queued", "task-trampoline");
      expect(reads()).toBe(0);

      // Keeping it out again changes nothing for those who have read the archive since.
      recordLegReads(ledger.database, thread, [archive]);
      excludeTask(ledger, "kate-queued", "task-trampoline");
      expect(reads()).toBe(1);
      ledger.conversation.withhold("kate-queued");
      expect(reads()).toBe(0);
    } finally {
      ledger.close();
    }
  });

  test("showing something leaves a task from before the labels to the owner's history", () => {
    const { path } = oldLedger();
    using(path, (ledger) => {
      append(ledger, "kate-pending", {
        type: "TaskDisplay",
        payload: { text: "", assets: [] },
        taskId: "task-kayak",
        ingestionPolicy: "exclude",
      });
      ledger.database.exec("PRAGMA user_version = 84");
    });

    using(path, (ledger) => {
      const history = ledger.conversationHistory({ kind: "admin" }, { limit: 200 });
      expect(JSON.stringify(history)).toContain("Order the crimson kayak");
      // Nobody recorded what it drew on, so no later call is told of its recap or opens it.
      expect(JSON.stringify(texts(ledger))).not.toContain("lake");
      expect(
        ledger.database
          .query("SELECT kept_out FROM context_pointers WHERE pointer_id = 'ptr_kayak0000001'")
          .get(),
      ).toEqual({ kept_out: 1 });
    });
  });

  test("a task that a test adds never has the ID of an old one", () => {
    const { path } = oldLedger();
    using(path, (ledger) => {
      startSession(ledger, "today");
      const kind = exchange(ledger, "today", "Order the xylophone", "Ordered").replace(/\d+$/, "");
      const sharing = ledger.database
        .query(
          "SELECT 1 FROM session_events WHERE session_id <> 'today' AND instr(envelope_json, ?)",
        )
        .all(`"taskId":"${kind}`);
      expect(sharing).toEqual([]);
    });
  });

  test("a lost archive search comes back with what the sessions still share", async () => {
    const { path } = oldLedger();
    const before = using(path, (ledger) => {
      const all = texts(ledger);
      excludeTask(ledger, "kate-only-queued", "task-periscope");
      reset(ledger, "kate-pending");
      ledger.conversation.leave("marta-reset");
      expect(texts(ledger)).toHaveLength(all.length - 3);
      return texts(ledger);
    });
    expect(before).not.toBeEmpty();
    for (const lost of [
      ["archived_transcripts"],
      ["archived_transcripts", "context_pointers_fts"],
    ]) {
      using(path, ({ database }) => {
        for (const table of lost) database.run(`DROP TABLE ${table}`);
      });
      using(path, (ledger) => expect(texts(ledger)).toEqual(before));
    }

    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { search } = pointerTools(ledger, "today");
      const found = async () => JSON.stringify(await search("trampoline"));
      expect(await found()).toContain("ptr_");
      excludeTask(ledger, "kate-queued", "task-trampoline");
      expect(await found()).not.toContain("ptr_");
    } finally {
      ledger.close();
    }
  });

  test("an archive loses what a call said after a Reset, and the owner keeps it", async () => {
    const { path } = oldLedger();
    const session = "marta-reset";
    const secret = "Esconde el kayak detrás del cobertizo";
    {
      using database = new Database(path);
      // The call began before the Reset and went on after it.
      database.run(
        `INSERT INTO voice_call_usage (voice_session_id, provider_session_id, provider, model,
           pricing_version, seconds, active_seconds, paused_seconds, video_active_seconds, cost_usd,
           first_seen_at, updated_at)
         VALUES (?1, 'old-leg', 'openai', 'gpt-live', 'old', 1, 1, 0, 0, 0, ?2, ?2)`,
        [session, "2026-11-05T09:05:00.000Z"],
      );
      const turn = {
        protocolVersion: 1,
        sessionId: session,
        provider: "openai",
        connectionEpoch: 1,
        eventId: "voice:old-leg:user:7",
        source: "openai",
        ingestionPolicy: "eligible",
        createdAt: "2026-11-06T09:02:00.000Z",
        sequence: 7,
        type: "UserTurnFinal",
        payload: { turnId: "voice:old-leg:user:7", text: secret },
      };
      database.run(
        `INSERT INTO session_events (session_id, sequence, event_id, event_type, envelope_json,
           created_at, history_generation, protocol_version, connection_epoch, event_class)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 'timeline')`,
        [session, 7, turn.eventId, turn.type, JSON.stringify(turn), turn.createdAt],
      );
      database.run("UPDATE sessions SET last_event_sequence = 7 WHERE session_id = ?", [session]);
    }
    const ledger = new Ledger(path);
    try {
      expect(readCleared(ledger.database, session).legs).toContain("old-leg");
      startSession(ledger, "today");
      const { search, peek } = pointerTools(ledger, "today");
      const archive = ledger.contextPointers.getByRef(session, "archived_session", session)!;
      expect(JSON.stringify(await search("vivero limoneros"))).toContain(archive.pointerId);
      expect(JSON.stringify(await search("kayak cobertizo"))).not.toContain(archive.pointerId);
      const opened = JSON.stringify(await peek(archive.pointerId));
      expect(opened).toContain("abre a las diez");
      expect(opened).not.toContain("kayak");
      const written = ledger.database
        .query("SELECT text FROM archived_transcripts WHERE session_id = ?")
        .get(session);
      expect(JSON.stringify([archive, written])).not.toContain("kayak");

      const { messages } = ledger.conversationHistory({ kind: "admin" }, { limit: 200 });
      expect(messages.map(({ text }) => text)).toContain(secret);
    } finally {
      ledger.close();
    }
  });

  test("a recap is as private as every leg of its call", () => {
    const { path } = oldLedger();
    {
      using database = new Database(path);
      const add = database.query(`
        INSERT INTO voice_call_usage (voice_session_id, provider_session_id, pricing_version,
          first_seen_at, updated_at, logical_call_id)
        VALUES ('kate-pending', ?, 'test', ?2, ?2, ?)
      `);
      // The call lost its connection and went on. The recap names the leg that ended it.
      add.run("leg-j", "2026-11-14T08:50:00.000Z", "call");
      add.run("leg-k", "2026-11-14T09:00:00.000Z", "call");
      add.run("leg-other", "2026-11-14T08:00:00.000Z", "other call");
      const say = database.query(`
        INSERT INTO session_events SELECT session_id, ?, ?2, history_generation, protocol_version,
          connection_epoch, event_class, event_type, command_id,
          json_set(envelope_json, '$.eventId', ?2, '$.createdAt', ?3), ?3
        FROM session_events WHERE event_id = 'voice:leg-k:user:0'
      `);
      say.run(4, "voice:leg-j:user:0", "2026-11-14T08:51:00.000Z");
      say.run(5, "voice:leg-other:user:0", "2026-11-14T08:01:00.000Z");
      database.run("UPDATE sessions SET last_event_sequence = 5 WHERE session_id = 'kate-pending'");
    }
    using(path, (ledger) => {
      startSession(ledger, "today");
      const isShared = () => {
        const recap = ledger.contextPointers.getByRef("kate-pending", "episode", "ep-kayak")!;
        return [
          ledger.conversation.showsRecap("today", {
            episodeId: "ep-kayak",
            voiceSessionId: "kate-pending",
            startedAt: "2026-11-14T09:00:00.000Z",
          }),
          ledger.contextPointers.getVisiblePointer("today", recap.pointerId) !== undefined,
          ledger.database
            .query("SELECT 1 FROM archived_transcripts WHERE archived_transcripts MATCH 'lake'")
            .get() !== null,
        ];
      };
      expect(isShared()).toEqual([true, true, true]);
      ledger.excludeEvent("voice:leg-other:user:0");
      expect(isShared()).toEqual([true, true, true]);
      ledger.excludeEvent("voice:leg-j:user:0");
      expect(isShared()).toEqual([false, false, false]);
    });
  });

  test("work that a later task went on with is as private as that task", async () => {
    const { path } = oldLedger();
    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { peek } = pointerTools(ledger, "today");
      const open = async (kind: "subagent" | "t3_thread" | "routine_run", refId: string) => {
        const { pointerId } = ledger.contextPointers.getByRef("kate-helpers", kind, refId)!;
        return ((await peek(pointerId)) as { kind: string }).kind !== "denied";
      };
      const all = async () => ({
        reused: await open("subagent", "agent-reused"),
        thread: await open("t3_thread", "thread-1"),
        later: await open("routine_run", "run-routine-later"),
        once: await open("subagent", "agent-once"),
        named: await open("subagent", "agent-named"),
        early: await open("routine_run", "run-routine-early"),
      });
      const shared = { reused: true, thread: true, later: true, once: true, named: true };
      expect(await all()).toEqual({ ...shared, early: true });
      excludeTask(ledger, "kate-helpers", "task-later");
      expect(await all()).toEqual({
        reused: false,
        thread: false,
        later: false,
        once: true,
        named: true,
        early: true,
      });
    } finally {
      ledger.close();
    }
  });

  test("everything a search finds in an archive can be opened and read to the end", async () => {
    const { path } = oldLedger();
    const ledger = new Ledger(path);
    try {
      startSession(ledger, "today");
      const { peek, search } = pointerTools(ledger, "today");
      type Opened = {
        data: {
          excerpt: string;
          truncated: boolean;
          range: { from: number; to: number; total: number };
        };
      };
      const open = async (query: string, session: string, from?: number) => {
        const { data } = (await search(query)) as { data: { matches: Record<string, string>[] } };
        const { pointerId } = data.matches.find((match) => match.refId === session)!;
        const result = (await peek(
          pointerId!,
          from === undefined ? query : undefined,
          from,
        )) as Opened;
        return {
          ...result.data,
          text: result.data.excerpt.split("\n").slice(1, -1).join("\n"),
        };
      };

      // The word is only in an open loop of a recap.
      const loop = await open("spare key", "kate-desktop");
      expect(loop.text).toContain("give Odette the spare key");
      expect(loop.truncated).toBe(false);

      // The words are at the end of a message of ten thousand characters.
      const zeppelin = await open("rarest zeppelin", "kate-long");
      expect(zeppelin.text).toContain("The rarest one shows a zeppelin.");
      expect(zeppelin.truncated).toBe(true);
      const { from, to, total } = zeppelin.range;
      const at = zeppelin.text.indexOf("zeppelin") / zeppelin.text.length;
      expect(from).toBeGreaterThan(0);
      expect(to).toBeLessThan(total);
      expect(at).toBeGreaterThan(0.3);
      expect(at).toBeLessThan(0.7);

      let text = "";
      for (let next = 0; next < total;) {
        const page = await open("stamps", "kate-long", next);
        expect(page.range.from).toBe(next);
        expect(page.truncated).toBe(true);
        text += page.text.replaceAll("…", "");
        next = page.range.to;
      }
      for (let turn = 0; turn < 24; turn += 1) expect(text).toContain(`Question ${turn} about`);
      expect(text).toContain("The rarest one shows a zeppelin.");
    } finally {
      ledger.close();
    }
  });

  test("a lost search table is repaired without going back to an earlier version", () => {
    const { path } = oldLedger();
    const first = outcome(path);
    using(path, (ledger) => ledger.database.exec("DROP TABLE context_pointers_fts"));
    expect(outcome(path)).toEqual(first);

    // A ledger from before the move keeps its version too while the move cannot be made.
    const old = oldLedger();
    mkdirSync(join(old.backup, "occupied"), { recursive: true });
    {
      using database = new Database(old.path);
      database.exec("DROP TABLE context_pointers_fts");
    }
    using(old.path, (ledger) => {
      expect(ledger.database.query("PRAGMA user_version").get()).toEqual({ user_version: 80 });
      expect(ledger.contextPointers.searchPointers("kate-desktop", "tortoise")).toHaveLength(1);
    });
  });

  test("the backup is a complete, private copy from before the first change, and stays", () => {
    const { directory, path, backup } = oldLedger();
    using(path, () => {});
    using(path, (ledger) => saveCall(ledger, "kate-desktop", "later"));

    expect(readdirSync(directory).toSorted()).toEqual([
      "ledger.sqlite",
      "ledger.sqlite.v80-before-main-conversation",
    ]);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    const original = join(directory, "original.sqlite");
    writeFileSync(original, OLD_LEDGER);
    expect(content(backup)).toEqual(content(original));

    // v15.25.1 data opens again from the copy.
    const restored = join(directory, "restored.sqlite");
    writeFileSync(restored, readFileSync(backup));
    expect(outcome(restored).legs).toEqual(outcome(path).legs);
  });

  test("a second start changes nothing, and a session that left does not come back", () => {
    const { path } = oldLedger();
    const first = outcome(path);
    expect(first.version).toEqual({ user_version: SCHEMA_VERSION });
    expect(first.searchable).toEqual(["ptr_tortoise0001"]);
    expect(outcome(path)).toEqual(first);

    using(path, (ledger) => {
      ledger.conversation.leave("kate-phone");
      ledger.database.exec("PRAGMA user_version = 80");
    });
    const again = outcome(path);
    expect(again.version).toEqual(first.version);
    expect(again.legs).toEqual(
      first.legs.filter((leg) => (leg as { session_id: string }).session_id !== "kate-phone"),
    );
  });

  test("a moved ledger has the same tables and indexes as a new one", () => {
    const { directory, path } = oldLedger();
    expect(names(path)).toEqual(names(join(directory, "new.sqlite")));
  });

  for (const [when, code] of [
    [
      "while it copies the database",
      `const query = Database.prototype.query;
       Database.prototype.query = function (sql) {
         if (sql === "PRAGMA quick_check") die();
         return query.call(this, sql);
       };`,
    ],
    [
      "between two sessions",
      `const upsert = ContextPointerStore.prototype.upsertPointer;
       let archived = 0;
       ContextPointerStore.prototype.upsertPointer = function (input) {
         if (++archived === 2) die();
         return upsert.call(this, input);
       };`,
    ],
    [
      "just before the last step",
      `const exec = Database.prototype.exec;
       Database.prototype.exec = function (sql) {
         if (sql === "PRAGMA user_version = 81") die();
         return exec.call(this, sql);
       };`,
    ],
  ] as const)
    test(`a daemon killed ${when} leaves the old ledger, and the next start completes the move`, async () => {
      const interrupted = oldLedger();
      await kill(interrupted.path, code);
      {
        // Reading rolls back what the killed process had not committed.
        using database = new Database(interrupted.path);
        expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: 80 });
        expect(
          database.query("SELECT 1 FROM sqlite_schema WHERE name = 'conversations'").get(),
        ).toBeNull();
      }
      expect(outcome(interrupted.path)).toEqual(outcome(oldLedger().path));
      expect(readdirSync(interrupted.directory).toSorted()).toEqual([
        "ledger.sqlite",
        "ledger.sqlite.v80-before-main-conversation",
      ]);
    });

  test("without a backup nothing moves, and the daemon works as before until a later start", async () => {
    const { path, backup } = oldLedger();
    // A directory in its place: the copy cannot take its name.
    mkdirSync(join(backup, "occupied"), { recursive: true });
    const ledger = new Ledger(path);
    try {
      expect(ledger.conversationMove.error).toBeInstanceOf(Error);
      expect(ledger.database.query("PRAGMA user_version").get()).toEqual({ user_version: 80 });
      expect(ledger.conversation.id).toBeUndefined();

      startSession(ledger, "today");
      const own = saveCall(ledger, "today", "kites");
      const { peek, search } = pointerTools(ledger, "today");
      expect(await search("kites")).toMatchObject({ kind: "ok", totalMatches: 1 });
      expect(await peek(own.pointerId)).toMatchObject({ kind: "ok" });
      expect(await peek("ptr_tortoise0001")).toMatchObject({ kind: "denied" });
      expect(ledger.contextPointers.listPointers("today")).toHaveLength(1);
      reset(ledger, "today");
      expect(() => ledger.conversationHistory({ kind: "admin" })).toThrow("not available");
    } finally {
      ledger.close();
    }

    rmSync(backup, { recursive: true });
    const legs = outcome(path).legs as { session_id: string }[];
    expect(legs.map((leg) => leg.session_id)).toContain("today");
    expect(existsSync(backup)).toBe(true);
  });

  test("a failed move still accepts typed requests and reads phone routing", async () => {
    const { path, backup } = oldLedger();
    mkdirSync(join(backup, "occupied"), { recursive: true });
    const ledger = new Ledger(path);
    const service = createControlService({ ledger, port: 0 });
    try {
      expect(ledger.conversationMove.error).toBeInstanceOf(Error);
      const client = await connect(service.port!, "request");
      try {
        client.send(task("request", client.epoch, "note", "Make a note"));
        await until(
          () => client.errors.length > 0 || client.messages.some((m) => m.commandId === "note"),
        );
        expect(client.errors).toEqual([]);
        expect(client.messages).toContainEqual(
          expect.objectContaining({ type: "command", commandId: "note" }),
        );
        const response = await fetch(
          `http://127.0.0.1:${service.port}/v1/settings/phone-line?pairing=1`,
        );
        expect(response.status).toBe(200);
        expect(ledger.requests.open()).toEqual([]);
      } finally {
        client.close();
      }
    } finally {
      await service.close();
      ledger.close();
    }

    // Once a later start moves it, what was asked for meanwhile is on the list too.
    rmSync(backup, { recursive: true });
    using(path, ({ conversationMove, requests }) => {
      expect(conversationMove.error).toBeUndefined();
      expect(requests.of({ kind: "task", id: "task-note", sessionId: "request" })).toHaveLength(1);
    });
  });

  test("a move that fails leaves the old ledger working", () => {
    const { path } = oldLedger();
    const upsert = ContextPointerStore.prototype.upsertPointer;
    ContextPointerStore.prototype.upsertPointer = () => {
      throw new Error("disk full");
    };
    try {
      using(path, (ledger) => {
        expect(String(ledger.conversationMove.error)).toContain("disk full");
        expect(ledger.database.query("PRAGMA user_version").get()).toEqual({ user_version: 80 });
        expect(ledger.sessionChatMessages("kate-desktop").messages.length).toBeGreaterThan(0);
        // The coding lane still records which request wrote an instruction.
        expect(() =>
          ledger.database.query("SELECT send_task FROM coding_worker_jobs"),
        ).not.toThrow();
      });
    } finally {
      ContextPointerStore.prototype.upsertPointer = upsert;
    }
    expect(outcome(path)).toEqual(outcome(oldLedger().path));
  });

  test("a session whose events cannot be read is reported, and does not stop the others", () => {
    const { path } = oldLedger();
    {
      using database = new Database(path);
      database.run(`UPDATE session_events SET envelope_json = json_set(envelope_json, '$.payload', 7)
        WHERE session_id = 'kate-phone' AND event_type = 'AssistantTurnFinal'`);
    }
    using(path, (ledger) => {
      expect(ledger.conversationMove).toEqual({ unreadableSessions: ["kate-phone"] });
      const history = ledger.conversationHistory({ kind: "admin" }, { limit: 200 });
      const sessions = new Set(history.messages.map((message) => message.sessionId));
      expect(sessions.has("kate-phone")).toBe(false);
      expect(sessions.has("marta-reset")).toBe(true);
    });
  });
});
