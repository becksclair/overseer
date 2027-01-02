/**
 * The ledgers out there were made by the released versions. A new one has whatever the code makes
 * now, so only an older layout shows that an upgrade brings all of it along. `ledger-layouts` has
 * what each ledger of that schema version can be counted on to have.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { owner } from "./event-wakes-fixture.ts";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { PhoneFiles } from "./phone-files.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";

useBrainDaemon();

const layoutFile = (version: number) =>
  Bun.file(new URL(`ledger-layouts/${version}.sql`, import.meta.url));

const columnsOf = (database: Database, table: string) =>
  database
    .query<{ name: string; type: string }, [string]>(
      "SELECT name, type FROM pragma_table_info(?) ORDER BY name",
    )
    .all(table);

const layoutOf = (database: Database) =>
  Object.fromEntries(
    database
      .query<{ type: string; name: string }, []>(
        "SELECT type, name FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name",
      )
      .all()
      .map(({ type, name }) => [`${type} ${name}`, columnsOf(database, name)]),
  );

/** A ledger with the released layout, and what every new one begins with. */
async function releasedLedger(version: number) {
  using released = new Database(":memory:");
  released.exec(await layoutFile(version).text());
  const ledger = new Ledger(":memory:");
  const tables = released
    .query<{ name: string }, []>(
      "SELECT name FROM pragma_table_list WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
    )
    .all();
  for (const { name } of tables) {
    const has = new Set(columnsOf(ledger.database, name).map((column) => column.name));
    const columns = columnsOf(released, name).flatMap((column) =>
      has.has(column.name) ? [column.name] : [],
    );
    if (!columns.length) continue;
    const insert = released.query(
      `INSERT INTO ${name} (${columns.join()}) VALUES (${columns.map(() => "?").join()})`,
    );
    for (const row of ledger.database.query(`SELECT ${columns.join()} FROM ${name}`).values())
      insert.run(...(row as string[]));
  }
  ledger.close();
  released.exec(`PRAGMA user_version = ${version}`);
  return released.serialize();
}

test.each([101, SCHEMA_VERSION])(
  "a ledger of layout %i gets all that a new one has",
  async (version) => {
    if (!(await layoutFile(version).exists()))
      throw new Error("Keep the layout of the new schema: bun scripts/save-ledger-layout.ts");
    const directory = mkdtempSync(join(tmpdir(), "ledger-layout-"));
    onCleanup(() => rm(directory, { recursive: true }));
    const path = join(directory, "ledger.sqlite");
    writeFileSync(path, await releasedLedger(version));
    const [upgraded, fresh] = [new Ledger(path), new Ledger(":memory:")];
    onCleanup(() => [upgraded, fresh].forEach((ledger) => ledger.close()));
    expect(layoutOf(upgraded.database)).toEqual(layoutOf(fresh.database));
  },
);

test.each([101, SCHEMA_VERSION])(
  "on layout %i she answers what is typed, a call and an event",
  async (version) => {
    using clock = stoppedClock();
    let database!: Database;
    const query = (sql: string) => database.query(sql);
    const { work, connect, typed, onCall, subscribe, deliver, settle } = await owner(clock, {
      withLedger(ledger) {
        ({ database } = ledger);
        return { phoneFiles: new PhoneFiles({ query } as Database) };
      },
    });
    const released = await releasedLedger(version);
    await clock.through(work.kill(released, () => void ({ database } = work.ledger)));
    await clock.through(connect());
    enrollPhone(work.ledger, crypto.randomUUID());

    expect(await clock.through(typed("Are you there?", "I am."))).toContain("Are you there?");
    expect(await clock.through(onCall("Water the ferns", "Done."))).toContain("Water the ferns");
    work.follow([{ says: NOTHING_TO_ADD }]);
    await deliver(subscribe(), "one", { mailbox: "kate" });
    await settle(1);
  },
);
