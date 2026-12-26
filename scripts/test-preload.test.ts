import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../apps/control/src/ledger.ts";
import { ledgerDatabase, openLedgerDatabase } from "../apps/control/src/ledger-database.ts";

/** Everything a new ledger holds, except its creation time and the random ID of its conversation. */
function contents(ledger: Ledger) {
  const { database } = ledger;
  const schema = database
    .query<{ name: string; type: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name",
    )
    .all();
  const rows = schema
    .filter(({ type }) => type === "table")
    .map(({ name }) => [name, database.query(`SELECT * FROM "${name}"`).all()]);
  const pragmas = ["user_version", "synchronous", "foreign_keys", "secure_delete"];
  // SQLite names a copied in-memory database's rollback journal differently; only files keep one.
  if (database.filename !== ":memory:") pragmas.push("journal_mode");
  return JSON.stringify({
    schema,
    rows,
    pragmas: pragmas.map((name) => database.query(`PRAGMA ${name}`).get()),
  })
    .replaceAll(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, "<time>")
    .replaceAll(ledger.conversation.id!, "<conversation>");
}

function realStart(path: string) {
  const { open } = ledgerDatabase;
  ledgerDatabase.open = openLedgerDatabase;
  try {
    return new Ledger(path);
  } finally {
    ledgerDatabase.open = open;
  }
}

test("a copied ledger matches a real first start, in memory and on disk", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-preload-"));
  try {
    expect(ledgerDatabase.open).not.toBe(openLedgerDatabase);
    expect(contents(new Ledger(":memory:"))).toBe(contents(realStart(":memory:")));
    expect(contents(new Ledger(join(directory, "copy.sqlite")))).toBe(
      contents(realStart(join(directory, "real.sqlite"))),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const generation = (ledger: Ledger) =>
  ledger.database
    .query<{ history_generation: number }, []>("SELECT history_generation FROM authority_state")
    .get()?.history_generation;

test("copied ledgers do not share writes, and a reopened one keeps its own", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-preload-"));
  const path = join(directory, "ledger.sqlite");
  try {
    for (const first of [new Ledger(":memory:"), new Ledger(path)]) {
      first.database.run("UPDATE authority_state SET history_generation = 7");
      expect(generation(new Ledger(":memory:"))).toBe(1);
    }
    expect(generation(new Ledger(path))).toBe(7);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("tests see no ambient credentials or settings, only what controls the run", async () => {
  const controls = {
    OVERSEER_NODE_REPL_BIN: "/node_repl",
    OVERSEER_PRINT_TIMELINE: "1",
    OVERSEER_TEST_HELPER: "/overseerd",
  };
  const hidden = {
    OPENAI_API_KEY: "x",
    OVERSEER_DATABASE: "/x",
    OVERSEER_PORT: "1",
  };
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      join(import.meta.dir, "test-preload.ts"),
      "--print",
      "JSON.stringify(process.env)",
    ],
    {
      env: { PATH: process.env.PATH, NODE_ENV: "production", ...controls, ...hidden },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const seen = JSON.parse(await new Response(child.stdout).text()) as Record<string, string>;
  expect(
    Object.fromEntries(
      Object.entries(seen).filter(([name]) => /^(?:OPENAI|OVERSEER)_/u.test(name)),
    ),
  ).toEqual({ ...controls, OVERSEER_TEST_RUN: "1" });
  expect(seen.NODE_ENV).toBe("test");
});
