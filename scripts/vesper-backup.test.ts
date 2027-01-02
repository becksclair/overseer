import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dir, "..", "deploy", "vesper", "backup", "vesper-backup.sh");
const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "vesper-backup-test-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function executable(path: string, content: string) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

const resticStub = `#!/usr/bin/env bash
set -euo pipefail
log="\${STUB_RESTIC_LOG:?}"
printf 'CALL\\n' >> "$log"
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg" >> "$log"
done
if [[ "\${STUB_RESTIC_FAIL:-0}" == "1" ]]; then
  exit 1
fi
if [[ "\${1:-}" == "backup" ]]; then
  last=""
  for arg in "$@"; do last="$arg"; done
  target="$last"
  if [[ "$target" == "." ]]; then
    target="$PWD"
  fi
  printf 'CWD:%s\\n' "$PWD" >> "$log"
  if [[ -n "\${STUB_CAPTURE_DIR:-}" && -d "$target" ]]; then
    mkdir -p "$STUB_CAPTURE_DIR"
    mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
    printf 'STAGE %s\\n' "$(mode_of "$target")" > "$STUB_CAPTURE_DIR/stage-meta.txt"
    for file in "$target"/sqlite/* "$target"/hindsight-pg.sql; do
      if [[ -f "$file" ]]; then
        printf 'FILE %s %s\\n' "$(basename "$file")" "$(mode_of "$file")" >> "$STUB_CAPTURE_DIR/stage-meta.txt"
      fi
    done
    rm -rf "$STUB_CAPTURE_DIR/staged"
    cp -R "$target" "$STUB_CAPTURE_DIR/staged"
  fi
fi
exit 0
`;

function parseCalls(logPath: string): string[][] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("CALL\n")
    .filter((block) => block.length > 0)
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("ARG:"))
        .map((line) => line.slice(4)),
    );
}

function walDatabase(directory: string, name: string, value: string) {
  const path = join(directory, name);
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
  db.run("INSERT INTO items (value) VALUES (?)", [value]);
  return { path, db };
}

function readValues(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      integrity: db.query("PRAGMA integrity_check").all(),
      values: db.query("SELECT value FROM items ORDER BY id").all() as { value: string }[],
    };
  } finally {
    db.close();
  }
}

async function runBackup(
  env: Record<string, string | undefined>,
  args: string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([script, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function stagedMeta(captureDir: string) {
  const lines = readFileSync(join(captureDir, "stage-meta.txt"), "utf8").trim().split("\n");
  const files = new Map<string, string>();
  let stageMode = "";
  for (const line of lines) {
    const [kind, name, mode] = line.split(" ");
    if (kind === "STAGE") stageMode = name ?? "";
    if (kind === "FILE" && name && mode) files.set(name, mode);
  }
  return { stageMode, files };
}

describe("Vesper backup tooling", () => {
  test("dry-run snapshots WAL rows, verifies integrity, runs restic --dry-run and cleans up", async () => {
    const root = tempDir();
    const stagingParent = join(root, "tmp");
    mkdirSync(stagingParent);
    const captureDir = join(root, "capture");
    const bin = join(root, "bin");
    mkdirSync(bin);
    executable(join(bin, "restic"), resticStub);
    const logPath = join(root, "restic.log");
    const passwordFile = join(root, "restic-password");
    writeFileSync(passwordFile, "test-password\n", { mode: 0o600 });
    chmodSync(passwordFile, 0o600);

    const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", "wal-only-row");
    try {
      const walPath = `${dbPath}-wal`;
      expect(existsSync(walPath)).toBe(true);
      expect(statSync(walPath).size).toBeGreaterThan(0);

      const result = await runBackup(
        {
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: stagingParent,
          OVERSEER_SQLITE_DBS: dbPath,
          RESTIC_REPOSITORY: "local:/tmp/unused-repo",
          RESTIC_PASSWORD_FILE: passwordFile,
          RESTIC_HOST: "vesper-test",
          RESTIC_TAGS: "overseer,vesper",
          STUB_RESTIC_LOG: logPath,
          STUB_CAPTURE_DIR: captureDir,
        },
        ["--dry-run"],
      );
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });

      const calls = parseCalls(logPath);
      expect(calls).toHaveLength(1);
      const backupArgs = calls[0]!;
      expect(backupArgs).toEqual([
        "backup",
        "--dry-run",
        "--host",
        "vesper-test",
        "--tag",
        "overseer",
        "--tag",
        "vesper",
        ".",
      ]);
      const cwdLine = readFileSync(logPath, "utf8")
        .split("\n")
        .find((line) => line.startsWith("CWD:"));
      expect(dirname(cwdLine!.slice(4))).toBe(stagingParent);

      const meta = stagedMeta(captureDir);
      expect(meta.stageMode).toBe("700");
      expect(meta.files.get("overseer.sqlite")).toBe("600");
      const captured = readValues(join(captureDir, "staged", "sqlite", "overseer.sqlite"));
      expect(captured.integrity).toEqual([{ integrity_check: "ok" }]);
      expect(captured.values).toEqual([{ value: "wal-only-row" }]);

      expect(readdirSync(stagingParent)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("dry-run without a repository logs the exact backup command and cleans staging", async () => {
    const root = tempDir();
    const stagingParent = join(root, "tmp");
    mkdirSync(stagingParent);
    const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", "dry-row");
    try {
      const result = await runBackup(
        {
          TMPDIR: stagingParent,
          OVERSEER_SQLITE_DBS: dbPath,
          RESTIC_HOST: "vesper-test",
          RESTIC_TAGS: "overseer,vesper",
        },
        ["--dry-run"],
      );
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      expect(result.stdout).toContain("restic backup --dry-run --host vesper-test");
      expect(result.stdout).toContain("--tag overseer --tag vesper");
      expect(result.stdout).toContain(join(stagingParent, "vesper-backup."));
      expect(result.stdout).toContain("Dry run: skipping restic forget --prune");
      expect(readdirSync(stagingParent)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("full backup stages SQLite snapshots, runs scoped backup and forget, and cleans up", async () => {
    const root = tempDir();
    const stagingParent = join(root, "tmp");
    mkdirSync(stagingParent);
    const captureDir = join(root, "capture");
    const bin = join(root, "bin");
    mkdirSync(bin);
    executable(join(bin, "restic"), resticStub);
    const logPath = join(root, "restic.log");
    const passwordFile = join(root, "restic-password");
    writeFileSync(passwordFile, "test-password\n", { mode: 0o600 });
    chmodSync(passwordFile, 0o600);

    const { path: overseerPath, db: overseerDb } = walDatabase(
      root,
      "overseer.sqlite",
      "overseer-row",
    );
    const { path: hindsightPath, db: hindsightDb } = walDatabase(
      root,
      "hindsight.sqlite",
      "hindsight-row",
    );
    try {
      const result = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: `${overseerPath}:${hindsightPath}\n${overseerPath}`,
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_PASSWORD_FILE: passwordFile,
        RESTIC_HOST: "vesper-test",
        RESTIC_TAGS: "overseer,vesper",
        KEEP_DAILY: "14",
        KEEP_WEEKLY: "8",
        KEEP_MONTHLY: "6",
        STUB_RESTIC_LOG: logPath,
        STUB_CAPTURE_DIR: captureDir,
      });
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });

      const calls = parseCalls(logPath);
      expect(calls).toHaveLength(2);
      const [backupArgs, forgetArgs] = calls as [string[], string[]];
      expect(backupArgs).toEqual([
        "backup",
        "--host",
        "vesper-test",
        "--tag",
        "overseer",
        "--tag",
        "vesper",
        ".",
      ]);
      const cwdLine = readFileSync(logPath, "utf8")
        .split("\n")
        .find((line) => line.startsWith("CWD:"));
      expect(dirname(cwdLine!.slice(4))).toBe(stagingParent);
      expect(forgetArgs).toEqual([
        "forget",
        "--prune",
        "--group-by",
        "host,tags",
        "--keep-daily",
        "14",
        "--keep-weekly",
        "8",
        "--keep-monthly",
        "6",
        "--host",
        "vesper-test",
        "--tag",
        "overseer,vesper",
      ]);

      const meta = stagedMeta(captureDir);
      expect(meta.stageMode).toBe("700");
      expect(meta.files.get("overseer.sqlite")).toBe("600");
      expect(meta.files.get("hindsight.sqlite")).toBe("600");
      expect(readValues(join(captureDir, "staged", "sqlite", "overseer.sqlite"))).toEqual({
        integrity: [{ integrity_check: "ok" }],
        values: [{ value: "overseer-row" }],
      });
      expect(readValues(join(captureDir, "staged", "sqlite", "hindsight.sqlite"))).toEqual({
        integrity: [{ integrity_check: "ok" }],
        values: [{ value: "hindsight-row" }],
      });
      expect(readdirSync(stagingParent)).toEqual([]);
    } finally {
      overseerDb.close();
      hindsightDb.close();
    }
  });

  test("copies only verified ledger attachments and required settings", async () => {
    const root = tempDir();
    const spool = join(root, "overseer.sqlite.attachments");
    mkdirSync(spool);
    const id = randomUUID();
    writeFileSync(join(spool, id), "payload");
    writeFileSync(join(spool, "unrelated"), "ignore");
    symlinkSync("original-ledger", join(spool, ".overseer-attachment-spool-v1"));
    const profile = Bun.spawnSync(
      [
        "bash",
        "-c",
        'source "$1"; printf "%s" "$OPTIONAL_FILES"',
        "backup",
        join(dirname(script), "svartal.env"),
      ],
      { env: { HOME: root, PATH: process.env.PATH } },
    );
    expect(profile.exitCode).toBe(0);
    const recordings = join(root, "Library/Application Support/Overseer/phone-recordings");
    const checks = join(dirname(recordings), "overseer.sqlite.memory-checks");
    mkdirSync(checks, { recursive: true });
    writeFileSync(join(checks, "check.json"), "{}");
    mkdirSync(recordings, { recursive: true });
    writeFileSync(join(recordings, "call.mp3"), "both voices");
    const settings = join(root, "test settings");
    writeFileSync(settings, "fixture");
    const { path, db } = walDatabase(root, "overseer.sqlite", "row");
    const capture = join(root, "capture");
    executable(join(root, "restic"), resticStub);
    const env = {
      PATH: `${root}:${process.env.PATH}`,
      OVERSEER_SQLITE_DBS: path,
      OVERSEER_ATTACHMENTS: spool,
      OPTIONAL_FILES: [settings, join(root, "cleared-setting"), profile.stdout.toString()].join(
        "\n",
      ),
      RESTIC_REPOSITORY: "local:/tmp/unused-repo",
      STUB_RESTIC_LOG: join(root, "restic.log"),
      STUB_CAPTURE_DIR: capture,
    };
    try {
      db.run("CREATE TABLE attachments (id TEXT PRIMARY KEY, sha256 TEXT)");
      db.run("INSERT INTO attachments VALUES (?, ?)", [
        id,
        createHash("sha256").update("payload").digest("hex"),
      ]);
      const result = await runBackup(env);
      expect([result.code, result.stderr]).toEqual([0, ""]);
      const staged = join(capture, "staged", "sqlite", "overseer.sqlite.attachments");
      expect(readdirSync(staged)).toEqual([id]);
      expect(readFileSync(join(staged, id), "utf8")).toBe("payload");
      expect(readFileSync(join(capture, "staged", "files", settings), "utf8")).toBe("fixture");
      expect(readFileSync(join(capture, "staged", "files", checks, "check.json"), "utf8")).toBe(
        "{}",
      );
      expect(readFileSync(join(capture, "staged", "files", recordings, "call.mp3"), "utf8")).toBe(
        "both voices",
      );
      expect((await runBackup({ ...env, BACKUP_FILES: join(root, "missing") })).code).not.toBe(0);
      writeFileSync(join(spool, id), "corrupted");
      expect((await runBackup(env)).stderr).toContain("Attachment integrity check failed");
      expect(parseCalls(env.STUB_RESTIC_LOG)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("rejects group/world-readable password files and cleans staging on failure", async () => {
    const root = tempDir();
    const stagingParent = join(root, "tmp");
    mkdirSync(stagingParent);
    const bin = join(root, "bin");
    mkdirSync(bin);
    executable(join(bin, "restic"), resticStub);
    const logPath = join(root, "restic.log");
    const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", "row");
    try {
      const insecurePassword = join(root, "insecure-password");
      writeFileSync(insecurePassword, "secret\n", { mode: 0o644 });
      chmodSync(insecurePassword, 0o644);
      const rejected = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: dbPath,
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_PASSWORD_FILE: insecurePassword,
        STUB_RESTIC_LOG: logPath,
      });
      expect(rejected.code).not.toBe(0);
      expect(rejected.stderr).toContain("must not be group- or world-accessible");
      expect(parseCalls(logPath)).toEqual([]);

      const emptyTags = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: dbPath,
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_TAGS: "",
        STUB_RESTIC_LOG: logPath,
      });
      expect(emptyTags.code).not.toBe(0);
      expect(emptyTags.stderr).toContain("RESTIC_TAGS must contain at least one tag");
      expect(parseCalls(logPath)).toEqual([]);
      expect(readdirSync(stagingParent)).toEqual([]);

      const securePassword = join(root, "secure-password");
      writeFileSync(securePassword, "secret\n", { mode: 0o600 });
      chmodSync(securePassword, 0o600);
      const failed = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: dbPath,
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_PASSWORD_FILE: securePassword,
        STUB_RESTIC_LOG: logPath,
        STUB_RESTIC_FAIL: "1",
      });
      expect(failed.code).not.toBe(0);
      expect(parseCalls(logPath)).toHaveLength(1);
      expect(readdirSync(stagingParent)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("supports Python and Bun SQLite snapshot fallbacks", async () => {
    for (const impl of ["python3", "bun"] as const) {
      if (impl === "python3" && !Bun.which("python3")) continue;
      const root = tempDir();
      const stagingParent = join(root, "tmp");
      mkdirSync(stagingParent);
      const captureDir = join(root, "capture");
      const bin = join(root, "bin");
      mkdirSync(bin);
      executable(join(bin, "restic"), resticStub);
      const bunLink = join(bin, "bun");
      if (!existsSync(bunLink)) symlinkSync(process.execPath, bunLink);
      const logPath = join(root, "restic.log");
      const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", `${impl}-row`);
      try {
        const result = await runBackup(
          {
            PATH: `${bin}:${process.env.PATH}`,
            TMPDIR: stagingParent,
            OVERSEER_SQLITE_DBS: dbPath,
            VESPER_BACKUP_SQLITE_IMPL: impl,
            RESTIC_REPOSITORY: "local:/tmp/unused-repo",
            RESTIC_HOST: "vesper-test",
            RESTIC_TAGS: "overseer,vesper",
            STUB_RESTIC_LOG: logPath,
            STUB_CAPTURE_DIR: captureDir,
          },
          ["--dry-run"],
        );
        expect({ impl, code: result.code, stderr: result.stderr }).toEqual({
          impl,
          code: 0,
          stderr: "",
        });
        const captured = readValues(join(captureDir, "staged", "sqlite", "overseer.sqlite"));
        expect(captured.integrity).toEqual([{ integrity_check: "ok" }]);
        expect(captured.values).toEqual([{ value: `${impl}-row` }]);
        expect(readdirSync(stagingParent)).toEqual([]);
      } finally {
        db.close();
      }
    }
  });

  test("stages Hindsight Postgres dumps from a container or direct pg_dump URL", async () => {
    const root = tempDir();
    const stagingParent = join(root, "tmp");
    mkdirSync(stagingParent);
    const captureDir = join(root, "capture");
    const bin = join(root, "bin");
    mkdirSync(bin);
    executable(join(bin, "restic"), resticStub);
    const resticLog = join(root, "restic.log");
    const dockerLog = join(root, "docker.log");
    executable(
      join(bin, "docker"),
      `#!/usr/bin/env bash
set -euo pipefail
printf 'CALL\\n' >> "$STUB_DOCKER_LOG"
for arg in "$@"; do printf 'ARG:%s\\n' "$arg" >> "$STUB_DOCKER_LOG"; done
for arg in "$@"; do
  if [[ "$arg" == "pg_dump" ]]; then
    printf '%s\\n' '-- postgres container dump' 'CREATE TABLE hindsight(id int);'
    exit 0
  fi
done
exit 0
`,
    );
    const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", "row");
    try {
      const result = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: dbPath,
        HINDSIGHT_PG_CONTAINER: "vesper-collective-v2-postgres",
        HINDSIGHT_PG_USER: "postgres",
        HINDSIGHT_PG_DB: "hindsight",
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_HOST: "vesper-test",
        RESTIC_TAGS: "overseer,vesper",
        STUB_RESTIC_LOG: resticLog,
        STUB_CAPTURE_DIR: captureDir,
        STUB_DOCKER_LOG: dockerLog,
      });
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      const dockerCalls = parseCalls(dockerLog);
      const pgDumpCall = dockerCalls.find((call) => call.includes("pg_dump"));
      expect(pgDumpCall).toEqual([
        "exec",
        "vesper-collective-v2-postgres",
        "pg_dump",
        "-U",
        "postgres",
        "-d",
        "hindsight",
      ]);
      const meta = stagedMeta(captureDir);
      expect(meta.files.get("hindsight-pg.sql")).toBe("600");
      expect(readFileSync(join(captureDir, "staged", "hindsight-pg.sql"), "utf8")).toContain(
        "CREATE TABLE hindsight(id int);",
      );
      expect(readdirSync(stagingParent)).toEqual([]);

      const pgLog = join(root, "pg-dump.log");
      executable(
        join(bin, "pg_dump"),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$1" > "$STUB_PG_LOG"
printf '%s\\n' '-- direct postgres dump' 'CREATE TABLE hindsight(id int);'
`,
      );
      const directCapture = join(root, "direct-capture");
      const directLog = join(root, "direct-restic.log");
      const url = "postgresql://bex:super-secret@127.0.0.1:5432/hindsight";
      const direct = await runBackup({
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: stagingParent,
        OVERSEER_SQLITE_DBS: dbPath,
        HINDSIGHT_PG_URL: url,
        RESTIC_REPOSITORY: "local:/tmp/unused-repo",
        RESTIC_HOST: "vesper-test",
        RESTIC_TAGS: "overseer,vesper",
        STUB_RESTIC_LOG: directLog,
        STUB_CAPTURE_DIR: directCapture,
        STUB_PG_LOG: pgLog,
      });
      expect({ code: direct.code, stderr: direct.stderr }).toEqual({ code: 0, stderr: "" });
      expect(direct.stdout + direct.stderr).not.toContain(url);
      expect(readFileSync(pgLog, "utf8").trim()).toBe(url);
      expect(readFileSync(join(directCapture, "staged", "hindsight-pg.sql"), "utf8")).toContain(
        "-- direct postgres dump",
      );
      expect(stagedMeta(directCapture).files.get("hindsight-pg.sql")).toBe("600");
      expect(readdirSync(stagingParent)).toEqual([]);
    } finally {
      db.close();
    }
  });

  const resticPath = Bun.which("restic");
  test.skipIf(!resticPath)(
    "backs up to a real local restic repository and prunes only matching snapshots",
    async () => {
      const root = tempDir();
      const stagingParent = join(root, "tmp");
      mkdirSync(stagingParent);
      const passwordFile = join(root, "restic-password");
      writeFileSync(passwordFile, "test-password\n", { mode: 0o600 });
      chmodSync(passwordFile, 0o600);
      const repo = join(root, "repo");
      const repoEnv = { HOME: root, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD_FILE: passwordFile };

      const init = Bun.spawn([resticPath!, "init"], {
        env: { PATH: process.env.PATH ?? "", ...repoEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await init.exited).toBe(0);

      // Unrelated snapshot in the shared repository must survive scoped forget --prune.
      const unrelated = join(root, "unrelated.txt");
      writeFileSync(unrelated, "keep me\n");
      const other = Bun.spawn(
        [resticPath!, "backup", "--host", "other-host", "--tag", "other-app", unrelated],
        { env: { PATH: process.env.PATH ?? "", ...repoEnv }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await other.exited).toBe(0);

      const { path: dbPath, db } = walDatabase(root, "overseer.sqlite", "real-row");
      try {
        const result = await runBackup({
          TMPDIR: stagingParent,
          OVERSEER_SQLITE_DBS: dbPath,
          RESTIC_REPOSITORY: repo,
          RESTIC_PASSWORD_FILE: passwordFile,
          RESTIC_HOST: "vesper-test",
          RESTIC_TAGS: "overseer,vesper",
        });
        expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });

        const snapshots = Bun.spawn([resticPath!, "snapshots", "--json"], {
          env: { PATH: process.env.PATH ?? "", ...repoEnv },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [snapshotsOut, snapshotsCode] = await Promise.all([
          new Response(snapshots.stdout).text(),
          snapshots.exited,
        ]);
        expect(snapshotsCode).toBe(0);
        const allSnapshots = JSON.parse(snapshotsOut) as {
          hostname: string;
          tags: string[] | null;
        }[];
        expect(allSnapshots.some((s) => s.hostname === "vesper-test")).toBe(true);
        expect(allSnapshots.some((s) => s.hostname === "other-host")).toBe(true);
        expect(readdirSync(stagingParent)).toEqual([]);
      } finally {
        db.close();
      }
    },
  );
});
