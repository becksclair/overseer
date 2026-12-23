"""Fixed ordinary camera regressions. Independent of controller and scores."""

import argparse
import json
import os
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
import scene
from motion import Performer, rotation, yaw
from studio import setup_lighting

# Inclusive, 30 Hz, after dropping the synthetic calibration row from the BVH.
WINDOWS = {
    "seated": ("113_15", 78, 137),
    "stand": ("113_15", 78, 177),
    "sit": ("113_15", 34, 119),
    "across": ("38_04", 841, 1122),
}
LEAD = 30
TRAIL = 30
FLOOR = -1.36
WIDTH = 1280
HEIGHT = 1376
FPS = 30


def stage(name, player):
    _uid, lo, hi = WINDOWS[name]
    if name == "across":
        start, far, end = player.hips[[lo, 984, hi], :2]
        travel = far - (start + end) / 2
        heading = np.pi / 2 - yaw(travel)
        looking = player.r["Head"][lo] @ np.array([0.0, -1.0, 0.0])
        if (rotation(2, heading) @ looking)[1] > 0:
            heading += np.pi
        path = (player.hips[lo : hi + 1] @ rotation(2, heading).T)[:, :2]
        delta = np.array([0.0, 3.55]) - (path.max(axis=0) + path.min(axis=0)) / 2
        xy = path + delta
        if (
            np.max(abs(xy[:, 0])) > 2.75
            or np.max(xy[:, 1]) > 4.49
            or np.min(xy[:, 1]) < 1.6
        ):
            raise ValueError("Walk path outside clear room area")
        return (*delta, FLOOR), float(heading), None, 440.0
    seated = slice(78, 138)
    facing = player.r["Hips"][seated] @ np.array([0.0, -1.0, 0.0])
    heading = -yaw(np.mean(facing, axis=0))
    rot = rotation(2, heading)
    seat = np.median(player.hips[seated] @ rot.T, axis=0)
    anchor = np.array([0.0, 1.15])
    offset = anchor - seat[:2]
    chair = (*anchor, float(seat[2] - 0.095))
    return (*offset, FLOOR), float(heading), chair, 560.0


def annotations(name):
    _, lo, hi = WINDOWS[name]
    end = LEAD + hi - lo
    labels = [("initial_hold", 0, LEAD - 1)]
    if name == "across":
        pivot = LEAD + 984 - lo
        labels.extend(
            [
                ("outbound", LEAD, pivot - 1),
                ("turn", pivot, pivot),
                ("return", pivot + 1, end),
            ]
        )
    else:
        labels.append((name, LEAD, end))
    labels.append(("final_hold", end + 1, end + TRAIL))
    return [{"phase": k, "first": a, "last": b} for k, a, b in labels]


def capture(name, out, check=False):
    uid, lo, hi = WINDOWS[name]
    count = hi - lo + 1
    n = LEAD + count + TRAIL
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    scene.studio(s, 8)
    if not check:
        scene.metal(s)
        s.cycles.use_denoising = True
        s.cycles.denoiser = "OPENIMAGEDENOISE"
        s.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        s.cycles.denoising_use_gpu = True
    inventory = scene.assets()
    actor = scene.build_character("RUBY", rigged=True)
    player = Performer(actor, uid)
    world, heading, chair, f = stage(name, player)
    scene.room(world[2], chair)
    setup_lighting(s, (0.0, 3.55 if chair is None else 1.15, 0.05))
    inv = actor.bones["head"].matrix.inverted()
    actor.local_face = inv @ actor.face.matrix_world.translation
    actor.local_marker = inv @ actor.head.matrix_world.translation
    labels = annotations(name)
    refs = {
        0: (0.0, 0.0, 1.0),
        LEAD + count // 2: (-7.0, 5.0, 1.0),
        n - 1: (7.0, -5.0, 1.0),
    }
    doc = {
        "fps": FPS,
        "width": WIDTH,
        "height": HEIGHT,
        "fx": f,
        "fy": f,
        "camera_xyz": [0, 0, 0],
        "take": name,
        "identity": "RUBY",
        "source_frames": n,
        "action_ranges": labels,
        "frames": [],
        "references": [],
    }
    if not check:
        out.mkdir(parents=True, mode=0o700)
    picks = {
        0,
        LEAD,
        LEAD + count // 4,
        LEAD + count // 2,
        LEAD + 3 * count // 4,
        n - TRAIL - 1,
        n - 1,
    }
    if name == "across":
        picks.add(LEAD + 984 - lo)
    cached = {}
    err = 0.0
    for i in sorted(picks) if check else range(n):
        j = lo + min(count - 1, max(0, i - LEAD))
        s.frame_set(i + 1)
        player.apply(j, world, heading)
        err = max(err, scene.camera(s, WIDTH, HEIGHT, f, f))
        graph = bpy.context.evaluated_depsgraph_get()
        data = scene.truth(actor, graph)
        arm = actor.armature.evaluated_get(graph)
        bones = arm.pose.bones
        for key, bone in [
            ("neck_xyz", "neck_01"),
            ("left_shoulder_xyz", "upperarm_l"),
            ("right_shoulder_xyz", "upperarm_r"),
        ]:
            data[key] = list(arm.matrix_world @ bones[bone].head)
        data["shoulder_xyz"] = list(
            (Vector(data["left_shoulder_xyz"]) + Vector(data["right_shoulder_xyz"]))
            * 0.5
        )
        for point in data.values():
            if not np.isfinite(point).all() or point[1] <= 0:
                raise ValueError("Invalid evaluated marker")
        if j in cached:
            file, prior = cached[j]
            if prior != data:
                raise ValueError("Inconsistent held sample")
        else:
            file = f"wide-{i:05d}.png"
            cached[j] = (file, data)
            if not check:
                scene.render(s, out / file)
        phase = next(t["phase"] for t in labels if t["first"] <= i <= t["last"])
        doc["frames"].append(
            {
                "file": file,
                "frame_index": i,
                "t_s": i / FPS,
                "phase": phase,
                "source_row": 1 + 4 * j,
                "actors": {"ADMIN": data},
            }
        )
        if i in refs:
            pan, tilt, zoom = refs[i]
            err = max(
                err,
                scene.camera(s, 640, 480, scene.FX * zoom, scene.FY * zoom, pan, tilt),
            )
            file = f"direct-{i:05d}.png"
            if not check:
                scene.render(s, out / file)
            doc["references"].append(
                {
                    "frame_index": i,
                    "file": file,
                    "pan": pan,
                    "tilt": tilt,
                    "magnification": zoom,
                }
            )
    if check and name != "across":
        rows = doc["frames"]
        dz = (
            rows[-1]["actors"]["ADMIN"]["root_xyz"][2]
            - rows[0]["actors"]["ADMIN"]["root_xyz"][2]
        )
        assert 0.35 < chair[2] < 0.57, "Chair outside physical design"
        assert {"stand": dz > 0.25, "sit": dz < -0.25, "seated": abs(dz) < 0.1}[name], (
            "Action geometry mismatch"
        )
        pos = Vector(rows[0]["actors"]["ADMIN"]["face_xyz"])
        front = rotation(2, heading) @ player.r["Head"][lo] @ np.array([0.0, -1.0, 0.0])
        print(
            name,
            "initially visible in sensor",
            abs(pos.x / pos.y) < 0.479 and abs(pos.z / pos.y) < 0.366,
            "initially front-facing",
            front @ -np.asarray(pos.normalized()) > 0.6,
        )
    if not check:
        assert len(cached) == count and len(doc["frames"]) == n
        scripts = [*HERE.glob("*.py"), HERE / "run.sh"]
        sources = {
            "blender": bpy.app.version_string,
            "device": "metal",
            "samples": 8,
            "denoise": True,
            "assets": inventory,
            "motion": dict(
                player.receipt, window=[lo, hi], lead_frames=LEAD, trail_frames=TRAIL
            ),
            "programs": {p.name: scene.digest(p) for p in scripts},
            "outputs": {p.name: scene.digest(p) for p in out.glob("*.png")},
        }
        (out / "sources.json").write_text(json.dumps(sources, indent=2) + "\n")
        temp = out / ".pending"
        temp.write_text(json.dumps(doc, allow_nan=False, indent=2) + "\n")
        os.replace(temp, out / "scene.json")
    print(
        f"PASS {name} evaluated={len(doc['frames'])}/{n} action={LEAD}..{n - TRAIL - 1} projection_error_px={err:.6f} rendered={not check}",
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("names", choices=WINDOWS, nargs="+")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    for name in args.names:
        capture(name, scene.CHAR.parent / "scene" / "ordinary" / name, args.check)


if __name__ == "__main__":
    main()
