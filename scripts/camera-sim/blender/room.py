"""Original procedural office. All spatial units in metres."""

import bpy


def obj(name, data):
    item = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(item)
    return item


def studio(scene, samples):
    r = scene.render
    r.engine = "CYCLES"
    c = scene.cycles
    c.device = "CPU"
    c.samples = samples
    c.use_denoising = c.use_adaptive_sampling = False
    c.seed = 11
    c.max_bounces = 1
    c.transparent_max_bounces = 20
    r.threads_mode = "FIXED"
    r.threads = 2
    r.fps = 30
    r.resolution_percentage = 100
    r.use_persistent_data = True
    r.use_motion_blur = False
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.compression = 12
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.28, 0.34, 0.41)
    scene.world.cycles.sampling_method = "NONE"
    cam = obj("Camera", bpy.data.cameras.new("Camera"))
    cam.data.sensor_fit = "HORIZONTAL"
    cam.data.clip_start = 0.025
    scene.camera = cam


def room(floor, chair=None, hallway=False):
    palette = {}

    def material(color):
        if color not in palette:
            mat = bpy.data.materials.new("Office")
            mat.use_nodes = True
            tree = mat.node_tree
            tree.nodes.clear()
            shader = tree.nodes.new("ShaderNodeBsdfDiffuse")
            shader.inputs["Color"].default_value = (*color, 1)
            tree.links.new(
                shader.outputs[0], tree.nodes.new("ShaderNodeOutputMaterial").inputs[0]
            )
            palette[color] = mat
        return palette[color]

    def box(name, x, y, z, w, d, h, color, bevel=0, shadow=True):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(
            [
                (i * w / 2, j * d / 2, k * h / 2)
                for k in (-1, 1)
                for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))
            ],
            [],
            [
                (0, 3, 2, 1),
                (4, 5, 6, 7),
                (0, 1, 5, 4),
                (1, 2, 6, 5),
                (2, 3, 7, 6),
                (3, 0, 4, 7),
            ],
        )
        mesh.materials.append(material(color))
        item = obj(name, mesh)
        item.location = (x, y, z + floor)
        item.visible_shadow = shadow
        if bevel:
            edge = item.modifiers.new("Edges", "BEVEL")
            edge.width, edge.segments = bevel, 3
        return item

    cream, ash, oak = (0.74, 0.68, 0.56), (0.13, 0.21, 0.23), (0.46, 0.26, 0.12)
    dark, teal, ochre, red = (
        (0.045, 0.061, 0.077),
        (0.06, 0.32, 0.32),
        (0.83, 0.44, 0.12),
        (0.52, 0.15, 0.09),
    )
    box("Floor", 0, 2, -0.04, 7, 8, 0.08, (0.25, 0.18, 0.12))
    box("Back", 0, 5.04, 1.5, 6.2, 0.08, 3, cream)
    box("Ceiling", 0, 2, 3.04, 7, 8, 0.08, cream, shadow=False)
    for side in (-1, 1):
        box("Side", 3.04 * side, 2, 1.5, 0.08, 8, 3, (0.51, 0.60, 0.59), shadow=False)
    box("Trim", 0, 4.96, 0.07, 6, 0.06, 0.14, ash)
    for i in range(13):
        box("Slat", -2.95, 2.4, 0.84 + i * 0.135, 0.065, 2.1, 0.10, cream)
    for x in (-2.32, -1.03):
        box("Upright", x, 4.76, 1.09, 0.064, 0.39, 2.18, oak)
    for j in range(5):
        h = 0.18 + 0.49 * j
        box("Shelf", -1.68, 4.76, h, 1.36, 0.40, 0.047, oak, 0.005)
        for k in range(8 if j < 4 else 3):
            height = 0.19 + 0.037 * ((k * 3 + j) % 5)
            x = -2.21 + 0.093 * k + 0.32 * (j % 2)
            box(
                "Book",
                x,
                4.72,
                h + 0.024 + height / 2,
                0.085,
                0.25,
                height,
                (ash, teal, cream, ochre, red)[(k + 3 * j) % 5],
                0.004,
            )
    for x, z, w, h, color in (
        (1.38, 1.65, 1.12, 0.84, teal),
        (2.32, 1.57, 0.52, 1.0, red),
    ):
        box("Frame", x, 4.92, z, w, 0.06, h, dark, 0.012)
        box("Mat", x, 4.88, z, w - 0.06, 0.02, h - 0.06, cream)
        box("Print", x, 4.86, z, w - 0.21, 0.02, h - 0.21, color)
        box("Stripe", x, 4.84, z - 0.10, w - 0.21, 0.02, 0.08, ochre)
    box("Rug", 0.1, 2.65, 0.002, 3.9, 2.6, 0.004, ash)
    for x in (-1.71, 1.91):
        box("Border", x, 2.65, 0.005, 0.046, 2.6, 0.001, cream)
    if hallway:
        from motion import HALF_WIDTH, PORTAL

        half = HALF_WIDTH
        for sign in (-1, 1):
            box(
                "Partition",
                sign * (3 + half) / 2,
                PORTAL,
                1.5,
                3 - half,
                0.12,
                3,
                cream,
            )
            box(
                "Jamb",
                sign * (half + 0.036),
                PORTAL - 0.025,
                1.07,
                0.072,
                0.19,
                2.14,
                oak,
                0.008,
            )
        box("Lintel", 0, PORTAL, 2.57, 2 * half, 0.12, 0.86, cream)
        box("Casing", 0, PORTAL - 0.025, 2.18, 2 * half + 0.144, 0.19, 0.08, oak, 0.008)
        box("Threshold", 0, PORTAL, 0.008, 2 * half, 0.17, 0.012, oak)
        box(
            "Sliding door",
            -2 * half - 0.07,
            PORTAL - 0.10,
            1.06,
            2 * half,
            0.04,
            2.12,
            ash,
            0.008,
        )
    dx = 0 if chair else 2.1
    box("Desk", dx, 0.225, 0.714, 1.50, 0.72, 0.052, oak, 0.016)
    for side in (-1, 1):
        box("Trestle", dx + 0.675 * side, 0.22, 0.35, 0.052, 0.62, 0.70, dark, 0.009)
    box("Pad", dx, 0.37, 0.744, 0.55, 0.21, 0.008, dark, 0.004)
    box("Notebook", dx - 0.47, 0.36, 0.755, 0.23, 0.29, 0.03, teal, 0.009)
    if chair:
        x, y, h = chair
        box("Seat", x, y, h - 0.05, 0.50, 0.44, 0.10, ash, 0.04)
        box("Backrest", x, y + 0.26, h + 0.275, 0.50, 0.075, 0.61, ash, 0.03)
        for side in (-1, 1):
            box(
                "Support",
                x + side * 0.20,
                y,
                (h - 0.08) / 2,
                0.036,
                0.36,
                h - 0.08,
                dark,
                0.008,
            )
