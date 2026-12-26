"""scene.pak and rays.pak for the blocks app: cook.py OUT"""
import pathlib
import struct
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tools"))
import rays
import scenepack as sp

pack = sp.Pack()
image = np.zeros((32, 128, 4), "u1")
image[..., 0] = 255
image[4:28, 4:124, 1:] = 40
image[10:22, 8:120:4, 1:] = 230
pack.texture("hud", sp.swizzle(image).tobytes(), 128, 32, sp.ARGB8, repeat=False)
pack.layout("solid", 24, [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (3, 12, 4, "u8n"), (5, 16, 4, "u8n")])
depth = {"depth": ("depth_part", "depth")}
block = pack.material("block", "solid", {"forward": ("block", "block"), "forward3": ("block", "block3"), "mirror": ("block", "mirror"), **depth})
floor = pack.material("floor", "solid", {"forward": ("block", "floor"), "forward3": ("block", "floor3"), **depth})
node = pack.material("node", "solid", {"forward": ("node", "shiny"), "mirror": ("node", "mirror"), "depth": ("depth_node", "depth")})

sky = pack.material("sky", "solid", {"forward": ("sky", "sky"), "mirror": ("sky", "skym")}, flags=["sky", "two_sided", "no_shadow", "no_prepass", "no_depth_write"])


def box(center, half, color, material, lamp=1.0):
    p, n, idx = [], [], []
    for axis in range(3):
        for sign in (-1, 1):
            u, v = [(1, 2), (2, 0), (0, 1)][axis]
            base = len(p)
            for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                q = np.zeros(3)
                q[axis], q[u], q[v] = sign, a, b
                p.append(q * half)
                m = np.zeros(3)
                m[axis] = sign
                n.append(m)
            face = [0, 1, 2, 0, 2, 3] if sign > 0 else [0, 2, 1, 0, 3, 2]
            idx += [base + i for i in face]
    unit = float(max(half)) / 32000
    raw = b""
    for q, m in zip(np.array(p), np.array(n)):
        raw += struct.pack(">4hI4B4B4x", *np.rint(q / unit).astype(int), 0, int(sp.cmp_normals(m)), *color, 255, int(lamp * 255), 0, 0, 0)
    pack.part(center, unit, half, material, pack.add_vertices(raw), [(pack.add_indices(idx), 36)], lights=[0, 1])


rng = np.random.default_rng(4)
box((0, -0.5, 0), (30, 0.5, 30), (150, 150, 155), floor)
for i in range(60):
    x, y = rng.uniform(-22, 22, 2)
    h = rng.uniform(0.3, 2.2)
    box((x, h, -y), (0.5, h, 0.5), rng.integers(60, 230, 3), block, 0.6)
pack.model("world", 0, len(pack.parts), 40)
first = len(pack.parts)
box((0, 0, 0), (0.45, 0.45, 0.45), (255, 255, 255), node)
pack.model("spinner", first, 1, 0.8)
box((0, 0, 0), (1, 1, 1), (255, 255, 255), sky)
pack.model("sky", first + 1, 1, 1e6)
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
print(pack.write(out / "scene.pak"))
# What the SPUs trace: the same boxes. Open sky is all the light baked here.
points, albedo, channels = [], [], []
for part, name, place, vertex in rays.still(out / "scene.pak", 0):
    points.append(place)
    albedo.append(np.rint(np.sqrt(vertex[..., 12:15] / 255) * 255).astype("u1"))
    light = np.zeros((len(place), 3, rays.CHANNELS), "u1")
    light[..., 0] = 255
    channels.append(light)
print("rays", rays.write(out / "rays.pak", *map(np.concatenate, (points, albedo, channels))))
