#!/usr/bin/env python3
"""Install and prove one immutable Overseer artifact through the scoped Saga lane."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

FULL_SHA = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
RELEASE_TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")


class DeployError(RuntimeError):
    pass


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require_clean_checkout(
    repository: Path, label: str, expected_head: str | None = None
) -> str:
    if not repository.is_absolute():
        raise DeployError(f"{label} path must be absolute")
    head = subprocess.run(
        ["git", "-C", repository, "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    status = subprocess.run(
        ["git", "-C", repository, "status", "--porcelain=v1", "--untracked-files=all"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    if (
        not FULL_SHA.fullmatch(head)
        or status
        or (expected_head and head != expected_head)
    ):
        raise DeployError(f"{label} must be the exact clean reviewed commit")
    return head


def require_protected_file(path: Path) -> None:
    if not path.is_absolute():
        raise DeployError("protected environment source must be absolute")
    metadata = path.lstat()
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
        raise DeployError(
            "protected environment source must be a regular non-symlink file"
        )
    if stat.S_IMODE(metadata.st_mode) != 0o600 or metadata.st_uid != os.getuid():
        raise DeployError("protected environment source must be runner-owned mode 0600")


def validate_url(url: str, source_commit: str) -> str:
    expected_path = (
        f"/api/packages/bex/generic/overseer/{source_commit}/"
        f"overseer-linux-amd64-{source_commit}.tar.gz"
    )
    parsed = urllib.parse.urlsplit(url)
    if (
        parsed.scheme != "https"
        or parsed.netloc != "git.heliasar.com"
        or parsed.path != expected_path
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise DeployError(
            "artifact URL is not the exact catalogued immutable package identity"
        )
    return url


def download(url: str, destination: Path) -> None:
    request = urllib.request.Request(
        url, headers={"User-Agent": "overseer-saga-deploy/1"}
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            if response.status != 200:
                raise DeployError("package read-back did not return HTTP 200")
            with destination.open("xb") as output:
                shutil.copyfileobj(response, output)
    except (OSError, urllib.error.URLError) as error:
        raise DeployError("immutable package read-back failed") from error
    destination.chmod(0o600)


def parse_sidecar(payload: str, filename: str) -> str:
    match = re.fullmatch(r"([0-9a-f]{64})  ([^\r\n]+)\n?", payload)
    if not match or match.group(2) != filename:
        raise DeployError("published checksum sidecar has an invalid identity")
    return match.group(1)


def deploy(args: argparse.Namespace) -> None:
    if not FULL_SHA.fullmatch(args.source_commit) or not SHA256.fullmatch(
        args.archive_sha256
    ):
        raise DeployError("deployment requires a full source commit and raw SHA-256")
    if not RELEASE_TAG.fullmatch(args.release_tag):
        raise DeployError("release tag must be strict vX.Y.Z")
    artifact_url = validate_url(args.artifact_url, args.source_commit)
    producer_commit = require_clean_checkout(
        args.producer_root, "producer", args.source_commit
    )
    central_commit = require_clean_checkout(args.central_repository, "central homelab")
    saga_commit = require_clean_checkout(args.saga_repository, "Saga Ops")
    require_protected_file(args.environment_source)
    version = json.loads((args.producer_root / "package.json").read_text())["version"]
    if args.release_tag != f"v{version}":
        raise DeployError("release tag does not match the producer version")
    unit = args.saga_repository / "services/overseer/overseer.service"
    if not unit.is_file():
        raise DeployError("reviewed Saga Ops unit is unavailable")
    reviewed_unit_sha256 = sha256_file(unit)

    filename = f"overseer-linux-amd64-{args.source_commit}.tar.gz"
    with tempfile.TemporaryDirectory(prefix="overseer-saga-deploy-") as temporary:
        workspace = Path(temporary)
        archive = workspace / filename
        sidecar = workspace / f"{filename}.sha256"
        download(artifact_url, archive)
        download(f"{artifact_url}.sha256", sidecar)
        sidecar_sha256 = parse_sidecar(sidecar.read_text(), filename)
        if (
            sidecar_sha256 != args.archive_sha256
            or sha256_file(archive) != args.archive_sha256
        ):
            raise DeployError("archive, sidecar, and requested SHA-256 do not match")
        subprocess.run(
            [
                sys.executable,
                args.producer_root / "scripts/validate-saga-artifact.py",
                archive,
                args.source_commit,
                args.archive_sha256,
            ],
            check=True,
        )

        variables = {
            "artifact_sha256": args.archive_sha256,
            "artifact_url": artifact_url,
            "external_inputs": [
                {
                    "destination": "/srv/services-state/overseer/overseer.env",
                    "group": "ubuntu",
                    "mode": "0600",
                    "owner": "ubuntu",
                    "parent_group": "ubuntu",
                    "parent_mode": "0700",
                    "parent_owner": "ubuntu",
                    "requirement_id": "overseer-environment",
                    "source": str(args.environment_source),
                }
            ],
            "saga_homelab_source": str(args.saga_repository),
            "service_id": "overseer",
            "source_commit": args.source_commit,
        }
        variables_path = workspace / "deployment-vars.json"
        variables_path.write_text(
            json.dumps(variables, sort_keys=True, separators=(",", ":")) + "\n"
        )
        variables_path.chmod(0o600)
        ansible = args.central_repository / "ops/.venv/bin/ansible-playbook"
        if not ansible.is_file() or not os.access(ansible, os.X_OK):
            raise DeployError("central locked Ansible executable is unavailable")
        environment = os.environ.copy()
        environment["ANSIBLE_CONFIG"] = str(
            args.central_repository / "ansible/ansible.cfg"
        )
        subprocess.run(
            [
                ansible,
                "-i",
                args.central_repository / "generated/saga/inventory.json",
                args.central_repository / "ansible/playbooks/saga-service-install.yml",
                "--extra-vars",
                f"@{variables_path}",
            ],
            check=True,
            env=environment,
        )
        acceptance = subprocess.run(
            [
                sys.executable,
                args.producer_root / "scripts/accept-installed-saga-service.py",
                "--archive",
                archive,
                "--source-commit",
                args.source_commit,
                "--archive-sha256",
                args.archive_sha256,
                "--saga-repository",
                args.saga_repository,
                "--ssh-target",
                args.ssh_target,
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        try:
            acceptance_result = json.loads(acceptance.stdout)
        except json.JSONDecodeError as error:
            raise DeployError("installed acceptance returned invalid JSON") from error
        if not isinstance(acceptance_result, dict):
            raise DeployError("installed acceptance returned an invalid result")

        activation = "activation_controller_unavailable"
        runtime_health = "not_claimed"
        if args.activate:
            installed = acceptance_result.get("installed")
            if not isinstance(installed, dict):
                raise DeployError("installed acceptance omitted the installed identity")
            binary_sha256 = installed.get("installed_binary_sha256")
            version = installed.get("version")
            persona_sha256 = installed.get("persona_package_sha256")
            if not all(
                isinstance(value, str)
                for value in (binary_sha256, version, persona_sha256)
            ):
                raise DeployError("installed acceptance omitted activation provenance")
            activation_playbook = (
                args.central_repository / "ansible/playbooks/saga-overseer-activate.yml"
            )
            if not activation_playbook.is_file():
                raise DeployError("central Overseer activation playbook is unavailable")
            activation_vars = {
                "overseer_activation_source_commit": args.source_commit,
                "overseer_activation_artifact_sha256": args.archive_sha256,
                "overseer_activation_binary_sha256": binary_sha256,
                "overseer_activation_unit_sha256": reviewed_unit_sha256,
                "overseer_activation_version": version,
                "overseer_activation_persona_sha256": persona_sha256,
            }
            activation_vars_path = workspace / "activation-vars.json"
            activation_vars_path.write_text(
                json.dumps(activation_vars, sort_keys=True, separators=(",", ":"))
                + "\n"
            )
            activation_vars_path.chmod(0o600)
            subprocess.run(
                [
                    ansible,
                    "-i",
                    args.central_repository / "generated/saga/inventory.json",
                    activation_playbook,
                    "--extra-vars",
                    f"@{activation_vars_path}",
                ],
                check=True,
                env=environment,
            )
            activation = "verified"
            runtime_health = "verified"
    print(
        json.dumps(
            {
                "schema_version": "overseer-saga-scoped-deploy/v1",
                "release_tag": args.release_tag,
                "source_commit": producer_commit,
                "archive_sha256": args.archive_sha256,
                "central_commit": central_commit,
                "saga_ops_commit": saga_commit,
                "installed_acceptance": acceptance_result,
                "activation": activation,
                "runtime_health": runtime_health,
                "ingress": "not_requested",
            },
            sort_keys=True,
            separators=(",", ":"),
        )
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact-url", required=True)
    parser.add_argument("--release-tag", required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--archive-sha256", required=True)
    parser.add_argument("--producer-root", type=Path, required=True)
    parser.add_argument("--central-repository", type=Path, required=True)
    parser.add_argument("--saga-repository", type=Path, required=True)
    parser.add_argument("--environment-source", type=Path, required=True)
    parser.add_argument("--ssh-target", default="saga")
    parser.add_argument("--activate", action="store_true")
    return parser.parse_args()


def main() -> int:
    try:
        deploy(parse_args())
    except (
        DeployError,
        OSError,
        subprocess.SubprocessError,
        json.JSONDecodeError,
    ) as error:
        print(f"scoped Saga deployment failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
