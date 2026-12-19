"""Manage immutable release directories and the stable symlink on Vesper."""

import fcntl
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def verify(directory, tag, commit, arch):
    record = json.loads((directory / "release.json").read_text())
    if (record["tag"], record["commit"], record["arch"]) != (tag, commit, arch):
        raise ValueError(f"{tag} already belongs to different release inputs")
    version = tag[1:]
    expected = {
        f"Overseer-{version}-mac-{arch}.zip",
        f"Overseer-{version}.apk",
        f"mac-{arch}.json",
        "android.json",
    }
    linux_arch = record.get("linuxArch")
    linux_signer = record.get("linuxSigner")
    if linux_arch is not None:
        if not isinstance(linux_arch, str) or linux_arch not in {"x64", "arm64"}:
            raise ValueError(f"unsupported linuxArch {linux_arch!r}")
        expected.add(f"Overseer-{version}-linux-{linux_arch}.tar.gz")
        expected.add(f"linux-{linux_arch}.json")
        if linux_signer is not None:
            if not isinstance(linux_signer, str) or not SHA256_RE.fullmatch(linux_signer):
                raise ValueError(f"invalid linuxSigner {linux_signer!r}")
            expected.add(f"Overseer-{version}-linux-{linux_arch}.tar.gz.sig")
    elif linux_signer is not None:
        raise ValueError("linuxSigner requires linuxArch")
    if set(record["files"]) != expected:
        raise ValueError("incomplete release")
    for name, digest in record["files"].items():
        with (directory / name).open("rb") as artifact:
            if hashlib.file_digest(artifact, "sha256").hexdigest() != digest:
                raise ValueError(f"checksum mismatch for {name}")
    return record


def check_signers(current, candidate):
    if current:
        for key in ("arch", "macRequirement", "androidSigner"):
            if current[key] != candidate[key]:
                raise ValueError(f"release cannot update the installed stable clients: {key} differs")
        if current.get("linuxArch") is not None and candidate.get("linuxArch") != current.get("linuxArch"):
            raise ValueError("release cannot update the installed stable clients: linuxArch differs")
        if current.get("linuxSigner") is not None and candidate.get("linuxSigner") != current.get("linuxSigner"):
            raise ValueError("release cannot update the installed stable clients: linuxSigner differs")


def publish(root, command, tag, commit, arch, stage=None):
    releases = root / "releases"
    releases.mkdir(exist_ok=True)
    target = releases / tag
    stable = root / "stable"
    with (root / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stable_record = None
        if stable.is_symlink():
            current = stable.resolve(strict=True)
            stable_record = json.loads((current / "release.json").read_text())
            current_version = tuple(map(int, current.name[1:].split(".")))
            if tuple(map(int, tag[1:].split("."))) < current_version:
                raise ValueError(f"{tag} is older than stable {current.name}")
        elif stable.exists():
            raise ValueError("stable must be a symlink to a release")

        if command == "inspect" and not target.exists():
            return None
        if command == "register" and not target.exists():
            record = verify(stage, tag, commit, arch)
            check_signers(stable_record, record)
            stage.rename(target)
            return record
        record = verify(target, tag, commit, arch)
        if command == "activate" and stable.resolve() != target:
            check_signers(stable_record, record)
            pointer = root / f".stable-{uuid4().hex}"
            pointer.symlink_to(Path("releases") / tag)
            try:
                os.replace(pointer, stable)
            finally:
                pointer.unlink(missing_ok=True)
        return record


if __name__ == "__main__":
    command, root, tag, commit, arch, *args = sys.argv[1:]
    if command == "stage":
        print(tempfile.mkdtemp(prefix=".upload-", dir=root))
    elif command in {"inspect", "register", "activate"}:
        stage = Path(args[0]) if args else None
        print(json.dumps(publish(Path(root), command, tag, commit, arch, stage)))
    else:
        sys.exit("unknown release command")
