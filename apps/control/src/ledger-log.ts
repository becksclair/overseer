import { constants, Database } from "bun:sqlite";
import { accessSync, constants as files, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The ledger's write-ahead log, the `-wal` file beside it. A commit is added to that file and synced
 * once, where a rollback journal had to be written, synced and removed for each. SQLite moves the
 * pages to the ledger from time to time and leaves the file as it is, so words that were deleted or
 * replaced could still be read there. That is why it is emptied soon after every write, whatever
 * the write was. This takes about as long as one or two commits.
 */
const EMPTIED_EVERY_MS = 5_000;

/**
 * Gives an open ledger its log. The function it returns belongs before the ledger is closed: SQLite
 * empties the log for the last connection only if no statement is left on it, and Bun leaves some.
 */
export function useLog(database: Database, path: string): () => void {
  if (path === ":memory:") return () => {};
  try {
    database.run("PRAGMA journal_mode = WAL");
  } catch (error) {
    // Someone is in the ledger. It keeps its rollback journal and works. The next start tries again.
    if (!isInUse(error)) throw error;
  }

  let hasFailed = false;
  const empty = () => {
    if (!statSync(`${path}-wal`, { throwIfNoEntry: false })?.size) return;
    try {
      emptyLog(database);
      hasFailed = false;
    } catch (error) {
      // Every round may fail the same way, and is told once.
      if (!hasFailed) console.error("The ledger's log could not be emptied:", error);
      hasFailed = true;
    }
  };
  // One that has something already was left by a daemon that was killed.
  empty();
  const timer = setInterval(empty, EMPTIED_EVERY_MS);
  timer.unref();
  let hasEnded = false;
  return () => {
    if (hasEnded) return;
    hasEnded = true;
    clearInterval(timer);
    empty();
  };
}

const isInUse = (error: unknown) =>
  /^SQLITE_(?:BUSY|LOCKED)/u.test(String((error as { code?: unknown }).code));

/** Moves everything to the ledger and empties the log, or leaves it while someone is reading. */
function emptyLog(database: Database): void {
  const { timeout } = database.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!;
  // The daemon stands still meanwhile, so it waits for nobody.
  database.run("PRAGMA busy_timeout = 0");
  try {
    database.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
  } catch (error) {
    if (!isInUse(error)) throw error;
  } finally {
    database.run(`PRAGMA busy_timeout = ${timeout}`);
  }
}

/**
 * Opens the ledger of a daemon that may be running, with SQLite's locks. Beside a closed ledger this
 * leaves the files of an empty log. In a folder that cannot be written they cannot be made. Nobody
 * writes a ledger there that has none, so only then is it read without locks.
 */
export function openToRead(path: string): Database {
  try {
    return readable(path);
  } catch (error) {
    const isInUseOrUnfinished = ["-wal", "-shm", "-journal"].some((end) => existsSync(path + end));
    if (isInUseOrUnfinished || canWrite(dirname(path))) throw error;
    return readable(path, "?immutable=1");
  }
}

function readable(path: string, options = ""): Database {
  const database = new Database(
    pathToFileURL(path).href + options,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  try {
    database.run("PRAGMA busy_timeout = 5000");
    // SQLite looks at the ledger and its log only now.
    database.run("PRAGMA schema_version");
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function canWrite(folder: string): boolean {
  try {
    accessSync(folder, files.W_OK);
    return true;
  } catch {
    return false;
  }
}
