/**
 * Keeps the layout of the ledger as this version makes it, for `ledger-layout.test.ts`. Run it once,
 * with the change that raises `SCHEMA_VERSION`. What is kept stays as it is after that, since there
 * are ledgers that look like it.
 *
 *   bun scripts/save-ledger-layout.ts
 */
import { writeFile } from "node:fs/promises";
import { Ledger, SCHEMA_VERSION } from "../apps/control/src/ledger.ts";

const { database } = new Ledger(":memory:");
const made = database
  .query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid",
  )
  .all();
const virtual = made.filter(({ sql }) => sql.startsWith("CREATE VIRTUAL"));
const layout = made
  // A virtual table makes its own.
  .filter(({ name }) => !virtual.some((one) => name.startsWith(`${one.name}_`)))
  .map(({ sql }) => `${sql};\n`);
const file = new URL(`../apps/control/src/ledger-layouts/${SCHEMA_VERSION}.sql`, import.meta.url);
await writeFile(file, layout.join(""), { flag: "wx" });
