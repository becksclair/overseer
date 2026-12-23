"""Decode the approved CMU/Hahne MotionBuilder subset. No live inputs."""

import hashlib
import json
import os
from functools import lru_cache
from pathlib import Path

import numpy as np

SOURCE = Path(os.environ["SIM_HOME"]) / "data/sim"
REV = "09a07f54f3bbb58797325f009282d0b2048a2871"
BASIS = np.array([[1.0, 0, 0], [0, 0, -1], [0, 1, 0]])


def rotation(axis, theta):
    i, j = (axis + 1) % 3, (axis + 2) % 3
    r = np.zeros((*np.shape(theta), 3, 3))
    r[..., axis, axis] = 1.0
    r[..., i, i] = r[..., j, j] = np.cos(theta)
    r[..., i, j] = -np.sin(theta)
    r[..., j, i] = np.sin(theta)
    return r


@lru_cache(maxsize=4)
def decode(uid, stride=4):
    assert stride in (4, 6)
    manifest = json.loads((SOURCE / "manifest.json").read_text())
    row = next(r for r in manifest["tracks"] if r["id"] == uid)
    assert (
        manifest["sourceRevision"] == REV
        and row["hz"] == 120
        and manifest["skipFrames"] == 1
    )
    assert row["file"] == uid + ".bvh" and "simulation" in manifest["partition"]
    raw = (SOURCE / row["file"]).read_bytes()
    if hashlib.sha256(raw).hexdigest() != row["sha256"]:
        raise ValueError("CMU checksum mismatch")
    header, body = raw.decode("ascii").split("MOTION")
    stack = []
    joints = {}
    offset = {}
    total = 0
    for line in header.splitlines():
        fields = line.split()
        if not fields:
            continue
        key = fields[0]
        if key in ("JOINT", "ROOT", "End"):
            current = fields[1] if key != "End" else None
        elif key == "{":
            stack.append(current)
        elif key == "}":
            stack.pop()
        elif key == "OFFSET" and stack[-1]:
            offset[stack[-1]] = (
                BASIS @ np.array(fields[1:], dtype=float) * manifest["metresPerUnit"]
            )
        elif key == "CHANNELS":
            columns = fields[2:]
            parent = stack[-2] if len(stack) > 1 else None
            if (
                not parent and columns[:3] != ["Xposition", "Yposition", "Zposition"]
            ) or len(columns) != (3 if parent else 6):
                raise ValueError("Unexpected translation")
            assert set(columns[-3:]) == {"Xrotation", "Yrotation", "Zrotation"}
            total += len(columns)
            joints[stack[-1]] = (parent, columns[-3:], total - 3)
    count, step, values = body.strip().split("\n", 2)
    assert not stack and int(count.split(":")[1]) == row["frames"] + 1
    assert abs(float(step.split(":")[1]) * 120 - 1) < 1e-4
    raw_data = np.fromstring(values, dtype=float, sep=" ").reshape(
        row["frames"] + 1, total
    )
    # Row zero calibrates the bone basis only. Actual motion starts at one.
    a = np.concatenate((raw_data[:1], raw_data[1::stride]))
    assert np.isfinite(a).all()
    xyz, orient = {}, {}
    for name, (parent, channels, start) in joints.items():
        local = BASIS
        for i, col in enumerate(channels):
            local = local @ rotation("XYZ".index(col[0]), np.deg2rad(a[:, start + i]))
        local = local @ BASIS.T
        if parent:
            orient[name] = orient[parent] @ local
            xyz[name] = xyz[parent] + orient[parent] @ offset[name]
        else:
            orient[name] = local
            xyz[name] = a[:, :3] @ BASIS.T * manifest["metresPerUnit"]
    delta = {k: m[1:] @ m[0].T for k, m in orient.items()}
    pos = {k: v[1:] for k, v in xyz.items()}
    rest = {k: v[0] for k, v in xyz.items()}
    credit = {
        k: manifest[k]
        for k in (
            "license",
            "terms",
            "credit",
            "conversion",
            "notice",
            "sourceRevision",
            "metresPerUnit",
        )
    }
    credit.update(track=row, first_source_row=1, stride=stride)
    return pos, delta, rest, credit


def yaw(direction):
    return np.arctan2(direction[..., 0], -direction[..., 1])
