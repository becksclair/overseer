"""Join the simulated camera, displayed preview and Blender truth by exposure number."""

import argparse
import hashlib
import itertools
import json
import statistics
from collections import Counter
from math import atan2, cos, degrees, hypot, radians, sin
from pathlib import Path

from sim import FX, FY


def project(point, pan, tilt, zoom):
    """Radial error in degrees and projected location in the uncropped 640 x 480 view."""
    x, y, z = point
    p, t = radians(pan), radians(tilt)
    u = x * cos(p) + y * sin(p)
    flat = y * cos(p) - x * sin(p)
    v = z * cos(t) - flat * sin(t)
    depth = flat * cos(t) + z * sin(t)
    error = degrees(atan2(hypot(u, v), depth))
    if depth <= 0:
        return error, None
    return error, (320 + FX * zoom * u / depth, 240 - FY * zoom * v / depth)


def stats(values):
    if not values:
        return None
    return {
        "n": len(values),
        "median": statistics.median(values),
        "p95": sorted(values)[(95 * len(values) - 1) // 100],
        "maximum": max(values),
    }


def inside(point, margin=0):
    return (
        point is not None and 0 <= point[0] < 640 and margin <= point[1] < 480 - margin
    )


def locate(sample, faces):
    """A square containing two face centres does not establish identity."""
    x, y, r = sample["x"] * 640, sample["y"] * 480, sample["side"] / 2
    hits = [
        k
        for k, point in faces.items()
        if inside(point, 60) and abs(x - point[0]) <= r and abs(y - point[1]) <= r
    ]
    if not hits:
        return "off_target"
    if len(hits) > 1:
        return "ambiguous"
    return "on_owner" if hits == ["ADMIN"] else "on_guest"


def score(directory):
    raw = (directory / "scene.json").read_bytes()
    scene = json.loads(raw)
    preview = json.loads((directory / "preview.json").read_text())
    if hashlib.sha256(raw).hexdigest() != preview["key"]:
        raise ValueError("Preview does not belong to scene")
    if scene["camera_xyz"] != [0, 0, 0]:
        raise ValueError("Expected world origin at lens")

    def rows(name):
        return list(map(json.loads, (directory / name).read_text().splitlines()))

    events = rows("motors.jsonl")
    stream = rows("exposures.jsonl")
    if not stream or not stream[-1]["ended"]:
        raise ValueError("Capture ended before take finished")
    clocks = {e["seq"]: e for e in stream}
    live = {k: e for k, e in clocks.items() if e["elapsed_ms"] >= 0 and not e["ended"]}
    if not live or len(clocks) != len(stream):
        raise ValueError("Missing or repeated camera exposures")
    actual = []
    fixed = []
    missing = 0
    static_missing = 0
    faces = {}
    framing = Counter()
    duration = len(scene["frames"]) * 1000 / scene["fps"]
    for e, nxt in itertools.pairwise(stream):
        start, end = max(0, e["elapsed_ms"]), min(duration, nxt["elapsed_ms"])
        if start >= end:
            continue
        actor = scene["frames"][e["frame_index"]]["actors"].get("ADMIN")
        if actor is None or "face_xyz" not in actor:
            continue
        for label, pan, tilt in [("follow", e["pan"], e["tilt"]), ("fixed", 0, 0)]:
            _, center = project(actor["face_xyz"], pan, tilt, e["magnification"])
            framing[label + "_outside_sensor"] += (end - start) * (not inside(center))
            framing[label + "_outside_preview"] += (end - start) * (
                not inside(center, 60)
            )
        framing["observed"] += end - start
    for seq, e in live.items():

        def view(point, e=e):
            return project(point, e["pan"], e["tilt"], e["magnification"])

        actors = scene["frames"][e["frame_index"]]["actors"]
        if "ADMIN" in actors:
            head = actors["ADMIN"]["head_xyz"]
            error, center = view(head)
            actual.append(error)
            missing += not inside(center)
            error, center = project(head, 0, 0, e["magnification"])
            fixed.append(error)
            static_missing += not inside(center)
        faces[seq] = {
            name: view(person["face_xyz"])[1]
            for name, person in actors.items()
            if "face_xyz" in person
        }
    marks = Counter()
    seen = set()
    bad = 0
    distance = []
    lag = []
    for frame in preview["drawn"]:
        seq = frame["seq"]
        if seq not in clocks:
            bad += 1
            continue
        if seq not in live:
            continue
        seen.add(seq)
        lag.append(frame["at"] - live[seq]["captured_at_ms"])
        if not frame["visible"]:
            marks["hidden"] += 1
            continue
        marks["visible"] += 1
        marks["dim"] += frame["dim"]
        if not faces[seq]:
            marks["no_face_truth"] += 1
            continue
        outcome = locate(frame, faces[seq])
        marks[outcome] += 1
        owner = faces[seq].get("ADMIN")
        if "ADMIN" in faces[seq] and not inside(owner) and not frame["dim"]:
            marks["solid_owner_outside_sensor"] += 1
        if owner is not None:
            distance.append(
                hypot(frame["x"] * 640 - owner[0], frame["y"] * 480 - owner[1])
            )
    if preview.get("stamped", True) and not seen:
        raise ValueError("No matching displayed exposures during take")
    return {
        "take": scene["take"],
        "seconds": len(scene["frames"]) / scene["fps"],
        "total_frames": len(scene["frames"]),
        "source_frames_seen": len({e["frame_index"] for e in live.values()}),
        "exposures": len(live),
        "preview_exposures": len(seen) if seen else None,
        "unmatched_samples": bad if seen else None,
        "invalid_projections": sum(not e["covered"] for e in live.values()),
        "frame_age_ms": stats([e["age_ms"] for e in live.values()]),
        "display_age_ms": stats(lag),
        "head_error_deg": stats(actual),
        "fixed_head_error_deg": stats(fixed),
        "face_time_ms": dict(framing) or None,
        "head_out_of_view": missing,
        "fixed_out_of_view": static_missing,
        "mark_presentations": marks if seen else None,
        "mark_center_error_px": stats(distance),
        "commands": Counter(e["action"] for e in events if e["ok"]),
        "failed_requests": sum(not e["ok"] for e in events),
        "peak_degrees": {
            axis: max(abs(e[axis]) for e in live.values()) for axis in ("pan", "tilt")
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    result = score(parser.parse_args().results)
    print(json.dumps(result, indent=2, allow_nan=False))
    if result["invalid_projections"]:
        raise SystemExit("Camera left the rendered view. Discard this run.")
