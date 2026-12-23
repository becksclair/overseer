"""Build clothed fictional adults from verified MakeHuman assets, in Blender."""

import gzip
import os
from dataclasses import dataclass
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

HERE = Path(os.environ["SIM_HOME"]) / "character"
SYSTEM = HERE / "system"


@dataclass
class Actor:
    root: bpy.types.Object
    meshes: tuple
    head: bpy.types.Object
    face: bpy.types.Object
    joints: dict
    armature: bpy.types.Object | None = None
    bones: dict | None = None


def _obj(path):
    vertices, uv, groups = [], [], {}
    group = "default"
    with path.open() as f:
        for line in f:
            if line.startswith("v "):
                vertices.append(line.split()[1:4])
            elif line.startswith("vt "):
                uv.append(line.split()[1:3])
            elif line.startswith("g "):
                group = line.split()[1]
            elif line.startswith("f "):
                corners = [
                    tuple(int(i) - 1 for i in c.split("/")[:2])
                    for c in line.split()[1:]
                ]
                groups.setdefault(group, []).append(tuple(zip(*corners)))
    return np.array(vertices, dtype=float), np.array(uv, dtype=np.float32), groups


def _fit(part, base, *, mappings=None, label=None):
    header, data = part.with_suffix(".mhclo").read_text().split("verts 0")
    geometry, _, deletion = data.partition("delete_verts")
    scale = np.ones(3)
    for line in header.splitlines():
        if line.startswith(("x_scale ", "y_scale ", "z_scale ")):
            axis, a, b, d = line.split()
            i = "xyz".index(axis[0])
            scale[i] = abs(base[int(a), i] - base[int(b), i]) / float(d)
    records = []
    for line in geometry.splitlines():
        if line.startswith("material "):
            continue
        if line.strip().isdigit():
            # A direct binding is an exact copy of one base vertex.
            line = f"{line.strip()} 0 0 1 0 0 0 0 0"
        records.append(line)
    m = np.loadtxt(records)
    if mappings is not None:
        mappings[label] = m
    points = (
        np.einsum("ijk,ij->ik", base[m[:, :3].astype(int)], m[:, 3:6])
        + scale * m[:, 6:]
    )
    hidden = set()
    tokens = iter(deletion.split())
    start = None
    for item in tokens:
        if item == "-":
            if start is None:
                raise ValueError("Missing range start")
            hidden.update(range(start, int(next(tokens)) + 1))
        else:
            start = int(item)
            hidden.add(start)
    original, uv, groups = _obj(part.with_suffix(".obj"))
    assert points.shape == original.shape
    return (points, uv, [face for g in groups.values() for face in g]), hidden


def _material(path, cutout):
    mat = bpy.data.materials.new(path.stem)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    link = mat.node_tree.links.new
    nodes.clear()
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = bpy.data.images.load(str(path), check_existing=True)
    bsdf = nodes.new("ShaderNodeBsdfDiffuse")
    link(tex.outputs["Color"], bsdf.inputs["Color"])
    shader = bsdf.outputs[0]
    if cutout:
        mix = nodes.new("ShaderNodeMixShader")
        mask = nodes.new("ShaderNodeMath")
        mask.operation = "GREATER_THAN"
        mask.inputs[1].default_value = 0.32
        link(tex.outputs["Alpha"], mask.inputs[0])
        link(mask.outputs[0], mix.inputs[0])
        link(nodes.new("ShaderNodeBsdfTransparent").outputs[0], mix.inputs[1])
        link(shader, mix.inputs[2])
        shader = mix.outputs[0]
    link(shader, nodes.new("ShaderNodeOutputMaterial").inputs[0])
    return mat


def _object(name, data=None, parent=None):
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.parent = parent
    return obj


def _mesh(root, label, geometry, material, transform, bindings=None, mapping=None):
    v, uv, faces = geometry
    polys, corners = zip(*faces)
    used, remap = np.unique(np.concatenate(polys), return_inverse=True)
    remap = iter(remap.tolist())
    mesh = bpy.data.meshes.new(root.name + "." + label)
    mesh.from_pydata(
        transform(v[used]).tolist(), [], [[next(remap) for _ in poly] for poly in polys]
    )
    mesh.uv_layers.new().data.foreach_set("uv", uv[np.concatenate(corners)].ravel())
    mesh.polygons.foreach_set("use_smooth", np.ones(len(polys), dtype=bool))
    mesh.materials.append(material)
    mesh.update()
    obj = _object(mesh.name, mesh, root)
    if bindings is not None:
        bindings[label] = (obj, used, mapping)
    return obj


def build_character(identity, *, rigged=False):
    """Return a dressed Actor in meters, standing at origin, facing -Y."""
    partial = identity == "RUBY_OCCLUDED"
    if partial:
        identity = "RUBY"
    morph, age, outfit, hair, eye, skin = {
        "RUBY": (
            "caucasian-female",
            0.18,
            "female_casualsuit01",
            "bob02" if partial else "ponytail01",
            "green",
            "young_caucasian_female2/young_lightskinned_female_diffuse2.png",
        ),
        "ROSE": (
            "asian-female",
            0.55,
            "female_casualsuit01",
            "ponytail01",
            "brown",
            "middleage_asian_female/middleage_lightskinned_female_diffuse2.png",
        ),
    }[identity]
    v, uv, groups = _obj(HERE / "base.obj")
    targets = {f"{morph}-young": 1 - age, f"{morph}-old": age}
    if identity == "RUBY":
        targets.update(
            {
                "head-oval": 0.55,
                "chin-prominent-incr": 0.35,
                "nose-curve-concave": 0.38,
                "mouth-lowerlip-volume-incr": 0.32,
                "mouth-angles-up": 0.16,
            }
        )
        brow = "eyebrow003"
    else:
        targets.update(
            {
                "head-diamond": 0.6,
                "head-scale-horiz-incr": 0.38,
                "chin-width-incr": 0.42,
                "nose-curve-convex": 0.44,
                "mouth-scale-horiz-decr": 0.28,
            }
        )
        brow = "eyebrow005"
    for target, factor in targets.items():
        with gzip.open(HERE / f"{target}.target.gz") as f:
            delta = np.loadtxt(f)
        v[delta[:, 0].astype(int)] += factor * delta[:, 1:]
    parts, mappings, bindings = {}, {}, {}
    hidden = set()
    for label, src, tex, cutout in [
        (
            "outfit",
            f"clothes/{outfit}/{outfit}",
            f"clothes/{outfit}/{outfit}_diffuse.png",
            False,
        ),
        (
            "shoes",
            "clothes/shoes01/shoes01",
            "clothes/shoes01/shoes01_diffuse.png",
            False,
        ),
        ("eyes", "eyes/high-poly/high-poly", f"eyes/materials/{eye}_eye.png", True),
        ("brows", f"eyebrows/{brow}/{brow}", f"eyebrows/{brow}/{brow}.png", True),
        (
            "hair",
            f"hair/{hair}/{hair}",
            f"hair/{hair}/{hair}_diffuse.png",
            True,
        ),
    ]:
        geo, mask = _fit(SYSTEM / src, v, mappings=mappings, label=label)
        parts[label] = geo, _material(SYSTEM / tex, cutout)
        hidden.update(mask)
    lashes = SYSTEM / "eyelashes/eyelashes02/eyelashes02"
    geo, mask = _fit(lashes, v, mappings=mappings, label="lashes")
    parts["lashes"] = geo, _material(lashes.with_suffix(".png"), True)
    hidden.update(mask)
    body = [face for face in groups["body"] if hidden.isdisjoint(face[0])]
    parts["skin"] = (v, uv, body), _material(SYSTEM / "skins" / skin, False)
    from studio import finish_materials

    finish_materials(parts, "RUBY_OCCLUDED" if partial else identity)
    floor = parts["shoes"][0][0][:, 1].min()
    suit = parts["outfit"][0][0][:, 1]
    if not (hidden and suit.min() < floor + 4 and suit.max() > floor + 12):
        raise ValueError("Missing full outfit coverage")

    def transform(points):
        return (points[:, [0, 2, 1]] - [0, 0, floor]) * [0.1, -0.1, 0.1]

    joints = {}
    for group, faces in groups.items():
        if group.startswith("joint-"):
            indices = np.unique(np.concatenate([f[0] for f in faces]))
            joints[group] = Vector(transform(v[indices]).mean(axis=0))
    root = _object("RUBY_OCCLUDED" if partial else identity)
    meshes = tuple(
        _mesh(root, label, geo, mat, transform, bindings, mappings.get(label))
        for label, (geo, mat) in parts.items()
    )
    head = _object(root.name + ".head", parent=root)
    face = _object(root.name + ".face", parent=root)
    mid = (joints["joint-l-eye"] + joints["joint-r-eye"]) / 2
    head.location = (0, joints["joint-head"].y, mid.z)
    face.location = mid + Vector((0, -0.015, -0.025))
    bpy.context.view_layer.update()
    actor = Actor(root, meshes, head, face, joints)
    if rigged:
        from character_rig import bind

        bind(actor, transform(v), bindings)
    return actor
