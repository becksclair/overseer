#!/usr/bin/env python3
"""Validate Overseer's deterministic linux/amd64 Saga daemon artifact."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import selectors
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

SERVICE_ID = "overseer"
PLATFORM = "linux-amd64"
SCHEMA_VERSION = "saga-binary-service-artifact/v1"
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
EXPECTED_MEMBERS = [
    SERVICE_ID,
    f"{SERVICE_ID}/artifact.json",
    f"{SERVICE_ID}/overseerd",
    f"{SERVICE_ID}/personas",
    f"{SERVICE_ID}/personas/base",
    *(f"{SERVICE_ID}/personas/{name}" for name in PERSONA_FILES[:3]),
    f"{SERVICE_ID}/personas/sky",
    *(f"{SERVICE_ID}/personas/{name}" for name in PERSONA_FILES[3:]),
]


class ValidationError(ValueError):
    pass


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_gzip_header(archive: Path) -> None:
    with archive.open("rb") as handle:
        header = handle.read(10)
    if len(header) != 10 or header[:3] != b"\x1f\x8b\x08":
        raise ValidationError("archive is not a gzip stream")
    if header[3] != 0 or struct.unpack("<I", header[4:8])[0] != 0:
        raise ValidationError("gzip header must have no optional fields and mtime=0")


def validate_metadata(member: tarfile.TarInfo) -> None:
    path = PurePosixPath(member.name)
    if path.is_absolute() or ".." in path.parts or "." in path.parts:
        raise ValidationError(f"unsafe member path: {member.name}")
    if member.uid != 0 or member.gid != 0 or member.mtime != 0:
        raise ValidationError(f"non-deterministic metadata on {member.name}")
    if member.uname or member.gname:
        raise ValidationError(f"owner names are not allowed on {member.name}")


def validate_elf_amd64(header: bytes, size: int) -> None:
    if len(header) < 64 or header[:6] != b"\x7fELF\x02\x01":
        raise ValidationError("overseerd must be a little-endian ELF64 executable")
    if header[6] != 1 or struct.unpack("<I", header[20:24])[0] != 1:
        raise ValidationError("overseerd ELF version must be current")
    if struct.unpack("<H", header[16:18])[0] not in (2, 3):
        raise ValidationError(
            "overseerd ELF type must be executable or position-independent"
        )
    if struct.unpack("<H", header[18:20])[0] != 62:
        raise ValidationError("overseerd ELF machine must be x86-64")
    offset = struct.unpack("<Q", header[32:40])[0]
    header_size = struct.unpack("<H", header[52:54])[0]
    entry_size = struct.unpack("<H", header[54:56])[0]
    count = struct.unpack("<H", header[56:58])[0]
    if header_size != 64 or entry_size != 56 or count == 0 or offset < header_size:
        raise ValidationError("overseerd ELF program-header table is incomplete")
    if offset + entry_size * count > size:
        raise ValidationError(
            "overseerd ELF program-header table exceeds the executable"
        )


def persona_digest(bundle: tarfile.TarFile, by_name: dict[str, tarfile.TarInfo]) -> str:
    digest = hashlib.sha256()
    for relative in PERSONA_FILES:
        member = by_name[f"{SERVICE_ID}/personas/{relative}"]
        handle = bundle.extractfile(member)
        if handle is None:
            raise ValidationError(f"persona file cannot be read: {relative}")
        payload = handle.read(65537)
        if not payload or len(payload) > 65536:
            raise ValidationError(f"persona file has invalid size: {relative}")
        digest.update(relative.encode())
        digest.update(b"\0")
        digest.update(payload)
        digest.update(b"\0")
    return digest.hexdigest()


def expected_manifest(source_commit: str, version: str, personas_sha256: str) -> bytes:
    value = {
        "auth_probe_path": "/v1/sessions",
        "executable": "overseerd",
        "health_path": "/health",
        "persona_package_sha256": personas_sha256,
        "platform": PLATFORM,
        "runtime_assets": ["personas"],
        "schema_version": SCHEMA_VERSION,
        "service_id": SERVICE_ID,
        "source_commit": source_commit,
        "version": version,
    }
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def validate_artifact(archive: Path, source_commit: str, expected_sha256: str) -> str:
    if not FULL_SHA.fullmatch(source_commit):
        raise ValidationError("source commit must be a lowercase 40-character SHA")
    if not SHA256.fullmatch(expected_sha256):
        raise ValidationError(
            "artifact SHA-256 must be 64 lowercase hexadecimal characters"
        )
    expected_name = f"{SERVICE_ID}-{PLATFORM}-{source_commit}.tar.gz"
    if archive.name != expected_name or not archive.is_file():
        raise ValidationError(f"archive filename must be {expected_name}")
    if sha256_file(archive) != expected_sha256:
        raise ValidationError("artifact SHA-256 does not match the requested digest")
    validate_gzip_header(archive)

    try:
        with tarfile.open(archive, "r:gz") as bundle:
            members = bundle.getmembers()
            names = [member.name.rstrip("/") for member in members]
            if names != EXPECTED_MEMBERS or len(names) != len(set(names)):
                raise ValidationError(
                    f"archive members must be exactly {EXPECTED_MEMBERS}"
                )
            by_name = {member.name.rstrip("/"): member for member in members}
            for member in members:
                validate_metadata(member)
            for directory in (
                SERVICE_ID,
                f"{SERVICE_ID}/personas",
                f"{SERVICE_ID}/personas/base",
                f"{SERVICE_ID}/personas/sky",
            ):
                if not by_name[directory].isdir() or by_name[directory].mode != 0o755:
                    raise ValidationError(f"{directory} must be a mode-0755 directory")
            for relative in PERSONA_FILES:
                member = by_name[f"{SERVICE_ID}/personas/{relative}"]
                if not member.isfile() or member.mode != 0o644:
                    raise ValidationError(f"persona file must be mode 0644: {relative}")
            manifest_member = by_name[f"{SERVICE_ID}/artifact.json"]
            binary_member = by_name[f"{SERVICE_ID}/overseerd"]
            if not manifest_member.isfile() or manifest_member.mode != 0o644:
                raise ValidationError("artifact.json must be a mode-0644 regular file")
            if not binary_member.isfile() or binary_member.mode != 0o755:
                raise ValidationError("overseerd must be a mode-0755 regular file")
            manifest_handle = bundle.extractfile(manifest_member)
            binary_handle = bundle.extractfile(binary_member)
            if manifest_handle is None or binary_handle is None:
                raise ValidationError("regular artifact members could not be read")
            manifest_bytes = manifest_handle.read(65537)
            binary_header = binary_handle.read(64)
            personas_sha256 = persona_digest(bundle, by_name)
    except (tarfile.TarError, EOFError, OSError, json.JSONDecodeError) as error:
        raise ValidationError(f"invalid tar archive: {error}") from error

    if len(manifest_bytes) > 65536:
        raise ValidationError("artifact.json exceeds 64 KiB")
    try:
        manifest = json.loads(manifest_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValidationError("artifact.json is invalid") from error
    version = manifest.get("version") if isinstance(manifest, dict) else None
    if not isinstance(version, str) or not SEMVER.fullmatch(version):
        raise ValidationError("artifact version must be strict X.Y.Z SemVer")
    if manifest_bytes != expected_manifest(source_commit, version, personas_sha256):
        raise ValidationError("artifact.json is not the exact canonical manifest")
    validate_elf_amd64(binary_header, binary_member.size)
    return version


def smoke_artifact(archive: Path, version: str) -> None:
    with tempfile.TemporaryDirectory(prefix="overseer-artifact-smoke-") as temp:
        root = Path(temp)
        with tarfile.open(archive, "r:gz") as bundle:
            bundle.extractall(root, filter="data")
        binary = root / SERVICE_ID / "overseerd"
        reported = subprocess.run(
            [binary, "--version"],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        ).stdout.strip()
        if reported != f"overseerd {version}":
            raise ValidationError(f"unexpected --version output: {reported!r}")

        environment = {
            key: os.environ[key]
            for key in ("PATH", "LD_LIBRARY_PATH", "LANG", "LC_ALL")
            if key in os.environ
        }
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = int(listener.getsockname()[1])
        environment.update(
            {
                "HOME": str(root / "home"),
                "OPENAI_API_KEY": "artifact-smoke-not-secret",
                "OVERSEER_CONTROL_TOKEN": "artifact-smoke-control-token",
                "OVERSEER_DATABASE": str(root / "state" / "overseer.sqlite"),
                "OVERSEER_HOST": "127.0.0.1",
                "OVERSEER_PORT": str(port),
                "OVERSEER_PROJECT_DIR": str(root / "project"),
            }
        )
        for directory in (root / "home", root / "state", root / "project"):
            directory.mkdir()
        process = subprocess.Popen(
            [binary],
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 15
            reported_port = None
            diagnostics = bytearray()
            if process.stdout is None:
                raise ValidationError("smoke daemon output pipe is unavailable")
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while time.monotonic() < deadline:
                    for key, _ in selector.select(timeout=0.2):
                        chunk = os.read(key.fileobj.fileno(), 8192)
                        if chunk:
                            diagnostics.extend(chunk)
                            del diagnostics[:-65536]
                            match = re.search(
                                rb"overseerd listening on 127\.0\.0\.1:([0-9]+)",
                                diagnostics,
                            )
                            if match:
                                reported_port = int(match.group(1))
                                break
                    if reported_port is not None:
                        break
                    if process.poll() is not None:
                        raise ValidationError(
                            "smoke daemon exited early: "
                            + diagnostics[-2000:].decode(errors="replace").strip()
                        )
            if reported_port != port:
                raise ValidationError(
                    "smoke daemon did not report its loopback listener"
                )
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/health", timeout=3
            ) as response:
                if response.status != 200 or json.load(response) != {"ok": True}:
                    raise ValidationError(
                        "loopback health response did not match the daemon contract"
                    )
            try:
                urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/v1/sessions", timeout=3
                )
            except urllib.error.HTTPError as error:
                if error.code != 401:
                    raise ValidationError(
                        "auth boundary did not return HTTP 401"
                    ) from error
            else:
                raise ValidationError(
                    "auth boundary accepted an unauthenticated request"
                )
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("source_commit")
    parser.add_argument("sha256")
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    try:
        version = validate_artifact(args.archive, args.source_commit, args.sha256)
        if args.smoke:
            smoke_artifact(args.archive, version)
    except (OSError, subprocess.SubprocessError, ValidationError) as error:
        print(f"artifact validation failed: {error}", file=sys.stderr)
        return 1
    print(f"validated {args.archive.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
