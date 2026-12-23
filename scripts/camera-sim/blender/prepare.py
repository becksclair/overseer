"""Fetch pinned CC0 inputs and licensed CMU motion for the Blender fixtures."""

import hashlib
import json
import os
import shutil
import tempfile
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

ROOT = Path(os.environ["SIM_HOME"]).expanduser().resolve()
CHAR = ROOT / "character"
MOTION = ROOT / "data/sim"
REV = "30c159e4632ce72a6c0c6ec9650987cf432608cc"
RAW = f"https://raw.githubusercontent.com/makehumancommunity/mpfb2/{REV}/"
PACK_URL = "https://files.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip"
PACK_SHA = "b542127a8e25547c7c29c19f2d1d2adb9a664c80396ecd694095dbc8028a0107"
CATALOGUE = "packs/makehuman_system_assets.json"
PARTS = (
    "high-poly",
    "shoes01",
    "female_casualsuit01",
    "brown",
    "green",
    "eyebrow003",
    "eyebrow005",
    "bob02",
    "ponytail01",
    "eyelashes02",
    "young_caucasian_female2",
    "middleage_asian_female",
)


def verify(path, expected):
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected:
            raise ValueError(f"Checksum mismatch: {path.name}")


def fetch(path, url, expected):
    if path.exists():
        verify(path, expected)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        pending = Path(temp) / path.name
        with urlopen(url, timeout=120) as response, pending.open("xb") as f:
            shutil.copyfileobj(response, f)
        verify(pending, expected)
        pending.rename(path)


def prepare():
    os.umask(0o077)
    if ROOT.is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("Use a private SIM_HOME outside the checkout")
    pins = json.loads(Path(__file__).with_name("sources.json").read_text())
    motion = pins["motion"]
    for row in motion["tracks"] + motion["notice"]:
        fetch(MOTION / row["file"], row["url"], row["sha256"])
    (MOTION / "manifest.json").write_text(json.dumps(motion, indent=2) + "\n")
    inventory = {}
    for rel, expected in pins["mpfb"].items():
        name = Path(rel).name
        fetch(CHAR / name, RAW + rel, expected)
        inventory[name] = {
            "source": RAW + rel,
            "sha256": expected,
            "license": "license notice" if name == "LICENSE.md" else "CC0-1.0",
        }
    path = ROOT / "assets/system.zip"
    fetch(path, PACK_URL, PACK_SHA)
    with ZipFile(path) as pack:
        meta = json.loads(pack.read(CATALOGUE))
        members = {CATALOGUE}
        for asset in PARTS:
            if meta[asset]["license"] != "CC0":
                raise ValueError(f"Unexpected license for {asset}")
            if asset in ("brown", "green"):
                members.update(
                    [f"eyes/materials/{asset}.mhmat", f"eyes/materials/{asset}_eye.png"]
                )
            else:
                members.update(
                    n
                    for n in pack.namelist()
                    if f"/{asset}/" in n
                    and n.endswith((".obj", ".mhclo", ".mhmat", ".png"))
                )
        for member in sorted(members):
            target = CHAR / "system" / member
            if not target.resolve().is_relative_to(CHAR / "system"):
                raise ValueError("Invalid asset path")
            target.parent.mkdir(parents=True, exist_ok=True)
            data = pack.read(member)
            target.write_bytes(data)
            inventory[str(target.relative_to(CHAR))] = {
                "source": "system.zip#" + member,
                "sha256": hashlib.sha256(data).hexdigest(),
                "license": "pack metadata" if member == CATALOGUE else "CC0-1.0",
            }
    (CHAR / "inventory.json").write_text(json.dumps(inventory, indent=2) + "\n")


if __name__ == "__main__":
    prepare()
