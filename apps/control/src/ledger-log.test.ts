import { Database } from "bun:sqlite";
import { afterEach, expect, jest, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useLog, wordsDeleted } from "./ledger-log.ts";
import { Ledger } from "./ledger.ts";
import {
  beginDeletion,
  enrollPhone,
  exchange,
  reset,
  startSession,
} from "./main-conversation-fixture.ts";
import { PhoneTexts } from "./phone-texts.ts";

const WORD = "tortoise";
const FILES = ["", "-wal", "-shm"] as const;

const folders: string[] = [];
const ledgers: { close(): void }[] = [];
afterEach(() => {
  jest.useRealTimers();
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function place() {
  const folder = mkdtempSync(join(tmpdir(), "overseer-log-"));
  folders.push(folder);
  return join(folder, "ledger.sqlite");
}

function open(path = place()) {
  const ledger = new Ledger(path);
  ledgers.push(ledger);
  return { path, ledger };
}

/** Which files hold the word. Another process looks: closing a file here would end SQLite's locks. */
const holding = (path: string, word = WORD) =>
  FILES.filter(
    (suffix) =>
      existsSync(path + suffix) &&
      Bun.spawnSync(["grep", "--quiet", "--text", "--fixed-strings", word, path + suffix])
        .exitCode === 0,
  );
const logSize = (path: string) => statSync(`${path}-wal`).size;
const modeOf = (database: Database) =>
  database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode;

test("a ledger keeps a log that is synced at each commit and that only its owner can read", () => {
  const { path, ledger } = open();
  startSession(ledger, "one");
  expect(modeOf(ledger.database)).toBe("wal");
  expect(ledger.database.query("PRAGMA synchronous").get()).toEqual({ synchronous: 3 });
  expect(ledger.database.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5_000 });
  for (const suffix of FILES) expect(statSync(path + suffix).mode & 0o777).toBe(0o600);

  // Whatever copies only the ledger after a clean end has everything.
  exchange(ledger, "one", `The ${WORD}.`, "Noted.");
  expect(holding(path)).toEqual(["-wal"]);
  ledger.close();
  expect(holding(path)).toEqual([""]);
  expect(existsSync(`${path}-wal`) ? logSize(path) : 0).toBe(0);
});

const rule = (ledger: Ledger) => ledger.standingInstructions.list()[0]!;
test.each<[string, (ledger: Ledger) => () => unknown]>([
  [
    "a conversation",
    (ledger) => {
      exchange(ledger, "one", `The ${WORD}.`, "Noted.");
      const finish = beginDeletion(ledger, "other", "one");
      return finish;
    },
  ],
  [
    "everything",
    (ledger) => {
      exchange(ledger, "one", `The ${WORD}.`, "Noted.");
      return beginDeletion(ledger, "other");
    },
  ],
  [
    "what a Reset takes",
    (ledger) => {
      ledger.database.run("INSERT INTO archived_transcripts (session_id, text) VALUES ('one', ?)", [
        `The ${WORD}.`,
      ]);
      return () => reset(ledger, "one");
    },
  ],
  [
    "a standing instruction",
    (ledger) => {
      const text = `Mention the ${WORD}.`;
      ledger.standingInstructions.change({ action: "add", text }, "owner");
      const { id, revision } = rule(ledger);
      return () => ledger.standingInstructions.change({ action: "delete", id, revision }, "owner");
    },
  ],
  [
    "the old text of a standing instruction",
    (ledger) => {
      const text = `Mention the ${WORD}.`;
      ledger.standingInstructions.change({ action: "add", text }, "owner");
      const { id, revision } = rule(ledger);
      const change = { action: "update", id, revision, text: "Mention the hare." } as const;
      return () => ledger.standingInstructions.change(change, "owner");
    },
  ],
  [
    "the texts of a phone that no longer shares them",
    (ledger) => {
      enrollPhone(ledger, "phone");
      const texts = new PhoneTexts(ledger.database);
      const at = "2026-12-01T10:00:00.000Z";
      const update = { revision: 1, state: "on", codesHeldBack: false, since: at } as const;
      const text = { id: 1, at, address: "+34600000101", text: `The ${WORD}.` };
      texts.accept("phone", { ...update, texts: [text] });
      return () => texts.accept("phone", { ...update, revision: 2, state: "off", texts: [] });
    },
  ],
  [
    "the texts of a phone that is no longer paired",
    (ledger) => {
      enrollPhone(ledger, "phone");
      ledger.database.run(
        "INSERT INTO phone_texts(device_id, at, id, address, text) VALUES ('phone', 1, '1', 'a', ?)",
        [`The ${WORD}.`],
      );
      return () => ledger.revokeAndroidDevice("phone");
    },
  ],
])("the words of %s are in no file once they are deleted", async (_, prepare) => {
  const { path, ledger } = open();
  for (const session of ["one", "other"]) startSession(ledger, session);
  const remove = prepare(ledger);
  // Half of them have reached the ledger itself, and the log has them as well.
  ledger.database.run("PRAGMA wal_checkpoint(PASSIVE)");
  expect(holding(path)).toEqual(["", "-wal"]);
  remove();
  await Promise.resolve();
  expect(holding(path)).toEqual([]);
  expect(logSize(path)).toBe(0);
});

test("a log that someone reads is emptied once they are done, and the daemon waits for nobody", async () => {
  const { path, ledger } = open();
  startSession(ledger, "one");
  startSession(ledger, "other");
  exchange(ledger, "one", `The ${WORD}.`, "Noted.");
  const finish = beginDeletion(ledger, "other", "one");
  using reader = new Database(path, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT count(*) FROM sessions").get();

  jest.useFakeTimers();
  finish();
  await Promise.resolve();
  expect(holding(path)).toContain("-wal");
  // The daemon goes on, and waits for a writer as before.
  exchange(ledger, "other", "Hello.", "Hi.");
  expect(ledger.database.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5_000 });
  jest.advanceTimersByTime(1_000);
  expect(holding(path)).toContain("-wal");

  reader.run("COMMIT");
  jest.advanceTimersByTime(1_000);
  expect(holding(path)).toEqual([]);
  expect(jest.getTimerCount()).toBe(0);
});

test("nothing is tried on a ledger that was closed right after a deletion", async () => {
  const { path, ledger } = open();
  startSession(ledger, "one");
  startSession(ledger, "other");
  exchange(ledger, "one", `The ${WORD}.`, "Noted.");
  beginDeletion(ledger, "other", "one")();
  ledger.close();
  await Promise.resolve();
  expect(holding(path)).toEqual([]);
});

/** Runs a daemon's part in a process that ends itself with SIGKILL. */
function kill(path: string, code: string) {
  const { signalCode, stderr } = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { Ledger } = await import("./ledger.ts");
       const { beginDeletion, exchange, startSession } = await import("./main-conversation-fixture.ts");
       const ledger = new Ledger(${JSON.stringify(path)});
       ${code}
       process.kill(process.pid, "SIGKILL");`,
    ],
    { cwd: import.meta.dir, stderr: "pipe" },
  );
  expect(signalCode, stderr.toString()).toBe("SIGKILL");
}

const said = (database: Database) =>
  database
    .query<{ text: string }, []>(`
      SELECT envelope_json ->> '$.payload.submission.text' AS text FROM session_events
      WHERE event_type = 'TaskAccepted'
    `)
    .all()
    .map(({ text }) => text);

test("a daemon killed in the middle leaves all that was committed, and nothing of the rest", () => {
  const path = place();
  kill(
    path,
    `startSession(ledger, "one");
     exchange(ledger, "one", "The ${WORD}.", "Noted.");
     ledger.database.run("PRAGMA cache_size = 1");
     ledger.database.run("BEGIN IMMEDIATE");
     for (let index = 0; index < 200; index++) exchange(ledger, "one", "The hare " + index, "Noted.");`,
  );
  // The ledger alone does not have it, and the log has some of what was never committed.
  expect(holding(path)).toEqual(["-wal"]);
  expect(holding(path, "The hare 1")).toEqual(["-wal"]);
  const older = `${path}.older`;
  for (const suffix of ["", "-wal"]) copyFileSync(path + suffix, older + suffix);

  const { ledger } = open(path);
  expect(said(ledger.database)).toEqual([`The ${WORD}.`]);
  expect(ledger.database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });

  // A daemon from before the log opens it like this, and has no use for the files it leaves behind.
  const before = new Database(older);
  before.run("PRAGMA journal_mode = DELETE");
  before.run("PRAGMA synchronous = EXTRA");
  expect(modeOf(before)).toBe("delete");
  expect(FILES.filter((suffix) => existsSync(older + suffix))).toEqual([""]);
  expect(said(before)).toEqual([`The ${WORD}.`]);
  expect(before.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  before.close(true);

  // And the next one that keeps a log goes on from there.
  const again = open(older).ledger;
  expect(modeOf(again.database)).toBe("wal");
  expect(said(again.database)).toEqual([`The ${WORD}.`]);
});

test("a daemon killed between a deletion and the emptying leaves that to the next one", async () => {
  const path = place();
  kill(
    path,
    `startSession(ledger, "one");
     startSession(ledger, "other");
     exchange(ledger, "one", "The ${WORD}.", "Noted.");
     beginDeletion(ledger, "other", "one")();`,
  );
  expect(holding(path)).toEqual(["-wal"]);
  open(path);
  await Promise.resolve();
  expect(holding(path)).toEqual([]);
});

test("a ledger that someone is in keeps its rollback journal until the next start", async () => {
  const path = place();
  using reader = new Database(path);
  reader.run("CREATE TABLE said (words TEXT)");
  reader.run("INSERT INTO said VALUES (?)", [WORD]);
  reader.run("BEGIN");
  reader.query("SELECT * FROM said").all();

  const opened = () => {
    const database = new Database(path);
    useLog(database, path, { patienceMs: 0 });
    return database;
  };
  using first = opened();
  expect(modeOf(first)).toBe("delete");
  expect(first.query("PRAGMA synchronous").get()).toEqual({ synchronous: 3 });
  reader.run("COMMIT");
  first.run("DELETE FROM said");
  wordsDeleted(first);
  await Promise.resolve();
  expect(first.query("SELECT count(*) AS n FROM said").get()).toEqual({ n: 0 });

  using second = opened();
  expect(modeOf(second)).toBe("wal");
  // The first one goes along with it.
  first.run("INSERT INTO said VALUES ('hare')");
  expect(second.query("SELECT words FROM said").get()).toEqual({ words: "hare" });
});
