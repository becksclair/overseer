"""Independent stills with the red-haired adult identities, no real inputs."""

import sys
from math import radians
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from character import HERE, _object, build_character
from studio import setup_lighting

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 8
scene.cycles.use_denoising = False
scene.cycles.max_bounces = 1
scene.cycles.transparent_max_bounces = 20
scene.render.threads_mode = "FIXED"
scene.render.threads = 2
scene.render.resolution_x = 640
scene.render.resolution_y = 480
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "JPEG"
scene.render.image_settings.quality = 96
scene.view_settings.view_transform = "AgX"
scene.view_settings.look = "AgX - Medium High Contrast"
camera = _object("Camera", bpy.data.cameras.new("Camera"))
camera.data.sensor_fit = "HORIZONTAL"
camera.data.angle = radians(51.2)
camera.rotation_euler = (radians(90), 0, 0)
scene.camera = camera
focus = Vector((0, 0, 1.6))
requested = sys.argv[sys.argv.index("--") + 1 :]
revised = "revised" in requested
if revised:
    requested.remove("revised")
setup_lighting(scene, focus, original=not revised)
camera.location = focus + Vector((0, -0.92, -0.052))
actors = {
    name: build_character(
        name if revised or name != "RUBY" else "RUBY_OCCLUDED", rigged=True
    )
    for name in ("RUBY", "ROSE")
}
centers = {
    name: actor.face.matrix_world.translation.copy() for name, actor in actors.items()
}
output = HERE / "probe"
output.mkdir(exist_ok=True)
frames = [("06_ruby", "RUBY", 0), ("07_ruby_turn", "RUBY", 17), ("08_rose", "ROSE", 0)]
if revised:
    frames = [
        ("09_ruby_clear", "RUBY", 0),
        ("10_ruby_clear_turn", "RUBY", 17),
        ("11_rose_clear", "ROSE", 0),
    ]
for frame, identity, yaw in frames:
    if requested and str(int(frame[:2])) not in requested:
        continue
    for name, actor in actors.items():
        for mesh in actor.meshes:
            mesh.hide_render = name != identity
    actors[identity].root.matrix_world = (
        Matrix.Translation(focus)
        @ Matrix.Rotation(radians(yaw), 4, "Z")
        @ Matrix.Translation(-centers[identity])
    )
    bpy.context.view_layer.update()
    scene.render.filepath = str(output / f"{frame}.jpg")
    bpy.ops.render.render(write_still=True)
