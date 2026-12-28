"""rays.pak: the street as the PS3's SPUs trace it, from the finished scene.pak.

Channels of a corner's light, which ps3/look.ts prices for the hour: sky, first
and second sun, street circuit, manual lamp, glow of the circuit's lamps and of
the manual one. A lamp the shaders light by itself is folded into its circuit.
"""
import numpy as np

import bake
import rays
import world


def normals(raw):
    n = raw.copy().view(">u4")[..., 0].astype("i8")
    n = np.stack([(n << 53) >> 53, (n << 42) >> 53, (n << 32) >> 54], -1) / [1023, 1023, 511]
    return n / np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-9)


def build(out, level=5, most=0):
    lamps = np.fromfile(out / "lamps.bin", ">f4").reshape(-1, 6)
    points, albedo, channels = [], [], []
    for part, name, place, vertex in rays.still(out / "scene.pak", level, most):
        if name in ("cast", "water"):
            continue
        if name == "bed":                       # black, at the bottom of the joints
            points.append(place)
            albedo.append(np.zeros((len(place), 3, 3), "u1"))
            channels.append(np.zeros((len(place), 3, rays.CHANNELS), "u1"))
            continue
        color, a, b = (vertex[..., i: i + 4].astype("f4") / 255 for i in (16, 20, 24))
        n = normals(vertex[..., 8:12])
        lit = np.stack([a[..., 3] ** 2, b[..., 3] ** 2], -1) * world.LAMP
        for k, i in enumerate(part["light"][:3]):
            if i == 255:
                continue
            at, reach, cd, bank = lamps[i, :3], lamps[i, 3], lamps[i, 4], lamps[i, 5]
            d = at - place
            d2 = (d * d).sum(-1)
            facing = (d * n).sum(-1) / np.sqrt(np.maximum(d2, 1e-4))
            lit[..., int(bank < 0)] += bake.fall({"range": reach, "cd": cd}, d2) * facing.clip(0, 1) * b[..., k] / np.pi
        glow = color[..., 3:4] * (np.array(part["value"][:2]) > 0)
        points.append(place)
        albedo.append(vertex[..., 16:19])
        channels.append(np.concatenate([vertex[..., 20:23], world.root(lit, world.LAMP), np.rint(glow * 255).astype("u1")], -1))
    print("rays: triangles, nodes", *rays.write(out / "rays.pak", *map(np.concatenate, (points, albedo, channels))), flush=True)
