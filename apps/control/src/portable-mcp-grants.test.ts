import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { migratePortableMcpGrants, PortableMcpGrants } from "./portable-mcp-grants.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "overseer-grants-"));
  const path = join(home, "private.sqlite");
  function snapshot() {
    return readdirSync(home)
      .toSorted()
      .map((name) => {
        const file = join(home, name);
        const { mode, mtimeMs } = statSync(file);
        return [name, mode, mtimeMs, Bun.hash(readFileSync(file))];
      });
  }
  function list(...extra: string[]) {
    return run(true, ...extra);
  }
  function run(isUntouched: boolean, ...extra: string[]) {
    const before = snapshot();
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "main.ts"),
        "plugins",
        "mcp",
        "grants",
        ...extra,
      ],
      {
        cwd: home,
        env: { HOME: home, OVERSEER_DATABASE: path, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: GIVE_UP_MS,
      },
    );
    if (isUntouched) expect(snapshot()).toEqual(before);
    const stderr = result.stderr.toString();
    expect(stderr).not.toContain(path);
    return { exit: result.exitCode, stdout: result.stdout.toString(), stderr };
  }
  return {
    path,
    list,
    /** For a ledger with a log. A reader changes the shared memory beside it, or makes both files. */
    listInUse: () => run(false),
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("grants lists only saved names and flags, even without the packages or a writable ledger", () => {
  using files = fixture();
  using db = new Database(files.path, { create: true });
  migratePortableMcpGrants(db);
  db.exec("PRAGMA user_version = 38");
  expect(files.list()).toEqual({ exit: 0, stdout: "[]\n", stderr: "" });
  const grants = new PortableMcpGrants(db);
  const stale = { plugin: "gone", server: "zulu" };
  const pinned = { plugin: "other", server: "alpha" };
  const fresh = { plugin: "gone", server: "alpha" };
  for (const id of [pinned, stale, fresh]) grants.enable(id, "private-transport");
  for (const id of [pinned, stale]) grants.pin(id, grants.get(id)!, "private-pin");
  grants.invalidate(stale, grants.get(stale)!);
  chmodSync(files.path, 0o400);
  const result = files.list();
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    { ...fresh, invalidated: false, toolsPinned: false },
    { ...stale, invalidated: true, toolsPinned: true },
    { ...pinned, invalidated: false, toolsPinned: true },
  ]);
  expect(result.stderr).toBe("");
  expect(files.list("--root", ".").exit).toBe(1);
  expect(files.list("extra").exit).toBe(1);
});

test("grants distinguishes a missing database from empty results and refuses incompatible state", () => {
  using files = fixture();
  expect(files.list()).toMatchObject({
    exit: 1,
    stdout: "",
    stderr: expect.stringContaining("not found"),
  });
  writeFileSync(files.path, "not a database");
  expect(files.list()).toMatchObject({ exit: 1, stdout: "" });
  rmSync(files.path);
  using db = new Database(files.path, { create: true });
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  expect(files.list()).toMatchObject({ exit: 1, stdout: "" });
  db.exec(`CREATE VIEW portable_mcp_grants AS
    SELECT 'hidden' AS plugin, 'private' AS server, 0 AS invalidated, NULL AS tools_revision`);
  expect(files.list()).toMatchObject({ exit: 1, stdout: "" });
  db.exec("DROP VIEW portable_mcp_grants");
  migratePortableMcpGrants(db);
  for (const version of [37, SCHEMA_VERSION + 1]) {
    db.exec(`PRAGMA user_version = ${version}`);
    expect(files.list()).toMatchObject({ exit: 1, stdout: "" });
  }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};
    INSERT INTO portable_mcp_grants VALUES ('hidden','private','id','transport',NULL,2)`);
  expect(files.list()).toMatchObject({ exit: 1, stdout: "" });
});

const listed = (plugin: string) => ({
  exit: 0,
  stdout: expect.stringContaining(plugin),
  stderr: "",
});

test("grants reads the ledger beside a running daemon, and after it ended or was killed", () => {
  using files = fixture();
  const daemon = new Ledger(files.path);
  try {
    const grants = new PortableMcpGrants(daemon.database);
    grants.enable({ plugin: "early", server: "only" }, "private");
    // This one is only in the log.
    expect(files.listInUse()).toMatchObject(listed("early"));
    // The daemon has just emptied it.
    daemon.database.run("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(statSync(`${files.path}-wal`).size).toBe(0);
    expect(files.listInUse()).toMatchObject(listed("early"));
    grants.enable({ plugin: "next", server: "only" }, "private");
    expect(files.listInUse()).toMatchObject(listed("next"));
    // The daemon was killed here.
    const left = files.path + ".left";
    for (const suffix of ["", "-wal"]) copyFileSync(files.path + suffix, left + suffix);
    grants.disable({ plugin: "early", server: "only" });
    grants.enable({ plugin: "late", server: "only" }, "private");
    daemon.close();

    expect(files.listInUse()).toMatchObject(listed("late"));
    for (const suffix of ["-wal", "-shm"]) rmSync(files.path + suffix, { force: true });
    expect(files.listInUse()).toMatchObject(listed("late"));

    for (const suffix of ["", "-wal"]) copyFileSync(left + suffix, files.path + suffix);
    expect(files.listInUse()).toMatchObject(listed("early"));
  } finally {
    daemon.close();
  }
});
