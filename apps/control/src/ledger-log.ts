import { constants, Database } from "bun:sqlite";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * The ledger's write-ahead log, the `-wal` file beside it. A commit is added to that file and synced
 * once, where a rollback journal had to be written, synced and removed for each. SQLite moves the
 * pages to the ledger from time to time, and leaves the file as it is, so what was deleted could
 * still be read there. It is emptied once words were deleted.
 */

/** How long a daemon waits for others that are in the ledger. */
const PATIENCE_MS = 5_000;
/** How long until a log is tried again that someone was still reading. */
const AGAIN_MS = 1_000;

/** The open ledgers, and whether their log is to be emptied. */
const logs = new WeakMap<Database, { isDue: boolean }>();

const isInUse = (error: unknown) =>
  /^SQLITE_(?:BUSY|LOCKED)/u.test(String((error as { code?: unknown }).code));

/** Belongs before the first change to an open ledger. */
export function useLog(database: Database, path: string, { patienceMs = PATIENCE_MS } = {}): void {
  // The switch waits for whoever is in the ledger, so this comes first.
  database.run(`PRAGMA busy_timeout = ${patienceMs}`);
  // One that is there already was left by a daemon that was killed, or is in use by another process.
  const hadLog = !!statSync(`${path}-wal`, { throwIfNoEntry: false })?.size;
  try {
    database.run("PRAGMA journal_mode = WAL");
  } catch (error) {
    // The next start tries again. Until then the ledger keeps its rollback journal and works.
    if (!isInUse(error)) throw error;
  }
  // Every commit is on the disk before it counts. With the log this is the same as FULL. A process
  // from before the log can still take the ledger back to a rollback journal, which needs EXTRA.
  database.run("PRAGMA synchronous = EXTRA");
  logs.set(database, { isDue: false });
  if (hadLog) wordsDeleted(database);
}

/** Moves everything to the ledger and empties the log. False while someone is reading. */
function emptyLog(database: Database): boolean {
  if (database.inTransaction) return false;
  // The daemon stands still meanwhile, so it waits for nobody.
  database.run("PRAGMA busy_timeout = 0");
  try {
    return (
      database.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0
    );
  } catch (error) {
    if (isInUse(error)) return false;
    throw error;
  } finally {
    database.run(`PRAGMA busy_timeout = ${PATIENCE_MS}`);
  }
}

/**
 * Called where words are deleted, also inside the transaction that deletes them. The log is emptied
 * right after it, once for all that was deleted together.
 */
export function wordsDeleted(database: Database): void {
  const log = logs.get(database);
  if (!log || log.isDue) return;
  log.isDue = true;
  const empty = () => {
    // Closed in the meantime, which empties it too.
    if (logs.get(database) !== log) return;
    try {
      if (!emptyLog(database)) return void setTimeout(empty, AGAIN_MS).unref();
    } catch (error) {
      // The words are deleted from the ledger. The next deletion or the end of the daemon tries again.
      console.error("The ledger's log could not be emptied:", error);
    }
    log.isDue = false;
  };
  queueMicrotask(empty);
}

/** SQLite does this for the last connection only if no statement is left on it, and Bun leaves some. */
export function closeLog(database: Database): void {
  if (!logs.delete(database)) return;
  try {
    emptyLog(database);
  } catch (error) {
    console.error("The ledger's log could not be emptied:", error);
  }
}

/**
 * Opens the ledger of another process and leaves its folder as it is. Even a read-only connection
 * creates the files of a log. While the log is missing or empty the ledger holds everything, and
 * SQLite is told to read it alone. Not for a ledger that this process has open: closing the file
 * would drop its locks.
 */
export function openToRead(path: string): Database {
  const url = pathToFileURL(path);
  const header = Buffer.alloc(20);
  const file = openSync(path, "r");
  try {
    readSync(file, header);
  } finally {
    closeSync(file);
  }
  const usesLog = header[18] === 2;
  if (usesLog && !statSync(`${path}-wal`, { throwIfNoEntry: false })?.size)
    url.searchParams.set("immutable", "1");
  const database = new Database(
    url.href,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  database.run(`PRAGMA busy_timeout = ${PATIENCE_MS}`);
  return database;
}
