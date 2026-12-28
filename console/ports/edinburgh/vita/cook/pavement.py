"""Orthographic mipmapped bed beneath the individual setts and paving slabs.

Only the upward projection of the road materials is baked. The renderer still
lights wetness and reflections from the moving eye, including on the far LOD.
"""

import struct

import numpy as np
from assets import MATERIALS, write_texture
from building import interior
from city import CACHE, OUT, SRC, City, grid, street
from mesh import shade
from PIL import Image
from scipy.ndimage import maximum_filter

X, Y = -96, 280
WIDTH, HEIGHT = 192, 96
W, H = 4096, 2048
NX, NY = 128, 64


def albedo(city, mask):
    ids = np.flatnonzero(mask)
    light = np.load(CACHE / "light.npy")
    colors = np.zeros((len(ids), 3, 3), "f4")
    tags = city.tag[ids]
    maps = {}
    for name in ("flags", "road", "paving"):
        tag = city.tags.index(name)
        where = tags == tag
        colors[where] = shade(city, ids[where], MATERIALS.index(name), light) / 255.0
        texture = Image.open(SRC / f"{name}.jpg").convert("RGB")
        # Filter the fine grain that projects into one atlas texel.
        maps[tag] = 170 * (np.asarray(texture.resize((192, 192)), "f4") / 172) ** 0.74
    uv = city.uv[ids]
    scene = city.scene(mask)
    image = np.zeros((H, W, 3), "u1")
    for row in range(0, H, 64):
        v, u = np.mgrid[row : row + 64, :W].astype("f4").reshape(2, -1)
        origin = np.column_stack(
            [
                X + (u + 0.5) * (WIDTH / W),
                Y + (v + 0.5) * (HEIGHT / H),
                np.full_like(u, 110.0),
            ]
        )
        dirs = np.zeros_like(origin)
        dirs[:, 2] = -1
        hits = scene.run(origin, dirs, output=1)
        k = hits["primID"]
        a, b = hits["u"], hits["v"]
        bary = np.column_stack((1 - a - b, a, b))[:, :, None]
        tex = (uv[k] * bary).sum(1)
        tex[:, 1] *= -1
        ij = np.floor(np.nan_to_num(tex) * 192).astype("i4") % 192
        rgb = (colors[k] * bary).sum(1)
        for tag, pixels in maps.items():
            subset = tags[k] == tag
            p = ij[subset]
            rgb[subset] *= pixels[p[:, 1], p[:, 0]]
        rgb[k < 0] = 0
        image[row : row + 64] = rgb.reshape(-1, W, 3).clip(0, 255)
    # Fill narrow joints with a darkened neighbour, matching recessed grout.
    holes = image[:, :, 0] == 0
    image[holes] = maximum_filter(image, (5, 5, 1))[holes] * 0.62
    image[image[:, :, 0] == 0] = [52, 46, 43]
    return Image.fromarray(image)


def geometry():
    info, heights = grid("paving-height")
    v, u = np.mgrid[: NY + 1, : NX + 1].astype("f4")
    v /= NY
    u /= NX
    x, y = X + WIDTH * u, Y + HEIGHT * v
    i = np.rint((x - info["ox"]) * info["scale"]).astype(int)
    j = np.rint((y - info["oy"]) * info["scale"]).astype(int)
    z = heights[j, i] * 0.001 + 70
    verts = np.zeros((NY + 1, NX + 1, 8), "<i2")
    verts[:, :, :3] = np.rint(np.stack((x, y - 320, z - 86 - 0.145), -1) * 128)
    verts[:, :, 4:6] = np.stack((u, v), -1).astype("<f2").view("<i2")
    vtx = verts.view("u1")
    vtx[:, :, 12:16] = [249, 249, 249, 128]
    # Project the continuous probe atlas onto the far LOD, so light pools
    # and the moving sunlight survive the transition to the street bed.
    field = (OUT / "edrt-light.bin").read_bytes()
    _, w, h, x0, y0, step, count = struct.unpack_from("<4sII3fI", field)
    tex = np.frombuffer(field, "u1", w * h * 6, offset=28 + count * 20).reshape(h, w, 6)
    assert field[:4] == b"ELT2"
    bounced = np.frombuffer(
        field, "u1", w * h * 4, offset=28 + count * 20 + w * h * 8
    ).reshape(h, w, 4)
    tex = np.concatenate([tex, bounced], axis=2)
    coeff = tex[
        np.rint((y - y0) / step).astype(int).clip(0, h - 1),
        np.rint((x - x0) / step).astype(int).clip(0, w - 1),
    ]
    energy = coeff[:, :, 6:].astype("f4") / 510
    direct = coeff[:, :, 1:3] * [0.68, 0.42] / 255
    sun = ((direct ** (1 / 0.71) + energy[:, :, :2]) ** 0.71).clip(0, 1)
    vtx[:, :, 6:8] = np.rint(sun * 255).astype("u1")
    vtx[:, :, 15] = np.clip(
        128.0
        + 0.31 * coeff[:, :, 3]
        - 0.31 * coeff[:, :, 4]
        + 78 * (energy[:, :, 2] ** 0.82 - energy[:, :, 3] ** 0.82),
        0,
        255,
    ).astype("u1")
    ok = z > 70
    cells = ok[:-1, :-1] & ok[1:, :-1] & ok[:-1, 1:] & ok[1:, 1:]
    c = street()["court"]
    cells &= ~(
        (x[:-1, :-1] < c["x1"])
        & (x[1:, 1:] > c["x0"])
        & (y[:-1, :-1] < c["end"])
        & (y[1:, 1:] > c["start"])
    )
    jj, ii = np.nonzero(cells)
    indices = (
        (jj * (NX + 1) + ii)[:, None] + [0, 1, NX + 2, NX + 2, NX + 1, 0]
    ).astype("<u2")
    return verts.reshape(-1, 8), indices.ravel()


def build(city):
    texture = albedo(city, city.mask("road", "paving", "flags"))
    verts, indices = geometry()
    panels, faces = interior(city)
    with open(OUT / "edrt-ground.bin", "wb") as file:
        file.write(struct.pack("<4sII", b"EGR2", len(verts), len(indices)))
        file.write(verts.tobytes())
        file.write(indices.tobytes())
        file.write(struct.pack("<II", len(panels), len(faces)))
        file.write(panels.tobytes())
        file.write(faces.tobytes())
        write_texture(file, texture)
    print("Street bed", len(verts), "vertices", len(indices) // 3, "triangles")


if __name__ == "__main__":
    build(City())
