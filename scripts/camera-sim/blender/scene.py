"""Generate private synthetic frames and direct-camera validation pairs in Blender."""

import argparse
import hashlib
import json
import os
import sys
from math import isfinite, radians, tan
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Matrix, Vector

HERE = Path(__file__).resolve().parent
CHAR = Path(os.environ["SIM_HOME"]) / "character"
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
from character import build_character
from room import room, studio

FX, FY = 320 / tan(radians(25.6)), 240 / tan(radians(20.1))
FPS = 30


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def assets():
    inventory = json.loads((CHAR / "inventory.json").read_text())
    for name, row in inventory.items():
        path = (CHAR / name).resolve()
        if not path.is_relative_to(CHAR) or digest(path) != row["sha256"]:
            raise ValueError(f"Asset integrity: {name}")
        if row["license"] not in ("CC0-1.0", "license notice", "pack metadata"):
            raise ValueError(f"Asset terms: {name}")
    return inventory


def camera(scene, w, h, fx, fy, pan=0, tilt=0):
    r, cam = scene.render, scene.camera
    r.resolution_x, r.resolution_y = w, h
    r.pixel_aspect_x, r.pixel_aspect_y = max(1, fy / fx), max(1, fx / fy)
    cam.data.lens = cam.data.sensor_width * fx / w
    view = Matrix.Rotation(radians(pan), 3, "Z") @ Matrix.Rotation(
        radians(tilt), 3, "X"
    )
    cam.matrix_world = (view @ Matrix.Rotation(radians(90), 3, "X")).to_4x4()
    bpy.context.view_layer.update()
    errors = []
    for u, v in ((0, 0), (w, 0), (0, h), (w, h), (w / 2, h / 2), (0.27 * w, 0.61 * h)):
        world = view @ Vector(((u - w / 2) / fx, 1, (h / 2 - v) / fy))
        pt = world_to_camera_view(scene, cam, world)
        errors.append(max(abs(pt.x * w - u), abs((1 - pt.y) * h - v)))
    if max(errors) > 0.005:
        raise ValueError("Camera projection disagrees with Blender")
    return max(errors)


def metal(scene):
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "METAL"
    prefs.refresh_devices()
    for dev in prefs.devices:
        dev.use = dev.type == "METAL"
    if not any(d.use and d.type == "METAL" for d in prefs.devices):
        raise RuntimeError("No Cycles Metal device")
    scene.cycles.device = "GPU"


def render(scene, path):
    scene.render.filepath = str(path)
    if "FINISHED" not in bpy.ops.render.render(write_still=True):
        raise RuntimeError("Render failed")
    if not path.is_file() or path.stat().st_size == 0:
        raise RuntimeError("Missing frame")


def truth(actor, graph):
    marker = actor.head.evaluated_get(graph).matrix_world.translation
    if not all(map(isfinite, marker)):
        raise ValueError("Invalid head marker")
    face = actor.face.evaluated_get(graph).matrix_world.translation
    if not all(map(isfinite, face)):
        raise ValueError("Invalid facial center marker")
    entry = {"head_xyz": list(marker), "face_xyz": list(face)}
    if getattr(actor, "armature", None):
        arm = actor.armature.evaluated_get(graph)
        bones = arm.pose.bones
        predicted = arm.matrix_world @ bones["head"].matrix @ actor.local_marker
        if (marker - predicted).length > 1e-5:
            raise ValueError("Evaluated head marker detached")
        predicted_face = arm.matrix_world @ bones["head"].matrix @ actor.local_face
        if (face - predicted_face).length > 1e-5:
            raise ValueError("Evaluated facial center marker detached")
        base = arm.matrix_world @ ((bones["thigh_l"].head + bones["thigh_r"].head) / 2)
        entry["root_xyz"] = list(base)
    return entry


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "take",
        choices=[
            "audit",
            "desk",
            "desk_turn",
            "lean",
            "step",
            "walk",
            "turn",
            "leave",
            "approach",
            "stay",
            "enter",
            "pass",
            "fast",
            "stop",
            "cross",
        ],
    )
    parser.add_argument("out")
    parser.add_argument(
        "--check", action="store_true", help="Only evaluate pose, truth and projection"
    )
    parser.add_argument(
        "--indices",
        type=int,
        nargs="+",
        help="Sparse test samples, never a playback scene",
    )
    parser.add_argument("--samples", type=int, default=8)
    parser.add_argument("--device", choices=["cpu", "metal"], default="cpu")
    parser.add_argument("--denoise", action="store_true")
    parser.add_argument("--size", choices=["small", "compact", "wide"], default="wide")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    if (
        Path(args.out).name != args.out
        or args.out in ("", ".", "..")
        or args.samples < 1
    ):
        parser.error("Invalid output name or samples")
    out = CHAR.parent / "scene" / args.out
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    studio(s, args.samples)
    device = args.device
    if device == "metal":
        metal(s)
    if args.denoise:
        s.cycles.use_denoising = True
        s.cycles.denoiser = "OPENIMAGEDENOISE"
        s.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        s.cycles.denoising_use_gpu = device == "metal"
    inventory = assets()
    programs = {p.name: digest(p) for p in HERE.glob("*.py")}
    if args.take == "audit":
        from audit import audit

        audit(build_character, truth)
        return
    from motion import take

    actors, n, move, references, motion = take(args.take, build_character, room)
    for a in actors.values():
        if getattr(a, "armature", None):
            a.local_face = (
                a.bones["head"].matrix.inverted() @ a.face.matrix_world.translation
            )
            a.local_marker = (
                a.bones["head"].matrix.inverted() @ a.head.matrix_world.translation
            )
    w, h, f = {
        "small": (832, 992, 336),
        "compact": (1280, 1376, 672),
        "wide": (1664, 1984, 672),
    }[args.size]
    indices = args.indices if args.indices is not None else range(n)
    if (
        not indices
        or any(i < 0 or i >= n for i in indices)
        or len(set(indices)) != len(indices)
    ):
        parser.error(f"Invalid indices for {n} samples")
    if not args.check:
        out.mkdir(mode=0o700, parents=True)
    doc = {
        "fps": FPS,
        "width": w,
        "height": h,
        "fx": f,
        "fy": f,
        "camera_xyz": [0, 0, 0],
        "frames": [],
        "references": [],
        "take": args.take,
        "source_frames": n,
    }
    if "portal" in motion:
        doc.update(portal=motion["portal"], events=motion["events"])
    if motion:
        doc["identity"] = motion["identity"]
    cached = {}
    err = 0
    for i in indices:
        s.frame_set(i + 1)
        phase = move(i)
        err = max(err, camera(s, w, h, f, f))
        graph = bpy.context.evaluated_depsgraph_get()
        data = {name: truth(a, graph) for name, a in actors.items()}
        if "portal" in doc:
            x, y, _z = data["ADMIN"]["root_xyz"]
            data["ADMIN"]["zone"] = "hall" if y > doc["portal"]["y"] else "room"
            data["ADMIN"]["aligned_with_opening"] = abs(x) < doc["portal"]["half_width"]
            data["ADMIN"]["distance_to_plane_m"] = y - doc["portal"]["y"]
            center = Vector(data["ADMIN"]["head_xyz"])
            hit, _, _, _, object_hit, _ = s.ray_cast(
                graph, Vector((0, 0, 0)), center.normalized(), distance=center.length
            )
            data["ADMIN"]["center_ray_blocked"] = bool(
                hit and object_hit not in actors["ADMIN"].meshes
            )
        file = f"wide-{i:05d}.png"
        source_row = None
        if motion:
            rows = motion["source_rows"]
            source_row = rows[min(len(rows) - 1, max(0, i - motion["lead_frames"]))]
        if source_row in cached:
            file, prior = cached[source_row]
            if prior != data:
                raise ValueError("A held sample changed")
        else:
            if not args.check:
                render(s, out / file)
            cached[source_row] = (file, data)
        doc["frames"].append(
            {
                "file": file,
                "frame_index": i,
                "t_s": i / FPS,
                "phase": phase,
                "actors": data,
                "source_row": source_row,
            }
        )
        for j, (pan, tilt, zoom) in enumerate(references.get(i, [])):
            err = max(err, camera(s, 640, 480, FX * zoom, FY * zoom, pan, tilt))
            file = f"direct-{i:05d}-{j}.png"
            if not args.check:
                render(s, out / file)
            doc["references"].append(
                {
                    "frame_index": i,
                    "file": file,
                    "pan": pan,
                    "tilt": tilt,
                    "magnification": zoom,
                }
            )
    if not args.check:
        if doc.get("portal") and not args.indices:
            events = []
            for left, right in zip(doc["frames"], doc["frames"][1:]):
                a = left["actors"]["ADMIN"]
                b = right["actors"]["ADMIN"]
                if a["zone"] != b["zone"]:
                    dist = a["distance_to_plane_m"]
                    fraction = dist / (dist - b["distance_to_plane_m"])
                    events.append(
                        {
                            "direction": "exit" if b["zone"] == "hall" else "entry",
                            "frame_index": right["frame_index"],
                            "crossing_t_s": (left["frame_index"] + fraction) / FPS,
                        }
                    )
            if [(e["direction"], e["frame_index"]) for e in events] != [
                (e["direction"], e["frame_index"]) for e in doc["events"]
            ]:
                raise ValueError("Evaluated portal crossing disagrees with plan")
            doc["events"] = events
        sources = {
            "blender": bpy.app.version_string,
            "device": device,
            "denoise": args.denoise,
            "assets": inventory,
            "motion": motion,
            "programs": programs,
            "outputs": {p.name: digest(p) for p in out.glob("*.png")},
            "samples": args.samples,
        }
        (out / "sources.json").write_text(json.dumps(sources, indent=2) + "\n")
        path = out / ("samples.json" if args.indices else "scene.json")
        temp = out / ".pending"
        temp.write_text(json.dumps(doc, allow_nan=False, indent=2) + "\n")
        os.replace(temp, path)
    print(
        f"PASS {args.take} checked={len(indices)}/{n} references={len(doc['references'])} max_projection_error_px={err:.6f} rendered={not args.check}"
    )


if __name__ == "__main__":
    main()
