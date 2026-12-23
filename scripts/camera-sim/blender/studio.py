"""Soft indoor illumination and textured materials for the second probe."""

import bpy
from mathutils import Vector


def finish_materials(parts, identity):
    for label in ("hair", "skin", "eyes", "brows", "outfit"):
        mat = parts[label][1]
        nodes = mat.node_tree.nodes
        link = mat.node_tree.links.new
        tex = next(n for n in nodes if n.type == "TEX_IMAGE")
        bsdf = next(n for n in nodes if n.type == "BSDF_DIFFUSE")
        color = tex.outputs["Color"]
        if label in ("hair", "brows"):
            ramp = nodes.new("ShaderNodeValToRGB")
            stops = ramp.color_ramp.elements
            if label == "brows":
                stops[0].color, stops[1].color = (
                    (0.035, 0.008, 0.004, 1),
                    (0.26, 0.060, 0.025, 1),
                )
            elif identity == "RUBY_OCCLUDED":
                stops[0].color, stops[1].color = (
                    (0.048, 0.004, 0.002, 1),
                    (0.86, 0.18, 0.042, 1),
                )
                stops.new(0.29).color = (0.36, 0.047, 0.012, 1)
            elif identity == "RUBY":
                stops[0].color, stops[1].color = (
                    (0.062, 0.007, 0.002, 1),
                    (0.78, 0.168, 0.036, 1),
                )
                stops[1].position = 0.26
                stops.new(0.052).color = (0.36, 0.053, 0.012, 1)
            else:
                stops[0].color, stops[1].color = (
                    (0.036, 0.003, 0.002, 1),
                    (0.65, 0.098, 0.032, 1),
                )
                stops[1].position = 0.25
                stops.new(0.055).color = (0.205, 0.021, 0.009, 1)
            link(color, ramp.inputs["Fac"])
            color = ramp.outputs["Color"]
        if label == "outfit" and identity == "ROSE":
            tint = nodes.new("ShaderNodeMixRGB")
            tint.blend_type = "MULTIPLY"
            tint.inputs[0].default_value = 0.8
            tint.inputs[2].default_value = (0.31, 0.75, 0.91, 1)
            link(color, tint.inputs[1])
            color = tint.outputs[0]
        if label in ("skin", "hair", "eyes"):
            surface = nodes.new("ShaderNodeBsdfPrincipled")
            surface.inputs["Roughness"].default_value = {
                "skin": 0.53,
                "eyes": 0.17,
                "hair": 0.42,
            }[label]
            surface.inputs["Specular IOR Level"].default_value = 0.32
            link(color, surface.inputs["Base Color"])
            destination = bsdf.outputs[0].links[0].to_socket
            link(surface.outputs[0], destination)
            nodes.remove(bsdf)
        else:
            link(color, bsdf.inputs[0])


def setup_lighting(scene, focus, *, original=False):
    """Call once for the room. Keep the lights fixed as actors move."""
    focus = Vector(focus)
    world = bpy.data.worlds.new("Studio ambient")
    scene.world = world
    world.use_nodes = True
    background = world.node_tree.nodes.get("Background")
    background.inputs["Color"].default_value = (0.38, 0.45, 0.55, 1)
    background.inputs["Strength"].default_value = 0.48
    world.cycles.sampling_method = "NONE"
    lights = []
    for name, offset, power, rgb, diameter in [
        ("Window", (-1.15, -1.55, 0.87), 135, (1, 0.9, 0.8), 1.65),
        ("Bounce", (1.2, -1.1, 0.4), 63, (0.83, 0.91, 1), 1.8),
        ("Hair light", (0.8, 0.87, 0.78), 80, (1, 0.79, 0.59), 1.2),
    ]:
        data = bpy.data.lights.new(name, "AREA")
        data.energy, data.color, data.shape, data.size = power, rgb, "DISK", diameter
        obj = bpy.data.objects.new(name, data)
        scene.collection.objects.link(obj)
        obj.location = focus + Vector(offset)
        obj.rotation_euler = Vector(offset).to_track_quat("Z", "Y").to_euler()
        lights.append(obj)
    if not original:
        for index, obj in enumerate(lights):
            obj.data.size *= 1.22
            obj.data.energy *= (0.68, 0.47, 0.68)[index]
        background.inputs["Strength"].default_value = 0.35
        scene.view_settings.exposure = -0.48
    return lights
