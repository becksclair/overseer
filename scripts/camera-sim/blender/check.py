"""Private direct-vs-reprojected check. No pixel or truth samples emitted."""

import hashlib
import json
import sys
from pathlib import Path

import cv2
import numpy as np

cv2.setNumThreads(1)
cv2.ocl.setUseOpenCL(False)
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from sim import covered, projection, reproject


def check(path):
    doc = json.loads(path.read_text())
    root = path.parent
    files = json.loads((root / "sources.json").read_text())["outputs"]

    def read(name):
        p = (root / name).resolve()
        assert (
            p.is_relative_to(root)
            and hashlib.sha256(p.read_bytes()).hexdigest() == files[name]
        )
        img = cv2.imread(str(p), cv2.IMREAD_COLOR)
        assert img is not None
        return img

    w, h = doc["width"], doc["height"]
    frames = {row["frame_index"]: row for row in doc["frames"]}
    assert len(frames) == len(doc["frames"])
    if path.name == "scene.json":
        assert list(frames) == list(range(doc["source_frames"]))
    for i, frame in frames.items():
        assert (
            frame["t_s"] == i / doc["fps"]
            and np.isfinite(frame["actors"]["ADMIN"]["head_xyz"]).all()
        )
        assert read(frame["file"]).shape == (h, w, 3)
    for ref in doc["references"]:
        relative_pan = ref["pan"] - doc.get("source_pan_deg", 0)
        args = [doc["fx"], doc["fy"], relative_pan, ref["tilt"], ref["magnification"]]
        assert covered(projection(w, h, *args), w, h)
        wide = read(frames[ref["frame_index"]]["file"])
        a = reproject(wide, *args)
        b = read(ref["file"])
        assert a.shape == b.shape == (480, 640, 3)
        delta = cv2.absdiff(a, b)
        assert b.std() > 5 and a.std() > 5
        for axis, index in (("pan", 2), ("tilt", 3)):
            if not args[index]:
                continue
            opposite = args.copy()
            opposite[index] *= -1
            control = cv2.absdiff(reproject(wide, *opposite), b)
            if delta.mean() >= control.mean():
                raise ValueError(f"{ref['file']} fits reversed {axis} at least as well")
        print(
            "reference",
            ref["file"],
            f"covered, RGB MAE {delta.mean():.3f}, p95 {np.percentile(delta, 95):.1f}",
        )
    print("validated", len(frames), "frames and", len(doc["references"]), "references")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve())
