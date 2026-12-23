"""Small no-render staging checks. Does not report motion samples."""

import bpy
import numpy as np
from mathutils import Vector
from motion import HALF_WIDTH, HALL, PORTAL, SOLO, Performer, layout


def audit(build, truth):
    actor = build("RUBY", rigged=True)
    actor.local_face = (
        actor.bones["head"].matrix.inverted() @ actor.face.matrix_world.translation
    )
    actor.local_marker = (
        actor.bones["head"].matrix.inverted() @ actor.head.matrix_world.translation
    )
    failures = []
    for kind, uid in {**SOLO, **HALL}.items():
        try:
            check(kind, uid, actor, truth)
        except (ValueError, AssertionError) as error:
            print("FAIL", kind, str(error))
            failures.append(kind)
    assert not failures, failures


def check(kind, uid, actor, truth):
    player = Performer(actor, uid, 6 if kind == "fast" else 4)
    samples, world, heading, _chair, xy, events = layout(kind, player)
    if kind in HALL:
        assert (
            xy[:, 1] < (4.48 if kind in ("pass", "fast", "stop") else 4.68)
        ).all(), kind + " back wall"
        assert (xy[:, 1] > 0.6).all(), kind + " near wall"
        assert (abs(xy[:, 0]) < 2.77).all(), kind + " side wall"
        if kind in ("pass", "fast", "stop"):
            assert (xy[:, 1] > PORTAL).all() and (abs(xy[:, 0]) < HALF_WIDTH).any()
            assert (abs(xy[-1, 0]) < HALF_WIDTH) == (kind == "stop")
        if kind in ("stay", "approach", "cross"):
            assert (xy[:, 1] < PORTAL).all()
    else:
        assert np.min(xy[:, 1]) > 0.65 and np.max(xy[:, 1]) < 4.68, kind + " room depth"
    checks = {0, len(samples) // 2, len(samples) - 1}
    for e in events:
        checks.update((e["sample"] - 1, e["sample"]))
    for j in sorted(checks):
        player.apply(int(samples[j]), world, heading)
        bpy.context.view_layer.update()
        for side, suffix in (("Left", "_l"), ("Right", "_r")):
            name = "clavicle" + suffix
            bone = actor.bones[name]
            expected = player.r[side + "Shoulder"][int(samples[j])] @ np.asarray(
                player.vec[name]
            )
            assert (
                np.linalg.norm(np.asarray(bone.tail - bone.head) - expected) < 1e-5
            ), kind + " shoulder transfer"
        entry = truth(actor, bpy.context.evaluated_depsgraph_get())
        assert np.linalg.norm(np.array(entry["root_xyz"][:2]) - xy[j]) < 1e-5, (
            kind + " root mismatch"
        )
        x, y, z = entry["head_xyz"]
        assert y > 0.3 and world[2] + 0.5 < z < world[2] + 2.5
        if kind in ("walk", "desk", "step") and j == 0:
            direction = (
                actor.armature.matrix_world.to_quaternion()
                @ actor.bones["head"].matrix.to_quaternion()
                @ player.rest["head"].inverted()
            ) @ Vector((0, -1, 0))
            assert direction.dot(-Vector((x, y, z)).normalized()) > 0.7, (
                kind + " acquisition orientation"
            )
            assert abs(x / y) < 0.44 and abs(z / y) < 0.34, (
                kind + " acquisition outside view"
            )
    print(
        "PASS",
        kind,
        "motion frames",
        len(samples),
        "sparse rig checks",
        len(checks),
        "crossings",
        len(events),
    )
