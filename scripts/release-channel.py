"""Manage immutable release directories and the stable symlink on Vesper."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
TAG_RE = re.compile(r"v\d+\.\d+\.\d+")
# Enough for a client that is still downloading, and to compare with. Every tag can be built again.
OLD_RELEASES_KEPT = 2


def digest(path):
    with path.open("rb") as artifact:
        return hashlib.file_digest(artifact, "sha256").hexdigest()


def carry_mac(releases, current, directory, record, registering):
    tag = current.get("macTag", current["tag"])
    arch = current["arch"]
    if not TAG_RE.fullmatch(tag) or arch not in {"arm64", "x64"}:
        raise ValueError("invalid stable Mac release")
    source = releases / tag
    original = json.loads((source / "release.json").read_text())
    feed = f"mac-{arch}.json"
    archive = f"Overseer-{tag[1:]}-mac-{arch}.zip"
    if (
        original["tag"] != tag
        or "macTag" in original
        or original["arch"] != arch
        or original["macRequirement"] != current["macRequirement"]
        or original["files"][feed] != current["files"][feed]
        or digest(source / feed) != original["files"][feed]
        or digest(source / archive) != original["files"][archive]
    ):
        raise ValueError("stable Mac release failed verification")

    if registering:
        record.update(arch=arch, macRequirement=current["macRequirement"], macTag=tag)
        record["files"][feed] = current["files"][feed]
        (directory / feed).write_bytes((source / feed).read_bytes())
        (directory / feed).chmod(0o644)
        (directory / "release.json").write_text(json.dumps(record) + "\n")
    elif record.get("macTag") != tag or record["files"].get(feed) != current["files"][feed]:
        raise ValueError("release does not carry the current stable Mac build")


def verify(directory, record, mac):
    version = record["tag"][1:]
    expected = {f"Overseer-{version}.apk", "android.json", f"mac-{record['arch']}.json"}
    blocks = f"Overseer-{version}.apk.blocks"
    if blocks in record["files"]:
        expected.add(blocks)
        feed = json.loads((directory / "android.json").read_text())
        if feed.get("blocksV1") != record["files"][blocks]:
            raise ValueError("Android block index does not match feed")
    if mac == "without-mac":
        if not record.get("linuxSigner"):
            raise ValueError("--without-mac requires signed Linux artifacts")
    else:
        if "macTag" in record or record["arch"] != mac:
            raise ValueError("different release inputs for Mac")
        expected.add(f"Overseer-{version}-mac-{mac}.zip")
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
    for name, checksum in record["files"].items():
        if digest(directory / name) != checksum:
            raise ValueError(f"checksum mismatch for {name}")


def check_signers(current, candidate):
    if current:
        for key in ("arch", "macRequirement", "androidSigner"):
            if current[key] != candidate[key]:
                raise ValueError(f"release cannot update the installed stable clients: {key} differs")
        if current.get("linuxArch") is not None and candidate.get("linuxArch") != current.get("linuxArch"):
            raise ValueError("release cannot update the installed stable clients: linuxArch differs")
        if current.get("linuxSigner") is not None and candidate.get("linuxSigner") != current.get("linuxSigner"):
            raise ValueError("release cannot update the installed stable clients: linuxSigner differs")


def version_of(tag):
    return tuple(map(int, tag[1:].split(".")))


def prune(releases, record):
    """Delete releases older than stable, except the newest ones and the one with its Mac build."""
    older = [
        path
        for path in releases.iterdir()
        if TAG_RE.fullmatch(path.name) and version_of(path.name) < version_of(record["tag"])
    ]
    older.sort(key=lambda path: version_of(path.name), reverse=True)
    for path in older[OLD_RELEASES_KEPT:]:
        if path.name != record.get("macTag"):
            # The release is live by now. What cannot be deleted is tried again with the next one.
            shutil.rmtree(path, ignore_errors=True)


def publish(root, command, tag, commit, mac, stage=None):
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
            if stable_record["tag"] != current.name:
                raise ValueError("stable release tag does not match its directory")
            if version_of(tag) < version_of(current.name):
                raise ValueError(f"{tag} is older than stable {current.name}")
        elif stable.exists():
            raise ValueError("stable must be a symlink to a release")

        if mac == "without-mac" and not stable_record:
            raise ValueError("--without-mac needs a stable Mac release")
        if command == "inspect" and not target.exists():
            return None

        registering = command == "register" and not target.exists()
        directory = stage if registering else target
        record = json.loads((directory / "release.json").read_text())
        if (record["tag"], record["commit"]) != (tag, commit):
            raise ValueError(f"{tag} already belongs to different release inputs")
        if mac == "without-mac":
            carry_mac(releases, stable_record, directory, record, registering)
        verify(directory, record, mac)
        check_signers(stable_record, record)

        if registering:
            stage.rename(target)
        if command == "activate" and stable.resolve() != target:
            pointer = root / f".stable-{uuid4().hex}"
            pointer.symlink_to(Path("releases") / tag)
            try:
                os.replace(pointer, stable)
            finally:
                pointer.unlink(missing_ok=True)
        if command == "activate":
            prune(releases, record)
        return record


if __name__ == "__main__":
    command, root, tag, commit, mac, *args = sys.argv[1:]
    if command == "stage":
        print(tempfile.mkdtemp(prefix=".upload-", dir=root))
    elif command in {"inspect", "register", "activate"}:
        stage = Path(args[0]) if args else None
        print(json.dumps(publish(Path(root), command, tag, commit, mac, stage)))
    else:
        sys.exit("unknown release command")
