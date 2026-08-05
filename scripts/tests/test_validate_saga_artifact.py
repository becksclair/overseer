#!/usr/bin/env python3
from __future__ import annotations

import gzip
import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "validate_saga_artifact", ROOT / "scripts/validate-saga-artifact.py"
)
assert SPEC and SPEC.loader
VALIDATOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATOR)

ACCEPTANCE_SPEC = importlib.util.spec_from_file_location(
    "accept_installed_saga_service",
    ROOT / "scripts/accept-installed-saga-service.py",
)
assert ACCEPTANCE_SPEC and ACCEPTANCE_SPEC.loader
ACCEPTANCE = importlib.util.module_from_spec(ACCEPTANCE_SPEC)
ACCEPTANCE_SPEC.loader.exec_module(ACCEPTANCE)

DEPLOY_SPEC = importlib.util.spec_from_file_location(
    "deploy_saga_artifact", ROOT / "scripts/deploy-saga-artifact.py"
)
assert DEPLOY_SPEC and DEPLOY_SPEC.loader
DEPLOY = importlib.util.module_from_spec(DEPLOY_SPEC)
DEPLOY_SPEC.loader.exec_module(DEPLOY)

COMMIT = "0123456789abcdef0123456789abcdef01234567"


class ValidatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="overseer-validator-test-")
        self.root = Path(self.temporary.name)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    @staticmethod
    def add(
        bundle: tarfile.TarFile, name: str, payload: bytes, kind: bytes, mode: int
    ) -> None:
        member = tarfile.TarInfo(name)
        member.type = kind
        member.mode = mode
        member.uid = member.gid = member.mtime = 0
        member.size = len(payload) if kind == tarfile.REGTYPE else 0
        bundle.addfile(member, io.BytesIO(payload) if payload else None)

    def archive(self, *, extra: bool = False, persona_mode: int = 0o644) -> Path:
        persona_payloads = {
            name: (ROOT / "packages/personas/personas" / name).read_bytes()
            for name in VALIDATOR.PERSONA_FILES
        }
        persona_digest = hashlib.sha256()
        for name, payload in persona_payloads.items():
            persona_digest.update(name.encode())
            persona_digest.update(b"\0")
            persona_digest.update(payload)
            persona_digest.update(b"\0")
        manifest = VALIDATOR.expected_manifest(
            COMMIT, "0.1.0", persona_digest.hexdigest()
        )
        raw_tar = io.BytesIO()
        with tarfile.open(
            fileobj=raw_tar, mode="w", format=tarfile.USTAR_FORMAT
        ) as bundle:
            self.add(bundle, "overseer", b"", tarfile.DIRTYPE, 0o755)
            self.add(bundle, "overseer/artifact.json", manifest, tarfile.REGTYPE, 0o644)
            self.add(
                bundle,
                "overseer/overseerd",
                Path("/bin/true").read_bytes(),
                tarfile.REGTYPE,
                0o755,
            )
            self.add(bundle, "overseer/personas", b"", tarfile.DIRTYPE, 0o755)
            self.add(bundle, "overseer/personas/base", b"", tarfile.DIRTYPE, 0o755)
            for name in VALIDATOR.PERSONA_FILES[:3]:
                self.add(
                    bundle,
                    f"overseer/personas/{name}",
                    persona_payloads[name],
                    tarfile.REGTYPE,
                    persona_mode,
                )
            self.add(bundle, "overseer/personas/sky", b"", tarfile.DIRTYPE, 0o755)
            for name in VALIDATOR.PERSONA_FILES[3:]:
                self.add(
                    bundle,
                    f"overseer/personas/{name}",
                    persona_payloads[name],
                    tarfile.REGTYPE,
                    0o644,
                )
            if extra:
                self.add(bundle, "overseer/unexpected", b"bad", tarfile.REGTYPE, 0o644)
        archive = self.root / f"overseer-linux-amd64-{COMMIT}.tar.gz"
        with archive.open("wb") as raw:
            with gzip.GzipFile(
                filename="", mode="wb", fileobj=raw, mtime=0
            ) as compressed:
                compressed.write(raw_tar.getvalue())
        return archive

    def test_accepts_exact_contract(self) -> None:
        archive = self.archive()
        digest = VALIDATOR.sha256_file(archive)
        self.assertEqual(VALIDATOR.validate_artifact(archive, COMMIT, digest), "0.1.0")
        self.assertEqual(
            ACCEPTANCE.expected_archive_identity(archive),
            (hashlib.sha256(Path("/bin/true").read_bytes()).hexdigest(), "0.1.0"),
        )

    def test_scoped_deploy_accepts_only_exact_package_identity(self) -> None:
        filename = f"overseer-linux-amd64-{COMMIT}.tar.gz"
        url = (
            f"https://git.heliasar.com/api/packages/bex/generic/overseer/{COMMIT}/"
            f"{filename}"
        )
        self.assertEqual(DEPLOY.validate_url(url, COMMIT), url)
        self.assertEqual(
            DEPLOY.parse_sidecar(f"{'a' * 64}  {filename}\n", filename), "a" * 64
        )
        for invalid in (
            url.replace("https://", "http://"),
            url.replace("git.heliasar.com", "example.invalid"),
            f"{url}?mutable=true",
            url.replace(COMMIT, "latest", 1),
        ):
            with self.subTest(invalid=invalid), self.assertRaises(DEPLOY.DeployError):
                DEPLOY.validate_url(invalid, COMMIT)

    def test_rejects_wrong_requested_digest(self) -> None:
        archive = self.archive()
        with self.assertRaises(VALIDATOR.ValidationError):
            VALIDATOR.validate_artifact(archive, COMMIT, "0" * 64)

    def test_rejects_extra_member(self) -> None:
        archive = self.archive(extra=True)
        with self.assertRaises(VALIDATOR.ValidationError):
            VALIDATOR.validate_artifact(archive, COMMIT, VALIDATOR.sha256_file(archive))

    def test_rejects_wrong_persona_mode(self) -> None:
        archive = self.archive(persona_mode=0o600)
        with self.assertRaises(VALIDATOR.ValidationError):
            VALIDATOR.validate_artifact(archive, COMMIT, VALIDATOR.sha256_file(archive))


if __name__ == "__main__":
    unittest.main()
