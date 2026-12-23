"""Stage a synthetic Blender scene on this worktree's idle macOS Sky Box lease."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def stage(scene, reference, runtime):
    root = Path(__file__).resolve().parents[2]
    box = Path.home() / ".agents/skills/sky-box/scripts/sky-box"
    lease = json.loads(subprocess.check_output([box, "status"], cwd=root))
    if (
        lease["owner_worktree"] != str(root)
        or lease["phase"] != "completed"
        or lease["backend"] != "tart"
    ):
        raise ValueError("Run desktop:qa --camera in this worktree first")
    share = (
        Path(lease["evidence"]).parent.parent / "lanes" / lease["lease_id"] / "share"
    )
    if share.resolve(strict=True) != share:
        raise ValueError("Unexpected Sky Box staging path")
    base = share / "camera-sim"
    base.mkdir(exist_ok=True, mode=0o700)
    if (
        base.is_symlink()
        or runtime.name != "python"
        or not (runtime / "bin/python3.12").is_file()
    ):
        raise ValueError(
            "Expected standalone Python 3.12 under a directory named python"
        )
    with tempfile.TemporaryDirectory(dir=base) as temp:
        path = Path(temp) / "python.tar"
        subprocess.run(
            ["/usr/bin/tar", "-cf", path, "-C", runtime.parent, "python"],
            env={**os.environ, "COPYFILE_DISABLE": "1"},
            check=True,
        )
        runtime_key = digest(path)
        archive = base / (runtime_key + ".tar")
        if not archive.exists():
            path.rename(archive)
    # A running VM may cache a previous share path. Never reuse names across different takes.
    doc = json.loads((scene / "scene.json").read_text())
    with tempfile.TemporaryDirectory(dir=base) as temp:
        dest = Path(temp) / "take"
        dest.mkdir()
        shutil.copyfile(reference, dest / "enroll.jpg")
        doc["python_sha256"] = runtime_key
        doc["enrollment_sha256"] = digest(dest / "enroll.jpg")
        doc["images"] = {}
        for name in sorted({row["file"] for row in doc["frames"]}):
            image = (scene / name).resolve(strict=True)
            if (
                image.parent != scene
                or image.name != name
                or image.suffix.lower() not in {".png", ".jpg", ".jpeg"}
                or name == "enroll.jpg"
            ):
                raise ValueError("Expected a Blender image in the scene directory")
            shutil.copyfile(image, dest / name)
            doc["images"][name] = digest(dest / name)
        manifest = dest / "scene.json"
        manifest.write_text(json.dumps(doc, allow_nan=False, sort_keys=True))
        key = digest(manifest)
        if not (base / key).exists():
            dest.rename(base / key)
        print("--take=" + key)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scene", type=Path)
    parser.add_argument("rendered_reference", type=Path)
    parser.add_argument("runtime", type=Path)
    args = parser.parse_args()
    stage(
        args.scene.resolve(strict=True),
        args.rendered_reference,
        args.runtime.resolve(strict=True),
    )
