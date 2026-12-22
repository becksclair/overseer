/**
 * Runs before every test file (see `bunfig.toml`).
 *
 * Tests must not see this machine's credentials or Overseer settings, including those Bun loads
 * from `.env`: some would fail, and others could reach a real service. A test sets what it needs.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { ledgerDatabase, openLedgerDatabase } from "../apps/control/src/ledger-database.ts";
import type { Ledger } from "../apps/control/src/ledger.ts";

const PRIVATE =
  /^(?:ANTHROPIC|BRAVE|CLAUDE|ELEVENLABS|FIREWORKS|GEMINI|OLLAMA|OPENAI|OVERSEER|POCKET_TTS|SKYPHONE|VOICE_HELIASAR)_/u;
// These choose what a run covers or prints, and tests pass OVERSEER_TEST_* to their children.
const KEPT = /^OVERSEER_(?:(?:ENABLE_GEMINI|NODE_REPL_BIN|PRINT_TIMELINE)$|TEST_)/u;
for (const name of Object.keys(process.env))
  if (PRIVATE.test(name) && !KEPT.test(name)) delete process.env[name];

/**
 * Migrating an empty database takes about 30 ms, and a file can open more than a hundred. Each
 * file migrates once per starting configuration, then its new ledgers open a copy of the result.
 * An existing database always opens as it is. `ledger.test.ts` turns this off to cover first
 * starts, and a daemon a test spawns never loads it.
 */
const migrated = new Map<string, Buffer>();
let building = false;
ledgerDatabase.open = (path, settings, personas) => {
  const isNew = path === ":memory:" || !existsSync(path) || statSync(path).size === 0;
  if (building || !isNew) return openLedgerDatabase(path, settings, personas);

  const key = JSON.stringify([settings, personas.all().map(({ id, hashes }) => [id, hashes])]);
  let copy = migrated.get(key);
  if (!copy) {
    // Loaded here because most test files never open a ledger.
    const { Ledger: Source } = require("../apps/control/src/ledger.ts") as {
      Ledger: typeof Ledger;
    };
    building = true;
    try {
      const source = new Source(":memory:", settings, personas);
      copy = source.database.serialize();
      source.close();
    } finally {
      building = false;
    }
    migrated.set(key, copy);
  }
  if (path === ":memory:") return Database.deserialize(copy, { strict: true });
  writeFileSync(path, copy);
  return openLedgerDatabase(path, settings, personas);
};
