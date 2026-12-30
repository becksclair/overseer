# Nightly Overseer backups

| Source  | Local time | Encrypted Restic repository                     | Password in the Agents vault |
| ------- | ---------- | ----------------------------------------------- | ---------------------------- |
| Svartal | 03:15      | Vesper, `/home/bex/overseer-svartal.restic`     | Overseer Restic Svartal      |
| Vesper  | 03:30      | Asgard, `/var/lib/overseer-store/vesper.restic` | Overseer Restic Vesper       |

Keep 14 daily, 8 weekly and 6 monthly snapshots per host and tag group. These are dedicated repositories. Leave earlier migration copies and other backup jobs in place. At initial size, even 28 uncompressed full copies would take about 0.6 GiB and 13.3 GiB respectively, before overhead and growth. Allow extra room for pruning and restore drills.

## Recovery sets

- [Svartal](svartal.env) snapshots the production ledger in `~/Library/Application Support/Overseer` and the two learning databases in `~/.overseer/operator/.overseer-learning`. The ledger contains sessions, settings, reminders, routines, pairing and plugin records. Only committed attachment IDs from that snapshot are copied and checked against their SHA-256. A restored ledger needs a fresh spool marker. Include the `phone-recordings` folder beside the ledger, the phone passphrase pair, camera enrollment, plugin state, installed plugins, operator skills and media, daemon and bridge settings, T3 client, 1Password configuration and service token, and Firebase sender credentials.
- [Vesper](vesper.env) snapshots Hindsight's `collective_v2` database in `vesper-collective-v2-postgres` and `/srv/vesper/collective-v2/live/state/grants.db`. The shared database is one recovery unit including all banks, documents, vectors and peer records. Include the backend environment, gateway and peer configuration, keys and tokens. The service mounts `live` read-only under `/run/overseer-collective` and reads `backend.env` via a systemd credential. The release mirror holds application builds.
- SQLite opens read-only, snapshots committed WAL data and checks integrity. PostgreSQL uses a consistent logical dump. Each database has its own snapshot time. Configuration files are copied separately. Missing required files fail the job. Cleared settings and absent optional paths are logged and skipped. Learned-skill revisions and archived skills are included when present. Protect restored data as live credentials.
- Excludes dev ledgers, caches, models, logs, transient control tokens, OS keychains, external vaults and other services. Reinstall software and provision external dependencies such as Fireworks credentials, T3 and the notes vault separately. Some OAuth sessions may need reauthorization. These are online copies on separate machines, without immutability or off-site guarantees.

Working signing keys stay on Svartal. Nightly backups exclude `~/.config/overseer/releases/`, `~/.overseer/release.env` and the Overseer Release Signing keychain. For the separate recovery copy, find the three `Overseer Release Recovery` documents in the owner’s private 1Password vault, restore them on the replacement release Mac and [verify the signers before publishing](../../../docs/vesper-updates.md#recover-release-signing). Reconfigure the release environment separately.

## Install and monitor

Use Bash, Python 3.9+, Restic and OpenSSH on the source hosts. On Svartal install Restic with Homebrew. Verify noninteractive SSH to `vesper` and `asgard` under the login account. Vesper uses the existing Docker group. Asgard needs only SFTP for storage.

Provision empty private destinations once. Svartal uses its existing Vesper SSH alias. On Vesper configure SSH alias `overseer-asgard` with Asgard's private address, pinned host key, batch mode, user `overseer-store` and a dedicated identity. That account has a root-owned home and authorized keys file, a writable mode-0700 repository and a key restricted to Vesper with `from="…",restrict,command="internal-sftp -u 077"`. Verify the host key through the existing trusted Asgard connection. Keep private keys on their source machine.

For a **new** repository only, create its password on the Mac. Replace the profile name for the second item. Store only the matching password on each source, in `~/.config/overseer-backup/password` (0700 directory, 0600 file). Pipe Vesper's value over SSH directly. Never replace an existing password during an upgrade.

```bash
umask 077
op-agent item create --vault Agents --category password --title 'Overseer Restic Svartal' --generate-password=64,letters,digits >/dev/null
mkdir -p ~/.config/overseer-backup
op-agent read 'op://Agents/Overseer Restic Svartal/password' > ~/.config/overseer-backup/password
```

From this directory on each source, run `set -a; source ./svartal.env; set +a` or the equivalent for `vesper.env`, then `restic init` once. For an existing repository verify `restic snapshots` instead. Install outside a running backup.

```bash
# Vesper
d=/srv/vesper/overseer-backup
sudo install -d -m755 "$d"
sudo install -m755 vesper-backup.sh "$d"
sudo install -m644 schedule.py vesper.env "$d"
sudo install -m644 overseer-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now overseer-backup.timer

# Svartal
./install-mac.sh
```

The persistent timer and calendar LaunchAgent check hourly at :30 and :15. They catch up on activation, login or wake and retry failures until a successful run covers the most recent local slot. Each scheduled backup runs `restic unlock` to clear stale locks after an interruption. Never force removal of active locks. Inspect `systemctl list-timers overseer-backup.timer`, `journalctl -u overseer-backup`, `launchctl print gui/$(id -u)/com.heliasar.overseer.backup.svartal` and `~/.config/overseer-backup/svartal.log`.

A separate Svartal LaunchAgent checks both status files hourly at :45. Failed, missing, unreachable or more than 27-hour-old backups trigger macOS Notification Center and a critical Plasma notification on Asgard. Each host checks the recorded scheduler PID so a killed run reports failure. A 40-minute timeout terminates stalled backup jobs before the next retry. The monitor rechecks missing or overdue status after two minutes to allow wake-up and network recovery. Identical alerts repeat after six hours. Check `~/.config/overseer-backup/monitor.log`. Monitoring needs a logged-in Mac and resumes on wake. It checks job completion, so repeat recovery drills to detect storage damage.

## Restore to private scratch

On the source host, load the installed profile as below. After machine loss, recover the matching password with `op-agent read` on a trusted Mac, use the profile from this checkout and reestablish SSH, or open the repository locally on its destination with Restic and the recovered password. Keep plaintext out of logs. Run the following in a fresh Bash subshell and exit it after the drill.

```bash
set -euo pipefail
umask 077
set -a
source ~/.config/overseer-backup/svartal.env  # On Vesper use /srv/vesper/overseer-backup/vesper.env
set +a
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
restic snapshots
restic restore latest --verify --target "$scratch/restore"
r="$scratch/restore"
python3 - "$r/sqlite" <<'PY'
from pathlib import Path
import sqlite3, sys
for path in Path(sys.argv[1]).iterdir():
    if path.is_file():
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        db.close()
        print(path.name, "OK")
PY
```

On Svartal, from the matching Overseer checkout with dependencies installed, open only the disposable copy. This can migrate it and expire attachments.

```bash
test -s "$r/sqlite/overseer.sqlite"
HOME="$scratch" bun -e '
import { Ledger } from "./apps/control/src/ledger.ts"
import { AttachmentStore } from "./apps/control/src/attachments.ts"
const path = process.argv[1], ledger = new Ledger(path)
try {
  console.log(ledger.database.query("select count(*) sessions from sessions").get())
  const spool = new AttachmentStore(path + ".attachments", ledger)
  await spool.sweep()
  await spool.close()
} finally { ledger.close() }' "$r/sqlite/overseer.sqlite"
```

On Vesper use the matching PG18 pgvector image in a disposable, networkless container. Give the vector index rebuild sufficient shared memory. Never pipe this dump into the running service.

```bash
image=$(docker inspect -f '{{.Image}}' vesper-collective-v2-postgres)
cid=$(docker run --rm -d --network none --cpus=2 --shm-size=512m \
  --tmpfs /var/lib/postgresql:rw,size=2g -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_USER=hindsight -e POSTGRES_DB=collective_v2 "$image" \
  -c listen_addresses= -c maintenance_work_mem=128MB -c max_parallel_maintenance_workers=0)
trap 'docker stop "$cid" >/dev/null; rm -rf -- "$scratch"' EXIT
for n in {1..60}; do
  if docker exec "$cid" sh -c 'test "$(cat /proc/1/comm)" = postgres' &&
    docker exec "$cid" pg_isready -U hindsight -d collective_v2; then break; fi
  sleep 1
done
docker exec -i "$cid" psql -X -q -v ON_ERROR_STOP=1 -U hindsight -d collective_v2 < "$r/hindsight-pg.sql" > "$scratch/restore.log" 2>&1
docker exec "$cid" psql -X -U hindsight -d collective_v2 -c 'select count(*) from memory_units'
docker exec "$cid" pg_amcheck --install-missing -U hindsight -d collective_v2
```

For actual recovery restore a fresh copy. Quiesce the relevant writers outside calls and preserve the original directories. Place the ledger, its sibling attachments directory and the `phone-recordings` directory together, move the learning databases to their original directory and map `files/` back to the original absolute paths. Move the `-wal` and `-shm` files of the old databases aside with them. SQLite would apply an old log to the restored file and damage it. Leave old spool markers out as well. On Vesper map `files/run/overseer-collective/` back to `live/`, the grants snapshot to `live/state/` and the credential copy to `/srv/vesper/collective-v2/backend.env`. Restore into a clean database as the Hindsight owner with matching extensions. Verify before switching over. Keep the prior data available for rollback.

Run `bun test scripts/vesper-backup.test.ts` from the repository root and `python3 -B test_schedule.py` from this directory.
