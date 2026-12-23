"""Retarget licensed motion to a fitted clothed actor. No baked pose files."""

from math import sqrt

import numpy as np
from capture import decode, rotation, yaw
from mathutils import Matrix, Vector

# The first row in each source is calibration only. Rotations below are
# world-space deltas from it, conjugated into Blender's Z-up convention.
TRUNK = {
    "pelvis": "Hips",
    "spine_01": "LowerBack",
    "spine_02": "Spine",
    "spine_03": "Spine1",
    "neck_01": "Neck1",
    "head": "Head",
}
PAIRS = (("Left", "_l"), ("Right", "_r"))
LIMBS = {
    "upperarm": ("Arm", "ForeArm"),
    "lowerarm": ("ForeArm", "Hand"),
    "thigh": ("UpLeg", "Leg"),
    "calf": ("Leg", "Foot"),
}
SOLO = {
    "desk": "143_18",
    "desk_turn": "113_15",
    "lean": "15_06",
    "step": "83_19",
    "walk": "131_01",
    "turn": "16_17",
}
HALL = {
    "leave": "131_01",
    "approach": "131_01",
    "stay": "83_19",
    "enter": "131_01",
    "pass": "02_01",
    "fast": "02_01",
    "stop": "131_01",
    "cross": "131_01",
}
PORTAL = 3.0
HALF_WIDTH = 0.73


def unit(v):
    assert v.length > 1e-6
    return v.normalized()


def align(q, old, new):
    return (q @ unit(old)).rotation_difference(unit(new)) @ q


def knee(hip, ankle, pole, a, b):
    v = ankle - hip
    n = unit(v)
    length = min(a + b - 1e-5, max(abs(a - b) + 1e-5, v.length))
    along = (a * a - b * b + length * length) / (2 * length)
    side = pole - n * pole.dot(n)
    return hip + n * along + unit(side) * sqrt(max(0, a * a - along * along))


class Performer:
    def __init__(self, actor, uid, stride=4):
        self.actor = actor
        self.b = actor.bones
        self.rest = {k: b.bone.matrix_local.to_quaternion() for k, b in self.b.items()}
        self.origin = {k: b.bone.head_local.copy() for k, b in self.b.items()}
        self.vec = {k: b.bone.tail_local - b.bone.head_local for k, b in self.b.items()}
        self.p, self.r, t, self.receipt = decode(uid, stride)
        self.receipt = dict(self.receipt)
        self.scale = sum(
            (self.origin[a] - self.origin[b]).length
            for a, b in [("thigh_l", "calf_l"), ("calf_l", "foot_l")]
        ) / sum(
            np.linalg.norm(t[a] - t[b])
            for a, b in [("LeftUpLeg", "LeftLeg"), ("LeftLeg", "LeftFoot")]
        )
        self.origin_hip = (self.origin["thigh_l"] + self.origin["thigh_r"]) / 2
        self.hips = (self.p["LeftUpLeg"] + self.p["RightUpLeg"]) * 0.5 * self.scale
        self.feet = {}
        for side, suffix in PAIRS:
            target = self.p[side + "Foot"] * self.scale
            target[:, 2] += self.origin["foot" + suffix].z - np.percentile(
                target[:, 2], 5
            )
            low = target[:, 2] < self.origin["foot" + suffix].z + 0.032
            contact = low & (
                np.linalg.norm(np.gradient(target, axis=0), axis=1) < 0.009
            )
            edges = np.flatnonzero(np.diff(np.r_[False, contact, False].astype(int)))
            for l, h in edges.reshape(-1, 2):
                if h - l < 3:
                    continue
                blend = np.minimum(
                    1, np.minimum(np.arange(1, h - l + 1), np.arange(h - l, 0, -1)) / 3
                )
                target[l:h, :2] += (
                    np.median(target[l:h, :2], axis=0) - target[l:h, :2]
                ) * blend[:, None]
            target[:, 2] = np.maximum(target[:, 2], self.origin["foot" + suffix].z)
            self.feet[side] = target
        # The lower support foot anchors vertical displacement even on stairs
        # in the source coordinate frame. These takes use a level floor.
        self.hips[:, 2] += self.origin["foot_l"].z - np.percentile(
            np.minimum(self.p["LeftFoot"][:, 2], self.p["RightFoot"][:, 2])
            * self.scale,
            5,
        )

    def apply(self, i, world, heading):
        b, o = self.b, self.origin

        def rot(name):
            return Matrix(self.r[name][i].tolist()).to_quaternion()

        q = {name: rot(src) for name, src in TRUNK.items()}
        hip = Vector(self.hips[i])
        offsets = {}
        for side, suffix in PAIRS:
            # CMU uses widely spaced shoulder pivots without a corresponding
            # clavicle joint (READMEFIRST, Conversion Notes). Retain the fitted
            # shoulder slope and transfer only the change from calibration.
            q["clavicle" + suffix] = rot(side + "Shoulder")
            for dest, (src, end) in LIMBS.items():
                direction = Vector(self.p[side + end][i] - self.p[side + src][i])
                q[dest + suffix] = align(
                    rot(side + src), self.vec[dest + suffix], direction
                )
            for dest, src in [("foot", "Foot"), ("ball", "ToeBase")]:
                q[dest + suffix] = rot(side + src)
            q["hand" + suffix] = (
                q["lowerarm" + suffix]
                @ rot(side + "ForeArm").inverted()
                @ rot(side + "Hand")
            )
            offset = q["pelvis"] @ (o["thigh" + suffix] - self.origin_hip)
            offsets[side] = offset
            foot = Vector(self.feet[side][i])
            reach = sum(
                (o[a + suffix] - o[c + suffix]).length
                for a, c in [("thigh", "calf"), ("calf", "foot")]
            )
            radius = (foot - hip - offset).xy.length
            if radius < reach:
                hip.z = min(
                    hip.z, foot.z - offset.z + sqrt(reach**2 - radius**2) - 0.0001
                )
        for side, suffix in PAIRS:
            thigh, calf, foot = (k + suffix for k in ("thigh", "calf", "foot"))
            start = hip + offsets[side]
            end = Vector(self.feet[side][i])
            upper, lower = o[calf] - o[thigh], o[foot] - o[calf]
            pole = q[thigh] @ Vector((0, -1, 0))
            joint = knee(start, end, pole, upper.length, lower.length)
            q[thigh] = align(q[thigh], upper, joint - start)
            q[calf] = align(q[calf], lower, end - joint)
        for name, value in q.items():
            parent = b[name].parent
            parent_q = (
                q[parent.name]
                if parent and parent.name in q
                else Matrix.Identity(3).to_quaternion()
            )
            rest = self.rest[name]
            b[name].rotation_mode = "QUATERNION"
            b[name].rotation_quaternion = (
                rest.inverted() @ parent_q.inverted() @ value @ rest
            )
        pivot = o["pelvis"] + q["pelvis"] @ (self.origin_hip - o["pelvis"])
        basis = Matrix.Rotation(heading, 4, "Z")
        self.actor.root.matrix_world = (
            Matrix.Translation(Vector(world)) @ basis @ Matrix.Translation(hip - pivot)
        )


def layout(kind, performer):
    hips, r, p = performer.hips, performer.r, performer.p
    samples = np.arange(len(hips))
    if kind == "lean":
        excursion = np.linalg.norm((p["Head"] - p["Hips"])[:, :2], axis=1)
        first = int(np.clip(np.argmax(excursion) - 75, 0, len(samples) - 151))
        samples = samples[first : first + 151]
    pts = hips[samples]
    facing = r["Hips"][samples] @ np.array([0.0, -1.0, 0.0])
    heading = -yaw(np.mean(facing, axis=0))
    if kind in ("desk", "desk_turn"):
        seated = pts[:, 2] < np.percentile(pts[:, 2], 10) + 0.035
        heading = -yaw(np.mean(facing[seated], axis=0))
    floor = -1.38
    target = np.array([0.0, 1.43])
    chair = None
    if kind in ("walk", "turn") or kind in HALL and kind != "stay":
        drift = pts[-1] - pts[0]
        aim = {
            "walk": 0.27,
            "turn": 0.12,
            "leave": np.pi,
            "approach": np.pi,
            "enter": 0.0,
            "pass": np.pi / 2,
            "fast": np.pi / 2,
            "stop": np.pi / 2,
            "cross": np.pi / 2,
        }[kind]
        heading = aim - yaw(drift)
    path = pts @ rotation(2, heading).T
    middle = (path.min(axis=0) + path.max(axis=0))[:2] / 2
    offset = target - middle
    if kind in ("desk", "desk_turn"):
        sitting = path[:, 2] < np.percentile(path[:, 2], 10) + 0.035
        seat = np.median(path[sitting], axis=0)
        offset = target - seat[:2]
        offset[1] += max(0.0, 1.02 - np.min(path[:, 1] + offset[1]))
        chair = (*(seat[:2] + offset), float(seat[2] - 0.095))
        floor = -1.30
    elif kind == "lean":
        offset = np.array([0.0, 1.74]) - middle
        floor = -1.49
    elif kind == "step":
        offset = np.array([0.0, 2.15]) - middle
        floor = -1.49
    elif kind in ("walk", "turn"):
        offset = np.array([-0.13, 1.42]) - path[-1, :2]
        floor = -1.48
    elif kind in HALL:
        floor = -1.47
        if kind in ("pass", "fast", "stop"):
            offset = np.array([0.0, PORTAL + 0.77]) - (
                path[-1, :2] if kind == "stop" else middle
            )
        elif kind == "cross":
            offset = np.array([0.0, 2.05]) - middle
        elif kind == "stay":
            offset = np.array([-middle[0], PORTAL - 0.65 - path[:, 1].max()])
        elif kind == "approach":
            offset = np.array([0.0, PORTAL - 0.38]) - path[-1, :2]
            too_close = np.flatnonzero(path[:, 1] + offset[1] < 0.9)
            if len(too_close):
                first = too_close[-1] + 1
                path, samples = path[first:], samples[first:]
            if len(path) < 30:
                raise ValueError("Insufficient approach")
        else:
            offset = np.array([0.0, PORTAL]) - middle
    world = (*offset, floor)
    xy = path[:, :2] + offset
    signs = np.sign(xy[:, 1] - PORTAL)
    events = []
    if kind in HALL:
        for i in np.flatnonzero(np.diff(signs) != 0):
            a, c = xy[i], xy[i + 1]
            fraction = (PORTAL - a[1]) / (c[1] - a[1])
            x = a[0] + fraction * (c[0] - a[0])
            if abs(x) > HALF_WIDTH - 0.24:
                raise ValueError("Insufficient portal clearance")
            events.append(
                {
                    "sample": int(i + 1),
                    "fraction": float(fraction),
                    "x": float(x),
                    "direction": "exit" if c[1] > a[1] else "entry",
                }
            )
        expected = {"leave": ["exit"], "enter": ["entry"]}.get(kind, [])
        if [e["direction"] for e in events] != expected:
            raise ValueError("Scenario does not match the measured crossing")
        if np.any(
            (np.abs(xy[:, 1] - PORTAL) < 0.24) & (np.abs(xy[:, 0]) > HALF_WIDTH - 0.24)
        ):
            raise ValueError("Wall collision")
    return samples, world, float(heading), chair, xy, events


def take(kind, build, room):
    import bpy
    from studio import setup_lighting

    uid = {**SOLO, **HALL}[kind]
    a = build("RUBY", rigged=True)
    performer = Performer(a, uid, 6 if kind == "fast" else 4)
    samples, world, heading, chair, _xy, events = layout(kind, performer)
    room(world[2], chair, kind in HALL)
    setup_lighting(bpy.context.scene, (0.0, 2.85 if kind in HALL else 1.65, 0.05))
    lead = 30
    trail = 30 if kind not in ("pass", "fast") else 0
    if kind in ("pass", "fast"):
        lead = 0
    n = lead + len(samples) + trail
    refs = {
        0: [(0.0, 0.0, 1.0)],
        lead + len(samples) // 2: [(-8.0, 9.0, 1.0)],
        n - 1: [(9.0, -5.0, 1.5)],
    }
    if kind == "desk":
        low = lead + int(np.argmin(performer.p["Head"][samples, 2]))
        refs.setdefault(low, []).append((0.0, -24.0, 1.0))
    receipt = dict(
        performer.receipt,
        identity="RUBY",
        lead_frames=lead,
        trail_frames=trail,
        source_rows=(1 + performer.receipt["stride"] * samples).tolist(),
        scenario=kind,
    )
    if kind in HALL:
        receipt.update(
            portal={"y": PORTAL, "half_width": HALF_WIDTH},
            events=[
                {
                    "direction": e["direction"],
                    "frame_index": e["sample"] + lead,
                    "crossing_t_s": (e["sample"] + lead - 1 + e["fraction"]) / 30,
                }
                for e in events
            ],
        )

    def move(i):
        j = min(len(samples) - 1, max(0, i - lead))
        performer.apply(int(samples[j]), world, heading)
        if i < lead:
            return "initial_hold"
        if i >= lead + len(samples):
            return "final_hold"
        return kind

    return {"ADMIN": a}, n, move, refs, receipt
