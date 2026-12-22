"""One backup per local night, with hourly catch-up and independent alerts."""
from datetime import datetime, timedelta
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time

MAC = Path.home() / ".config/overseer-backup"
VESPER = Path("/var/lib/overseer-backup")
SCRIPT = Path(__file__).with_name("vesper-backup.sh")


def due(now, minute, last_success):
    slot = now.replace(hour=3, minute=minute, second=0, microsecond=0)
    if slot > now:
        slot -= timedelta(days=1)
    return last_success < slot.timestamp()


def record(path, outcome, last_success):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(f"{outcome} {last_success}\n")
    tmp.replace(path)


def backup(profile, path):
    try:
        last = int(path.read_text().split()[1])
    except (OSError, ValueError, IndexError):
        last = 0
    if not due(datetime.now(), 15 if profile == "svartal" else 30, last):
        return
    record(path, "running", last)
    try:
        subprocess.run([SCRIPT], env={**os.environ, "BACKUP_PROFILE": profile}, check=True)
    except (OSError, subprocess.SubprocessError):
        record(path, "failed", last)
        raise
    record(path, "ok", int(time.time()))


def problem(status, now):
    try:
        outcome, stamp = status.split()
        age = now - int(stamp)
    except ValueError:
        return "missing status"
    if outcome == "failed":
        return "failed"
    if outcome not in ("ok", "running") or age < -300 or age > 27 * 3600:
        return "overdue or invalid status"
    return None


def issues_now():
    try:
        local = (MAC / "status").read_text()
    except OSError:
        local = ""
    try:
        remote = subprocess.check_output(
            ["ssh", "-oBatchMode=yes", "-oConnectTimeout=15", "vesper", "cat", str(VESPER / "status")],
            text=True, timeout=30,
        )
    except (OSError, subprocess.SubprocessError):
        remote = ""
    now = int(time.time())
    issues = []
    for host, status in (("Svartal", local), ("Vesper", remote)):
        issue = problem(status, now)
        if issue:
            issues.append((host, issue))
    return issues


def monitor(title="Overseer backup"):
    issues = issues_now()
    if issues and not any(issue == "failed" for _, issue in issues):
        time.sleep(120)
        issues = issues_now()
    now = int(time.time())
    sent = MAC / "alert"
    if not issues:
        sent.unlink(missing_ok=True)
        return
    message = ". ".join(f"{host} {issue}" for host, issue in issues)
    if sent.exists() and sent.read_text() == message and now - sent.stat().st_mtime < 21600:
        return
    commands = [
        ["osascript", "-e",
         f'display notification "{message}" with title "{title}" sound name "Basso"'],
        ["ssh", "-oBatchMode=yes", "-oConnectTimeout=15", "asgard",
         shlex.join(["notify-send", "--print-id", "--urgency=critical", title, message])],
    ]
    delivered = False
    for command in commands:
        try:
            subprocess.run(command, check=True, timeout=30)
            delivered = True
        except (OSError, subprocess.SubprocessError) as error:
            print(error, file=sys.stderr)
    if not delivered:
        sys.exit("Could not deliver backup alert")
    sent.write_text(message)


if __name__ == "__main__":
    os.umask(0o077)
    action = sys.argv[1]
    if action == "monitor":
        monitor()
    else:
        backup(action, {"svartal": MAC, "vesper": VESPER}[action] / "status")
