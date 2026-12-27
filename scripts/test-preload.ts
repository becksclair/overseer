/**
 * Runs before every test file (see `bunfig.toml`).
 *
 * Tests must not see this machine's credentials or Overseer settings, including those Bun loads
 * from `.env`: some would fail, and others could reach a real service. A test sets what it needs.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { jest, setDefaultTimeout } from "bun:test";
import { ledgerDatabase, openLedgerDatabase } from "../apps/control/src/ledger-database.ts";
import type { Ledger } from "../apps/control/src/ledger.ts";
import { GIVE_UP_MS, LIMIT_MS, NEVER_MS } from "../packages/test-support/src/time.ts";

const PRIVATE =
  /^(?:ANTHROPIC|BRAVE|CLAUDE|ELEVENLABS|FIREWORKS|OLLAMA|OPENAI|OVERSEER|POCKET_TTS|SKYPHONE|VOICE_HELIASAR)_/u;
// These choose what a run covers or prints, and tests pass OVERSEER_TEST_* to their children.
const KEPT = /^OVERSEER_(?:(?:NODE_REPL_BIN|PRINT_TIMELINE)$|TEST_)/u;
for (const name of Object.keys(process.env))
  if (PRIVATE.test(name) && !KEPT.test(name)) delete process.env[name];
// `project-env.ts` opens no key file on this, which a shell's own value would otherwise undo.
process.env.NODE_ENV = "test";
// And with this it takes the key in the environment, which is now one a test put there.
process.env.OVERSEER_TEST_RUN = "1";

/**
 * A test may take as long as the machine needs. This only ends one that hangs, so tests set no
 * limit of their own. Bun goes back to five seconds for each further file that one process runs, so
 * every test file says it again, on its first line to keep the line numbers.
 */
const HANGS_MS = 300_000;
setDefaultTimeout(HANGS_MS);
Bun.plugin({
  name: "no time limits",
  setup(build) {
    build.onLoad({ filter: /\.test\.tsx?$/u }, async ({ path }) => ({
      contents: `import { setDefaultTimeout as noLimit } from "bun:test"; noLimit(${HANGS_MS}); ${await Bun.file(path).text()}`,
      loader: path.endsWith("x") ? "tsx" : "ts",
    }));
  },
});

const patient = (ms: number) =>
  ms >= LIMIT_MS &&
  ms < GIVE_UP_MS &&
  !(jest as unknown as { isFakeTimers(): boolean }).isFakeTimers()
    ? NEVER_MS
    : ms;
const { setTimeout } = globalThis;
globalThis.setTimeout = Object.assign(
  ((run: () => void, ms = 0, ...rest: []) =>
    setTimeout(run, patient(ms), ...rest)) as typeof setTimeout,
  setTimeout,
);
const { timeout } = AbortSignal;
AbortSignal.timeout = (ms) => timeout.call(AbortSignal, patient(ms));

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
