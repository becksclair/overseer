# Vesper backend backups

This directory contains the hardened systemd service, timer, and script that back up Overseer's
SQLite ledger and Hindsight data to an encrypted Restic repository. It supports SQLite-backed
Hindsight (`HINDSIGHT_SQLITE_DB`) and Postgres-backed Hindsight (`HINDSIGHT_PG_CONTAINER` or
`HINDSIGHT_PG_URL`).

## What it does

1. Creates an owner-only (`0700`) temporary staging directory with `trap cleanup EXIT`, so staging
   is removed on success, failure, interrupt, or termination.
2. Snapshots each SQLite database with `VACUUM INTO` into the staging directory (never a raw file
   copy, so WAL-mode databases are consistent) and verifies the staged copy with
   `PRAGMA integrity_check`. It uses `sqlite3` when installed and otherwise falls back to Python's
   stdlib `sqlite3` or `bun:sqlite`.
3. When configured, stages a Hindsight Postgres dump with `pg_dump` from the container or direct
   URL. Staged files are written with owner-only permissions.
4. Validates `RESTIC_REPOSITORY` and rejects a `RESTIC_PASSWORD_FILE` that is group- or
   world-accessible or not owned by the service user.
5. Runs `restic backup` with the configured `--host` and `--tag` filters, then `restic forget
   --prune` with the exact same filters so unrelated snapshots in a shared repository are never
   pruned.

## Installation on Vesper

```sh
sudo install -d -o bex -g bex -m 0700 /srv/vesper/overseer-backup
sudo install -o bex -g bex -m 0700 deploy/vesper/backup/vesper-backup.sh \
  /srv/vesper/overseer-backup/vesper-backup.sh
sudo install -o bex -g bex -m 0600 deploy/vesper/backup/backup.env.example \
  /srv/vesper/overseer-backup/backup.env
sudo install -o root -g root -m 0644 deploy/vesper/backup/overseer-backup.service \
  /etc/systemd/system/overseer-backup.service
sudo install -o root -g root -m 0644 deploy/vesper/backup/overseer-backup.timer \
  /etc/systemd/system/overseer-backup.timer
```

Edit `/srv/vesper/overseer-backup/backup.env` with the real repository and paths, and write the
Restic password to `/srv/vesper/overseer-backup/restic-password` owned by `bex` with mode `0600`:

```sh
sudo chown bex:bex /srv/vesper/overseer-backup/restic-password
sudo chmod 600 /srv/vesper/overseer-backup/restic-password
```

Initialize the repository once if it is new, then enable the timer:

```sh
sudo -u bex env RESTIC_REPOSITORY=... RESTIC_PASSWORD_FILE=/srv/vesper/overseer-backup/restic-password restic init
sudo systemctl daemon-reload
sudo systemctl enable --now overseer-backup.timer
```

## Dry-run check

`--dry-run` still takes real `VACUUM INTO` snapshots and verifies `PRAGMA integrity_check` in the
temporary staging directory, checks permissions, skips mutating forget/prune, runs
`restic backup --dry-run` when a repository and restic are configured (or logs the exact command
when no repository is configured), and deletes staging afterward.

```sh
sudo -u bex bash -c 'set -a; . /srv/vesper/overseer-backup/backup.env; set +a; \
  /srv/vesper/overseer-backup/vesper-backup.sh --dry-run'
```

On a workstation you can check a local SQLite database without a repository:

```sh
OVERSEER_SQLITE_DBS="$PWD/overseer.sqlite" \
  OVERSEER_BACKUP_SQLITE_IMPL=python3 \
  deploy/vesper/backup/vesper-backup.sh --dry-run
```

## Restore and verify

List snapshots scoped to this host and tags:

```sh
RESTIC_PASSWORD_FILE=/srv/vesper/overseer-backup/restic-password \
  restic snapshots --host vesper --tag overseer --tag vesper
```

Restore a snapshot into a fresh directory:

```sh
sudo install -d -o bex -g bex -m 0700 /srv/vesper/restore-test
sudo -u bex env RESTIC_PASSWORD_FILE=/srv/vesper/overseer-backup/restic-password \
  restic restore latest --host vesper --tag overseer --tag vesper --target /srv/vesper/restore-test
```

Verify restored SQLite databases before replacing live files:

```sh
python3 - <<'PY'
import sqlite3
path = "/srv/vesper/restore-test/.../overseer.sqlite"
con = sqlite3.connect(path)
print(con.execute("PRAGMA integrity_check").fetchall())
PY
```

Stop the affected service before swapping a restored ledger or Hindsight database into place, keeping
the previous file until the restored copy has started cleanly.

Restore a Postgres Hindsight dump into a fresh database or the stopped container database:

```sh
psql "$HINDSIGHT_PG_URL" -f /srv/vesper/restore-test/.../hindsight-pg.sql
```
