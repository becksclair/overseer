#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_NAME="vesper-backup"
STAGE_DIR=""
DRY_RUN=0

log() {
	printf '[%s] %s\n' "$SCRIPT_NAME" "$*"
}

die() {
	printf '[%s] ERROR: %s\n' "$SCRIPT_NAME" "$*" >&2
	exit 1
}

usage() {
	cat <<'EOF'
Usage: vesper-backup.sh [--dry-run]

Stages consistent SQLite snapshots with PRAGMA integrity_check,
optional Hindsight Postgres dumps, then backs them up to Restic under --host
and --tag filters and prunes only snapshots matching those filters.
EOF
}

cleanup() {
	if [[ -n "${STAGE_DIR:-}" && -d "$STAGE_DIR" ]]; then
		rm -rf -- "$STAGE_DIR"
	fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

while [[ $# -gt 0 ]]; do
	case "$1" in
	--dry-run)
		DRY_RUN=1
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		die "Unknown argument: $1"
		;;
	esac
done

if [[ -n "${BACKUP_PROFILE:-}" ]]; then
	case "$BACKUP_PROFILE" in
	svartal|vesper) ;;
	*) die "Unknown backup profile" ;;
	esac
	set -a
	# shellcheck source=/dev/null
	source "$(dirname "$0")/$BACKUP_PROFILE.env"
	set +a
fi

RESTIC_HOST="${RESTIC_HOST:-$(hostname)}"
RESTIC_TAGS="${RESTIC_TAGS-overseer,vesper}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
KEEP_MONTHLY="${KEEP_MONTHLY:-6}"

for retention in "$KEEP_DAILY" "$KEEP_WEEKLY" "$KEEP_MONTHLY"; do
	[[ "$retention" =~ ^[0-9]+$ ]] || die "Retention values must be non-negative integers"
done

RESTIC_ENABLED=1
if [[ "$DRY_RUN" -eq 1 && -z "${RESTIC_REPOSITORY:-}" ]]; then
	RESTIC_ENABLED=0
fi

validate_repository() {
	local repo="$1"
	[[ -n "${repo//[[:space:]]/}" ]] || die "RESTIC_REPOSITORY is empty"
	[[ "$repo" != *$'\n'* && "$repo" != *$'\r'* ]] || die "RESTIC_REPOSITORY contains a newline"
	[[ "$repo" != -* ]] || die "RESTIC_REPOSITORY must not start with '-'"
	[[ "${#repo}" -le 1024 ]] || die "RESTIC_REPOSITORY is too long"
}

validate_password_file() {
	local file="$1"
	[[ -e "$file" ]] || die "RESTIC_PASSWORD_FILE does not exist: $file"
	[[ ! -L "$file" ]] || die "RESTIC_PASSWORD_FILE must not be a symlink: $file"
	[[ -f "$file" && -r "$file" ]] || die "RESTIC_PASSWORD_FILE must be a readable regular file: $file"
	local mode owner uid
	if [[ "$(uname)" == Darwin ]]; then
		mode="$(stat -f '%Lp' "$file")"
		owner="$(stat -f '%u' "$file")"
	else
		mode="$(stat -c '%a' "$file")"
		owner="$(stat -c '%u' "$file")"
	fi
	[[ "$mode" =~ ^[0-7]{1,4}$ && "$mode" == *00 ]] ||
		die "RESTIC_PASSWORD_FILE must not be group- or world-accessible (mode $mode; use chmod 600)"
	uid="$(id -u)"
	if [[ -n "$owner" && "$owner" != "$uid" ]]; then
		die "RESTIC_PASSWORD_FILE must be owned by the current user"
	fi
}

if [[ -n "${RESTIC_REPOSITORY:-}" ]]; then
	validate_repository "$RESTIC_REPOSITORY"
elif [[ "$DRY_RUN" -eq 0 ]]; then
	die "RESTIC_REPOSITORY is required unless --dry-run is used"
fi

if [[ -n "${RESTIC_PASSWORD_FILE:-}" && "$RESTIC_ENABLED" -eq 1 ]]; then
	validate_password_file "$RESTIC_PASSWORD_FILE"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
	command -v restic >/dev/null 2>&1 || die "restic is not installed"
fi

SQLITE_INPUTS=()
add_sqlite_list() {
	local raw="$1"
	local normalized item trimmed existing seen
	local items=()
	normalized="$(printf '%s' "$raw" | tr '\n' ':')"
	IFS=':' read -r -a items <<<"$normalized"
	for item in "${items[@]}"; do
		trimmed="$(printf '%s' "$item" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
		if [[ -n "$trimmed" ]]; then
			seen=0
			if [[ ${#SQLITE_INPUTS[@]} -gt 0 ]]; then
				for existing in "${SQLITE_INPUTS[@]}"; do
					if [[ "$existing" == "$trimmed" ]]; then
						seen=1
						break
					fi
				done
			fi
			if [[ "$seen" -eq 0 ]]; then
				SQLITE_INPUTS+=("$trimmed")
			fi
		fi
	done
}

add_sqlite_list "${OVERSEER_SQLITE_DBS-/srv/vesper/overseer/state/overseer.sqlite}"
if [[ -n "${HINDSIGHT_SQLITE_DB:-}" ]]; then
	add_sqlite_list "$HINDSIGHT_SQLITE_DB"
fi

SQLITE_IMPL="${VESPER_BACKUP_SQLITE_IMPL:-auto}"
case "$SQLITE_IMPL" in
auto)
	if command -v sqlite3 >/dev/null 2>&1; then
		SQLITE_IMPL=sqlite3
	elif command -v python3 >/dev/null 2>&1; then
		SQLITE_IMPL=python3
	elif command -v bun >/dev/null 2>&1; then
		SQLITE_IMPL=bun
	else
		die "No SQLite snapshot backend found (need sqlite3, python3, or bun)"
	fi
	;;
sqlite3)
	command -v sqlite3 >/dev/null 2>&1 || die "sqlite3 is not installed"
	;;
python3)
	command -v python3 >/dev/null 2>&1 || die "python3 is not installed"
	;;
bun)
	command -v bun >/dev/null 2>&1 || die "bun is not installed"
	;;
*)
	die "Invalid VESPER_BACKUP_SQLITE_IMPL: $SQLITE_IMPL"
	;;
esac

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vesper-backup.XXXXXX")"
chmod 700 "$STAGE_DIR"
SQLITE_STAGE_DIR="$STAGE_DIR/sqlite"
mkdir -p "$SQLITE_STAGE_DIR"
chmod 700 "$SQLITE_STAGE_DIR"

stage_sqlite_db() {
	local src="$1"
	[[ -e "$src" ]] || die "SQLite database not found: $src"
	[[ -f "$src" ]] || die "SQLite database is not a regular file: $src"

	local base dest counter escaped_dest check
	base="$(basename "$src")"
	if [[ -z "$base" || "$base" == "." || "$base" == ".." || "$base" == "/" ]]; then
		base="database.sqlite"
	fi
	dest="$SQLITE_STAGE_DIR/$base"
	counter=1
	while [[ -e "$dest" ]]; do
		counter=$((counter + 1))
		dest="$SQLITE_STAGE_DIR/${base}.${counter}"
	done

	case "$SQLITE_IMPL" in
	sqlite3)
		escaped_dest="$(printf '%s' "$dest" | sed "s/'/''/g")"
		sqlite3 -readonly -cmd '.timeout 30000' "$src" ".backup '$escaped_dest'" >/dev/null ||
			die "SQLite backup failed for $src"
		sqlite3 "$dest" "PRAGMA journal_mode=DELETE" >/dev/null
		check="$(sqlite3 "$dest" "PRAGMA integrity_check;")" ||
			die "SQLite integrity_check could not run for $src"
		[[ "$check" == "ok" ]] || die "SQLite integrity_check failed for $src: $check"
		;;
	python3)
		python3 - "$src" "$dest" <<'PY' || die "SQLite snapshot or integrity_check failed for $src"
import sqlite3
import sys

src, dest = sys.argv[1], sys.argv[2]
from pathlib import Path
source = sqlite3.connect(Path(src).resolve().as_uri() + "?mode=ro", uri=True, timeout=30.0)
try:
    target = sqlite3.connect(dest)
    try:
        source.backup(target)
        target.execute("PRAGMA journal_mode=DELETE")
    finally:
        target.close()
finally:
    source.close()

check = sqlite3.connect(dest, timeout=30.0)
try:
    rows = check.execute("PRAGMA integrity_check").fetchall()
finally:
    check.close()
if rows != [("ok",)]:
    print(f"integrity_check failed for {src}: {rows}", file=sys.stderr)
    sys.exit(1)
PY
		;;
	bun)
		bun -e '
import { Database } from "bun:sqlite";
const [src, dest] = process.argv.slice(1);
let source;
try {
  source = new Database(src, { readonly: true });
  source.run("PRAGMA busy_timeout = 30000");
  source.run("VACUUM INTO ?", [dest]);
} finally {
  source?.close();
}
const check = new Database(dest);
try {
  const rows = check.query("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
    console.error("integrity_check failed for", src, JSON.stringify(rows));
    process.exit(1);
  }
} finally {
  check.close();
}
' "$src" "$dest" || die "SQLite snapshot or integrity_check failed for $src"
		;;
	esac
	chmod 600 "$dest"
	log "Staged consistent SQLite snapshot: $src"
}

if [[ ${#SQLITE_INPUTS[@]} -gt 0 ]]; then
	for db_path in "${SQLITE_INPUTS[@]}"; do
		stage_sqlite_db "$db_path"
	done
fi

stage_hindsight_postgres() {
	local dest="$STAGE_DIR/hindsight-pg.sql"
	if [[ -n "${HINDSIGHT_PG_CONTAINER:-}" ]]; then
		[[ "$HINDSIGHT_PG_CONTAINER" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] ||
			die "Invalid HINDSIGHT_PG_CONTAINER"
		local pg_cmd
		pg_cmd=(pg_dump)
		if [[ -n "${HINDSIGHT_PG_USER:-}" ]]; then
			[[ "$HINDSIGHT_PG_USER" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] ||
				die "Invalid HINDSIGHT_PG_USER"
			pg_cmd+=(-U "$HINDSIGHT_PG_USER")
		fi
		if [[ -n "${HINDSIGHT_PG_DB:-}" ]]; then
			[[ "$HINDSIGHT_PG_DB" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] ||
				die "Invalid HINDSIGHT_PG_DB"
			pg_cmd+=(-d "$HINDSIGHT_PG_DB")
		fi

		local docker_cmd
		docker_cmd=()
		if command -v docker >/dev/null 2>&1 &&
			docker exec "$HINDSIGHT_PG_CONTAINER" true >/dev/null 2>&1; then
			docker_cmd=(docker)
		elif command -v sudo >/dev/null 2>&1 &&
			sudo -n docker exec "$HINDSIGHT_PG_CONTAINER" true >/dev/null 2>&1; then
			docker_cmd=(sudo -n docker)
		else
			die "Cannot access docker container \"$HINDSIGHT_PG_CONTAINER\" (need docker access or passwordless sudo)"
		fi
		"${docker_cmd[@]}" exec "$HINDSIGHT_PG_CONTAINER" "${pg_cmd[@]}" >"$dest" ||
			die "pg_dump failed in container $HINDSIGHT_PG_CONTAINER"
		chmod 600 "$dest"
		log "Staged Hindsight Postgres dump from container $HINDSIGHT_PG_CONTAINER"
	elif [[ -n "${HINDSIGHT_PG_URL:-}" ]]; then
		command -v pg_dump >/dev/null 2>&1 || die "pg_dump is required for HINDSIGHT_PG_URL"
		pg_dump "$HINDSIGHT_PG_URL" >"$dest" || die "pg_dump failed for HINDSIGHT_PG_URL"
		chmod 600 "$dest"
		log "Staged Hindsight Postgres dump from HINDSIGHT_PG_URL"
	fi
}
stage_hindsight_postgres

if [[ ${#SQLITE_INPUTS[@]} -eq 0 && ! -s "$STAGE_DIR/hindsight-pg.sql" ]]; then
	die "No database staged"
fi

if [[ -n "${OVERSEER_ATTACHMENTS:-}" ]]; then
	python3 - "$SQLITE_STAGE_DIR/overseer.sqlite" "$OVERSEER_ATTACHMENTS" <<'PY'
import hashlib
from pathlib import Path
import sqlite3
import sys
import uuid

ledger, spool = map(Path, sys.argv[1:])
target = ledger.with_name(ledger.name + ".attachments")
target.mkdir(mode=0o700)
with sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True) as db:
    for name, digest in db.execute("SELECT id, sha256 FROM attachments"):
        if str(uuid.UUID(name)) != name or (spool / name).is_symlink():
            sys.exit("Invalid attachment")
        data = (spool / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            sys.exit("Attachment integrity check failed")
        (target / name).write_bytes(data)
PY
fi

stage_files() {
	[[ -n "$1" ]] || return 0
	local file
	while IFS= read -r file; do
		[[ "$file" == /* && "$file/" != */../* ]] || die "Expected an absolute file path"
		if [[ "$2" == optional && ! -e "$file" && ! -L "$file" ]]; then
			log "Optional path absent: $file"
			continue
		fi
		mkdir -p "$STAGE_DIR/files$(dirname "$file")"
		cp -RP "$file" "$STAGE_DIR/files$file"
	done <<<"$1"
}
stage_files "${BACKUP_FILES:-}" required
stage_files "${OPTIONAL_FILES:-}" optional

RESTIC_TAG_ARGS=()
RESTIC_FORGET_TAGS=()
if [[ -n "${RESTIC_TAGS//[[:space:]]/}" ]]; then
	normalized_tags="$(printf '%s' "$RESTIC_TAGS" | tr ',' '\n')"
	while IFS= read -r tag_line || [[ -n "$tag_line" ]]; do
		tag_trimmed="$(printf '%s' "$tag_line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
		if [[ -n "$tag_trimmed" ]]; then
			[[ "$tag_trimmed" != -* ]] || die "Invalid RESTIC_TAGS entry: $tag_trimmed"
			RESTIC_TAG_ARGS+=(--tag "$tag_trimmed")
			RESTIC_FORGET_TAGS+=("$tag_trimmed")
		fi
	done <<<"$normalized_tags"
fi

RESTIC_FORGET_TAG_CSV=""
if [[ ${#RESTIC_FORGET_TAGS[@]} -gt 0 ]]; then
	local_ifs="$IFS"
	IFS=','
	RESTIC_FORGET_TAG_CSV="${RESTIC_FORGET_TAGS[*]}"
	IFS="$local_ifs"
elif [[ "$DRY_RUN" -eq 0 ]]; then
	die "RESTIC_TAGS must contain at least one tag to scope restic forget --prune safely"
fi

run_restic() {
	if [[ -n "${BACKUP_PROFILE:-}" ]]; then
		restic -o 'sftp.args=-oBatchMode=yes -oConnectTimeout=20 -oServerAliveInterval=30 -oServerAliveCountMax=3' "$@"
	else
		restic "$@"
	fi
}

log "Staging directory ready: $STAGE_DIR (mode 700)"

if [[ "$DRY_RUN" -eq 0 ]]; then
	if [[ -n "${BACKUP_PROFILE:-}" ]]; then
		run_restic unlock
	fi
	backup_cmd=(backup --host "$RESTIC_HOST")
	if [[ ${#RESTIC_TAG_ARGS[@]} -gt 0 ]]; then
		backup_cmd+=("${RESTIC_TAG_ARGS[@]}")
	fi
	backup_cmd+=(.)
	log "Running (in $STAGE_DIR): restic ${backup_cmd[*]}"
	(cd "$STAGE_DIR" && run_restic "${backup_cmd[@]}")

	forget_cmd=(
		forget
		--prune
		--group-by "host,tags"
		--keep-daily "$KEEP_DAILY"
		--keep-weekly "$KEEP_WEEKLY"
		--keep-monthly "$KEEP_MONTHLY"
		--host "$RESTIC_HOST"
	)
	if [[ -n "$RESTIC_FORGET_TAG_CSV" ]]; then
		forget_cmd+=(--tag "$RESTIC_FORGET_TAG_CSV")
	fi
	log "Running: restic ${forget_cmd[*]}"
	run_restic "${forget_cmd[@]}"
	log "Backup complete"
else
	dry_backup_cmd=(backup --dry-run --host "$RESTIC_HOST")
	if [[ ${#RESTIC_TAG_ARGS[@]} -gt 0 ]]; then
		dry_backup_cmd+=("${RESTIC_TAG_ARGS[@]}")
	fi
	dry_backup_cmd+=(.)
	if [[ -z "${RESTIC_REPOSITORY:-}" ]]; then
		log "RESTIC_REPOSITORY is not configured; would run (in $STAGE_DIR): restic ${dry_backup_cmd[*]}"
	elif command -v restic >/dev/null 2>&1; then
		log "Running (in $STAGE_DIR): restic ${dry_backup_cmd[*]}"
		(cd "$STAGE_DIR" && run_restic "${dry_backup_cmd[@]}")
	else
		log "restic is not installed; would run (in $STAGE_DIR): restic ${dry_backup_cmd[*]}"
	fi
	log "Dry run: skipping restic forget --prune"
	log "Dry run complete"
fi
