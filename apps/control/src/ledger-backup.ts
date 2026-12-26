import { Database } from "bun:sqlite";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

function sync(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

const userVersion = (database: Database) =>
  database.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

/**
 * Writes a consistent copy of an open ledger, checks it, and only then gives it its name. An
 * interrupted backup leaves no file under that name, or the complete earlier one.
 *
 * SQLite makes the copy. Reading the open file ourselves would release the locks this process
 * holds on it.
 */
export function backupLedger(database: Database, target: string): void {
  const folder = `${target}.partial`;
  const partial = join(folder, "ledger.sqlite");
  try {
    rmSync(folder, { recursive: true, force: true });
    // The folder keeps the copy private while SQLite makes it. The SQLite of macOS refuses to write
    // to a file that exists, even an empty one.
    mkdirSync(folder, { mode: 0o700 });
    database.query("VACUUM INTO ?").run(partial);
    chmodSync(partial, 0o600);

    const copy = new Database(partial, { readonly: true });
    try {
      const check = copy.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
      if (check.length !== 1 || check[0]!.quick_check !== "ok")
        throw new Error(`The copy is damaged: ${check[0]?.quick_check ?? "no answer"}`);
      if (userVersion(copy) !== userVersion(database))
        throw new Error("The copy has another schema version");
    } finally {
      copy.close();
    }

    sync(partial);
    renameSync(partial, target);
    sync(dirname(target));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
