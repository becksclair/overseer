"""Use MPFB game_engine skeleton and weights with a fitted MakeHuman mesh."""

import json
import os
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

HERE = Path(os.environ["SIM_HOME"]) / "character"


def _armature(actor, vertices):
    def joint(spec):
        if spec["strategy"] == "CUBE":
            return actor.joints[spec["cube_name"]]
        if spec["strategy"] == "MEAN":
            return Vector(vertices[spec["vertex_indices"]].mean(axis=0))
        raise ValueError(spec["strategy"])

    rig = json.loads((HERE / "rig.game_engine.json").read_text())
    data = bpy.data.armatures.new(actor.root.name + ".rig")
    armature = bpy.data.objects.new(data.name, data)
    bpy.context.collection.objects.link(armature)
    armature.parent = actor.root
    objects = bpy.context.view_layer.objects
    previous = objects.active
    objects.active = armature
    bpy.ops.object.mode_set(mode="EDIT")
    try:
        for name, spec in rig.items():
            b = data.edit_bones.new(name)
            b.head, b.tail = joint(spec["head"]), joint(spec["tail"])
            b.roll = spec["roll"]
            b.use_local_location = spec["use_local_location"]
            b.use_inherit_rotation = spec["use_inherit_rotation"]
            b.inherit_scale = spec["inherit_scale"]
        for name, spec in rig.items():
            if spec["parent"]:
                b = data.edit_bones[name]
                b.parent = data.edit_bones[spec["parent"]]
                b.use_connect = spec["use_connect"]
    finally:
        bpy.ops.object.mode_set(mode="OBJECT")
        objects.active = previous
    return armature


def _skin(mesh, armature, weights, names):
    # Extrapolated proxy triangles may have negative barycentric components.
    # Deform weights must be nonnegative and sum to one per vertex.
    weights = np.maximum(weights, 0)
    totals = weights.sum(axis=1, keepdims=True)
    if np.any(totals <= 0):
        raise ValueError(f"Unweighted vertices on {mesh.name}")
    weights /= totals
    for name, column in zip(names, weights.T):
        indices = np.flatnonzero(column)
        if not len(indices):
            continue
        group = mesh.vertex_groups.new(name=name)
        full = indices[column[indices] == 1]
        if len(full):
            group.add(full.tolist(), 1, "REPLACE")
        for index in indices[column[indices] < 1].tolist():
            group.add([index], float(column[index]), "REPLACE")
    mod = mesh.modifiers.new("Skin", "ARMATURE")
    mod.object = armature


def bind(actor, vertices, bindings):
    """Fit the rig to the morphed mesh and transfer helper weights to clothes."""
    armature = _armature(actor, vertices)
    weights = json.loads((HERE / "weights.game_engine.json").read_text())["weights"]
    names = list(weights)
    base = np.zeros((len(vertices), len(names)), dtype=np.float32)
    for i, rows in enumerate(weights.values()):
        if rows:
            indices, values = zip(*rows)
            base[list(indices), i] = values
    for label, (obj, used, mapping) in bindings.items():
        if label == "skin":
            derived = base[used]
        elif label in ("hair", "eyes", "brows", "lashes"):
            derived = np.zeros((len(used), len(names)), dtype=np.float32)
            derived[:, names.index("head")] = 1
        else:
            refs = mapping[used, :3].astype(int)
            derived = np.einsum("ijk,ij->ik", base[refs], mapping[used, 3:6])
        _skin(obj, armature, derived, names)
    bpy.context.view_layer.update()
    for marker in (actor.head, actor.face):
        matrix = marker.matrix_world.copy()
        marker.parent = armature
        marker.parent_type = "BONE"
        marker.parent_bone = "head"
        marker.matrix_world = matrix
    actor.armature = armature
    actor.bones = {bone.name: bone for bone in armature.pose.bones}
    bpy.context.view_layer.update()
