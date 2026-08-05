#!/usr/bin/env python3
"""Prove one installed Overseer Saga artifact without activating the service."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile

FULL_SHA = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
SEMVER = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
PERSONA_FILES = [
    "base/live.md",
    "base/operator.md",
    "base/persona.json",
    "sky/live.md",
    "sky/operator.md",
    "sky/persona.json",
]


class AcceptanceError(RuntimeError):
    pass


def sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def expected_archive_identity(archive: Path) -> tuple[str, str]:
    try:
        with tarfile.open(archive, "r:gz") as bundle:
            binary = bundle.extractfile("overseer/overseerd")
            manifest_file = bundle.extractfile("overseer/artifact.json")
            if binary is None or manifest_file is None:
                raise AcceptanceError("artifact identity members are missing")
            manifest = json.load(manifest_file)
            binary_sha256 = sha256_bytes(binary.read())
    except (OSError, tarfile.TarError, json.JSONDecodeError) as error:
        raise AcceptanceError(f"could not read artifact identity: {error}") from error
    version = manifest.get("version") if isinstance(manifest, dict) else None
    personas_sha256 = (
        manifest.get("persona_package_sha256") if isinstance(manifest, dict) else None
    )
    if not isinstance(version, str) or not SEMVER.fullmatch(version):
        raise AcceptanceError("artifact version is invalid")
    if not isinstance(personas_sha256, str) or not SHA256.fullmatch(personas_sha256):
        raise AcceptanceError("artifact persona digest is invalid")
    return binary_sha256, version


REMOTE_PROBE = r"""
import hashlib, json, os, pathlib, stat, subprocess, sys
version, binary_sha256, unit_sha256, personas_sha256 = sys.argv[1:]
root = pathlib.Path("/opt/saga-services/overseer")
binary = root / "overseerd"
unit = pathlib.Path("/etc/systemd/system/overseer.service")
env = pathlib.Path("/srv/services-state/overseer/overseer.env")
persona_files = ["base/live.md", "base/operator.md", "base/persona.json", "sky/live.md", "sky/operator.md", "sky/persona.json"]

def regular(path, mode, uid, gid):
    metadata = path.lstat()
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode): raise SystemExit(f"unsafe file type: {path}")
    if stat.S_IMODE(metadata.st_mode) != mode or metadata.st_uid != uid or metadata.st_gid != gid: raise SystemExit(f"unsafe file metadata: {path}")
    return metadata

ubuntu = __import__("pwd").getpwnam("ubuntu")
group = __import__("grp").getgrnam("ubuntu")
root_metadata = root.lstat()
if stat.S_ISLNK(root_metadata.st_mode) or not stat.S_ISDIR(root_metadata.st_mode) or stat.S_IMODE(root_metadata.st_mode) != 0o755 or root_metadata.st_uid != 0 or root_metadata.st_gid != group.gr_gid: raise SystemExit("unsafe runtime-tree root metadata")
expected_files = {"overseerd", *(f"personas/{relative}" for relative in persona_files)}
expected_directories = {"personas", "personas/base", "personas/sky"}
actual_files, actual_directories = set(), set()
for path in root.rglob("*"):
    metadata = path.lstat()
    relative = path.relative_to(root).as_posix()
    if stat.S_ISLNK(metadata.st_mode): raise SystemExit(f"unsafe runtime-tree symlink: {relative}")
    if stat.S_ISREG(metadata.st_mode): actual_files.add(relative)
    elif stat.S_ISDIR(metadata.st_mode): actual_directories.add(relative)
    else: raise SystemExit(f"unsafe runtime-tree member type: {relative}")
if actual_files != expected_files or actual_directories != expected_directories: raise SystemExit("installed runtime tree differs from the exact artifact contract")
regular(binary, 0o755, 0, group.gr_gid)
regular(unit, 0o644, 0, 0)
regular(env, 0o600, ubuntu.pw_uid, group.gr_gid)
parent = env.parent.lstat()
if stat.S_IMODE(parent.st_mode) != 0o700 or parent.st_uid != ubuntu.pw_uid or parent.st_gid != group.gr_gid: raise SystemExit("unsafe protected-input parent metadata")
actual_binary = hashlib.sha256(binary.read_bytes()).hexdigest()
if actual_binary != binary_sha256: raise SystemExit("installed binary digest mismatch")
if hashlib.sha256(unit.read_bytes()).hexdigest() != unit_sha256: raise SystemExit("installed unit digest mismatch")
reported = subprocess.run([binary, "--version"], check=True, capture_output=True, text=True, timeout=15).stdout.strip()
if reported != f"overseerd {version}": raise SystemExit("installed version mismatch")
digest = hashlib.sha256()
for relative in persona_files:
    path = root / "personas" / relative
    regular(path, 0o644, 0, group.gr_gid)
    payload = path.read_bytes()
    digest.update(relative.encode()); digest.update(b"\0"); digest.update(payload); digest.update(b"\0")
if digest.hexdigest() != personas_sha256: raise SystemExit("installed persona package digest mismatch")
text = unit.read_text()
required = ["User=ubuntu", "Group=ubuntu", "EnvironmentFile=/srv/services-state/overseer/overseer.env", "ExecStart=/opt/saga-services/overseer/overseerd"]
for directive in required:
    if [line.strip() for line in text.splitlines()].count(directive) != 1: raise SystemExit(f"unit directive mismatch: {directive}")
print(json.dumps({"installed_binary_sha256": actual_binary, "version": version, "unit": "overseer.service", "unit_user": "ubuntu", "unit_group": "ubuntu", "listener": "127.0.0.1:8787", "protected_inputs": [{"path": str(env), "owner": "ubuntu", "group": "ubuntu", "mode": "0600"}], "persona_package_sha256": personas_sha256}, sort_keys=True, separators=(",", ":")))
"""


def accept(
    archive: Path,
    source_commit: str,
    archive_sha256: str,
    saga_repository: Path,
    ssh_target: str,
) -> dict[str, object]:
    if not FULL_SHA.fullmatch(source_commit) or not SHA256.fullmatch(archive_sha256):
        raise AcceptanceError("installed acceptance requires full immutable identities")
    validator = Path(__file__).with_name("validate-saga-artifact.py")
    subprocess.run(
        [sys.executable, validator, archive, source_commit, archive_sha256],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    binary_sha256, version = expected_archive_identity(archive)
    unit = saga_repository / "services/overseer/overseer.service"
    if not unit.is_file():
        raise AcceptanceError("reviewed Saga Ops unit is unavailable")
    unit_sha256 = sha256_bytes(unit.read_bytes())
    with tarfile.open(archive, "r:gz") as bundle:
        manifest_file = bundle.extractfile("overseer/artifact.json")
        if manifest_file is None:
            raise AcceptanceError("artifact manifest is missing")
        manifest = json.load(manifest_file)
    personas_sha256 = manifest["persona_package_sha256"]
    command = (
        f"sudo -n python3 - {version} {binary_sha256} {unit_sha256} {personas_sha256}"
    )
    result = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "--", ssh_target, command],
        input=REMOTE_PROBE,
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    try:
        installed = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise AcceptanceError("installed probe returned invalid JSON") from error
    return {
        "schema_version": "overseer-saga-installed-acceptance/v1",
        "service_id": "overseer",
        "source_commit": source_commit,
        "artifact_sha256": archive_sha256,
        "installed": installed,
        "activation": "activation_controller_unavailable",
        "runtime_health": "not_claimed",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--archive-sha256", required=True)
    parser.add_argument("--saga-repository", type=Path, required=True)
    parser.add_argument("--ssh-target", default="saga")
    args = parser.parse_args()
    try:
        result = accept(
            args.archive,
            args.source_commit,
            args.archive_sha256,
            args.saga_repository,
            args.ssh_target,
        )
    except (AcceptanceError, OSError, subprocess.SubprocessError) as error:
        print(f"installed acceptance failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
