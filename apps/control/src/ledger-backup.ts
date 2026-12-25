import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
  const partial = `${target}.partial`;
  try {
    rmSync(partial, { force: true });
    // SQLite accepts an empty file, and this one is private from the start.
    writeFileSync(partial, "", { mode: 0o600, flag: "wx" });
    database.query("VACUUM INTO ?").run(partial);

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
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}
