"""scene.pak: the tables and pictures all programs share. cook.py BAKED OUT GAME"""
import json
import os
import pathlib
import struct
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3] / "ps3/tools"))
import scenepack as sp


VITA = ".vita" if os.environ.get("CONSOLE") == "vita" else ""        # which of car.py's files


def grade(c):
    """The end of the game's develop.js for light that its shoulder has seen: Three's AgX, sRGB, the dyes."""
    to = np.array([[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0113], [0.0164, 0.0880, 0.8956]])
    back = np.array([[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]])
    into = np.array([[0.856627153315983, 0.0951212405381588, 0.0482516061458583],
                     [0.137318972929847, 0.761241990602591, 0.101439036467562],
                     [0.11189821299995, 0.0767994186031903, 0.811302368396859]])
    out = np.array([[1.1271005818144368, -0.11060664309660323, -0.016493938717834573],
                    [-0.1413297634984383, 1.157823702216272, -0.016493938717834257],
                    [-0.14132976349843826, -0.11060664309660294, 1.2519364065950405]])
    x = np.log2(np.maximum(c @ to.T @ into.T, 1e-10))
    x = np.clip((x + 12.47393) / (4.026069 + 12.47393), 0, 1)
    x = 15.5 * x**6 - 40.14 * x**5 + 31.96 * x**4 - 6.868 * x**3 + 0.4298 * x**2 + 0.1191 * x - 0.00232
    x = np.clip(np.maximum(x @ out.T, 0) ** 2.2 @ back.T, 0, 1)
    v = np.where(x <= 0.0031308, x * 12.92, 1.055 * x ** (1 / 2.4) - 0.055)
    lum = (v @ [0.2126, 0.7152, 0.0722])[..., None]
    c = ((lum + (v - lum) * 1.154) - 0.41) * 1.142 + 0.401
    join, black = 0.036, 0.024
    y = np.sqrt(join * join + 0.00271)
    slope = join / y
    p = np.maximum(c, join)
    q = p - c
    toe = np.sqrt(p * p + 0.00271) - slope * q / (1 + slope / (y - black) * q)
    t = np.clip((lum - 0.072) / (0.36 - 0.072), 0, 1)
    return np.clip(toe + (c - toe) * t * t * (3 - 2 * t), 0, 1)


def shoulder(c, strength):
    """What highlightShoulder does with light that is multiplied with the exposure already. How much glow is
    around a pixel is taken from its own light, as if its surroundings were like it."""
    def smooth(a, b, x):
        t = np.clip((x - a) / (b - a), 0, 1)
        return t * t * (3 - 2 * t)
    luma, most = c @ [0.213, 0.715, 0.072], c.max(-1)
    key = luma + (most - luma) * 0.37
    wide = smooth(0.028, 0.21, 0.027 + 0.5 * smooth(0.398, 1.31, most))
    gain = (1 + 17.9 * key * key) ** (-(0.301 + (0.644 - 0.301) * wide) * strength)
    x = key * gain
    hot = np.maximum(0, x - 1.51)
    line = 1 - hot * hot / np.maximum(0.001, x * (hot + 5.83 + (3.47 - 5.83) * wide))
    return c * (gain * line)[..., None]


def roots(v, most=1.0):
    return np.rint(np.sqrt(np.clip(v / most, 0, 1)) * 255).astype("u1")


def picture(pack, label, path, size):
    """A picture as DXT5, both ways a power of two."""
    image = Image.open(path).convert("RGBA").resize(size, Image.LANCZOS).transpose(Image.FLIP_TOP_BOTTOM)
    data, levels, (w, h) = b"", 0, size
    while min(w, h) >= 4:
        image.resize((w, h), Image.LANCZOS).save("/tmp/lw-pic.png")
        subprocess.run(["magick", "/tmp/lw-pic.png", "-define", "dds:compression=dxt5", "-define", "dds:mipmaps=0", "/tmp/lw-pic.dds"], check=True, stderr=subprocess.DEVNULL)
        data += pathlib.Path("/tmp/lw-pic.dds").read_bytes()[128:]
        w, h, levels = w // 2, h // 2, levels + 1
    pack.texture(label, data, *size, sp.DXT45, levels, srgb=True, aniso=4)


def car(pack, baked, name):
    """Models NAME-body, NAME-wheel0... with the parts of car.py."""
    z = np.load(baked / f"car/{name}{VITA}.npz")
    if "car" not in pack.layout_ids:
        pack.layout("car", 40, [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (3, 12, 4, "u8n"), (4, 16, 4, "u8n"), (5, 20, 4, "u8n"), (6, 24, 4, "u8n"),
                                (7, 28, 4, "u8n"), (9, 32, 4, "u8n"), (8, 36, 2, "s16")])
    materials, places = {}, json.loads(str(z["nodes"]))
    nodes = {}
    for key in z.files:
        if key.count("/") == 2:
            node, kind, _ = key.split("/")
            nodes.setdefault(node, set()).add(kind)
    for node, kinds in sorted(nodes.items()):
        first, radius = len(pack.parts), 0
        # One looks through the panes from in there: they would only take light.
        for kind in sorted(kinds - ({"glass", "lens"} if name == "cabin" else set())):
            g = {k: z[f"{node}/{kind}/{k}"] for k in ("at", "normal", "uv", "color", "finish", "ao", "sun", "index")}
            if kind not in materials:
                if kind.startswith("picture:"):
                    path = baked / f"car/{kind[8:]}.png"
                    w, h = Image.open(path).size
                    fit = lambda n: 2 ** min(11, round(np.log2(n)))
                    picture(pack, kind[:20], path, (fit(w), fit(h)))
                    materials[kind] = pack.material(f"{name} {kind[8:16]}", "car", {"forward": ("car", "carp")}, {0: kind[:20]}, ["no_shadow"])
                    if kind == "picture:dials":
                        materials[kind] = pack.material("dials", "car", {"forward": ("car", "dial")}, {0: kind[:20]}, ["no_shadow"])
                elif kind.startswith("mirror"):
                    materials[kind] = pack.material(kind, "car", {"forward": ("car", kind)}, flags=["two_sided", "no_shadow"])
                elif kind == "ink":
                    materials[kind] = pack.material("ink", "car", {"forward": ("car", "ink")}, flags=["two_sided", "no_shadow"])
                elif kind == "solid":
                    materials[kind] = pack.material(f"{name} solid", "car", {"forward": ("cabin", "cabin") if name == "cabin" else ("car", "car")}, flags=["no_shadow"])
                else:
                    materials[kind] = pack.material(f"{name} {kind}", "car", {"forward": ("car", "glass")}, flags=["blend", "premultiplied", "two_sided", "no_shadow", "no_depth_write"])
            tri = g["index"].reshape(-1, 3)
            # Along the car, so that no part has more vertices than its indices can say.
            tri = tri[np.argsort(g["at"][tri[:, 0], 2], kind="stable")]
            pieces = max(1, -(-len(np.unique(tri)) // 40000))
            for some in np.array_split(tri, pieces):
                used, idx = np.unique(some, return_inverse=True)
                at = g["at"][used]
                low, high = at.min(0), at.max(0)
                centre, half = (low + high) / 2, (high - low) / 2 + 1e-4
                unit = float(half.max()) / 32000
                row = np.zeros(len(used), [("at", ">i2", 4), ("n", ">u4"), ("color", "u1", 4), ("more", "u1", 4), ("sun", "u1", 16), ("uv", ">i2", 2)])
                row["at"][:, :3] = np.rint((at - centre) / unit)
                row["n"] = sp.cmp_normals(g["normal"][used])
                finish = g["finish"][used].copy()
                if kind == "ink":
                    finish[:, 1] = 1                             # its colour is where a metal's is
                paint = finish[:, 2] > 0.5
                finish[paint, 0] = 0.12                          # what one sees mirrored is the varnish
                row["color"][:, :3], row["color"][:, 3] = roots(g["color"][used]), np.rint(np.clip(finish[:, 0], 0, 1) * 255)
                row["more"][:, 0], row["more"][:, 1], row["more"][:, 2] = [np.rint(np.clip(v, 0, 1) * 255) for v in (finish[:, 1], g["ao"][used], paint)]
                row["sun"] = np.rint(np.clip(g["sun"][used], 0, 1) * 255)
                row["uv"] = np.clip(np.rint(g["uv"][used] * 4096), -32768, 32767)
                idx, _, _ = idx.reshape(-1, 3), 0, 0
                pack.part(centre, unit, half, materials[kind], pack.add_vertices(row.tobytes()), [(pack.add_indices(idx), idx.size)])
                radius = max(radius, float(np.linalg.norm(at, axis=1).max()))
        pack.model(f"{name}-{node}", first, len(pack.parts) - first, radius + 0.1)
    print(name, ", ".join(f"{n} {sum(z[f'{n}/{k}/index'].size for k in ks) // 3}" for n, ks in sorted(nodes.items())))
    return places


def shadow(pack, baked):
    keeps = np.load(baked / f"car/car{VITA}.npz")["shadow"]
    n = keeps.shape[1]
    # Swizzled boxes of 256 by 256 by 64: the axes take turns for as long as they have bits.
    d = keeps.shape[0] - 1
    index, at = np.zeros((d, n, n), "u4"), 0
    zz, yy, xx = np.meshgrid(np.arange(d), np.arange(n), np.arange(n), indexing="ij")
    for bit in range(int(np.log2(n))):
        for axis, size in (xx, n), (yy, n), (zz, d):
            if 1 << bit < size:
                index |= (axis.astype("u4") >> bit & 1) << at
                at += 1
    flat = np.empty(d * n * n, "u1")
    flat[index.ravel()] = np.rint(keeps[:d] * 255).astype("u1").ravel()
    pack.texture("keeps", flat.tobytes(), n, n, sp.B8, dimension=3, depth=d)
    pack.texture("sky", sp.swizzle(np.rint(keeps[d] * 255).astype("u1")[..., None]).tobytes(), n, n, sp.B8, repeat=False)
    pack.layout("sheet", 12, [(0, 0, 4, "s16"), (8, 8, 2, "s16")])
    m = pack.material("shadow", "sheet", {"forward": ("shadow", "shadow")}, {0: "keeps", 1: "sky"}, ["blend", "two_sided", "no_shadow", "no_depth_write", "offset"])
    rows, steps = b"", 12
    for j in range(steps + 1):
        for i in range(steps + 1):
            x, y = i / steps, j / steps
            rows += struct.pack(">6h", round((x * 2 - 1) * 32000), 0, round((y * 2 - 1) * 32000), 0, round(x * 4096), round(y * 4096))
    idx = [(j * (steps + 1) + i + a) for j in range(steps) for i in range(steps) for a in (0, 1, steps + 1, 1, steps + 2, steps + 1)]
    pack.part((0, 0, 0), 5 / 32000, (5, 0.05, 5), m, pack.add_vertices(rows), [(pack.add_indices(idx), len(idx))])
    pack.model("shadow", len(pack.parts) - 1, 1, 8)


def letters(pack, app):
    """The text of the notices: 16 by 8 cells from the space on, and how wide each letter is."""
    font, cell = ImageFont.truetype("/System/Library/Fonts/Avenir Next.ttc", 46, index=5), 64
    sheet, advance = Image.new("L", (16 * cell, 8 * cell)), []
    draw = ImageDraw.Draw(sheet)
    for i in range(96):
        x, y = i % 16 * cell, i // 16 * cell
        draw.text((x + 0.1 * cell, y + 48), chr(32 + i), 255, font, anchor="ls")
        advance.append(font.getlength(chr(32 + i)) / cell)
    draw.rectangle((15 * cell, 7 * cell, 16 * cell, 8 * cell), 255)
    image = np.full((8 * cell, 16 * cell, 4), 255, "u1")
    image[..., 0] = np.asarray(sheet)
    pack.texture("hud", sp.swizzle(image).tobytes(), 16 * cell, 8 * cell, sp.ARGB8, repeat=False)
    (app / "letters.json").write_text(json.dumps({"advance": advance}))


def main():
    baked, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    pack = sp.Pack()
    n = 32
    e = np.arange(n) / (n - 1)
    light = np.minimum(e * e / np.maximum(1 - e * e, 1e-9), 1e4)
    b, g, r = np.meshgrid(light, light, light, indexing="ij")
    # Without the shoulder and with as much of it as the meter asks for anywhere.
    for name, strength in ("@12 grade", 0), ("@14 shoulder", 0.22):
        cube = np.full((n, n, n, 4), 255, "u1")                # z, y, x: blue, green, red
        cube[..., 1:] = np.rint(grade(shoulder(np.stack([r, g, b], -1), strength)) * 255)
        pack.texture(name, sp.swizzle3(cube).tobytes(), n, n, sp.ARGB8, repeat=False, dimension=3, depth=n)
    # Film grain in red; in green and blue what the game's cracks and its shale do to the light on a rock, half for one.
    size = 512
    def rock(name, normals, tint, across, light):
        """The light over its own mean about it: how bright the stone is, and how far its face turns to the light."""
        read = lambda n: np.asarray(Image.open(pathlib.Path(sys.argv[3]) / f"public/textures/{n}.webp").convert("RGB").resize((size, size), Image.LANCZOS), "f4") / 255
        value, n = read(name), read(normals)[..., across] - 0.5
        logs = np.log(np.clip(tint(value), 0.02, None)) + np.log(np.clip(1 + n @ np.array(light, "f4"), 0.2, None))
        k = np.hypot(np.fft.fftfreq(size)[:, None], np.fft.fftfreq(size)[None]) * size
        logs = np.fft.ifft2(np.fft.fft2(logs) * (1 - np.exp(-((k / 4) ** 2)))).real
        v = np.exp(np.clip(logs, -1.6, 0.9))
        return v / v.mean()
    cracks = rock("splits", "splits", lambda v: np.clip(1 + 2.156 * (v[..., 0] - 0.496), 0.236, 1.837), [1, 2], (0.9, 1.3))
    shale = rock("shale", "shale-n", lambda v: (v ** 2.2) @ np.array([0.25, 0.6, 0.15], "f4"), [0, 1], (0.7, 1.1))
    levels, grain = [], np.random.default_rng(1).triangular(0, 0.5, 1, (size, size))
    while size >= 1:
        image = np.full((size, size, 4), 255, "u1")
        image[..., 1] = np.rint(grain[:size, :size] * 255)
        image[..., 2], image[..., 3] = (np.rint(np.clip(v * 0.5, 0, 1) * 255) for v in (cracks, shale))
        levels.append(sp.swizzle(image).tobytes())
        if size > 1:
            cracks, shale = ((v[::2, ::2] + v[1::2, ::2] + v[::2, 1::2] + v[1::2, 1::2]) / 4 for v in (cracks, shale))
        size //= 2
    pack.texture("@13 noise", b"".join(levels), 512, 512, sp.ARGB8, len(levels), aniso=2)
    levels = json.loads((baked / "stuff/atlas.json").read_text())
    for unit, name in (5, "sprays"), (6, "scrub"), (7, "cards"):
        pack.texture(f"@{unit} {name}", (baked / f"stuff/{name}.dxt5").read_bytes(), 2048, 2048, sp.DXT45, levels[name + " levels"], repeat=False, srgb=True)
    letters(pack, out.parent / "app")
    pack.model("world", 0, 0, 1)
    places = {name: car(pack, baked, name) for name in ("car", "cabin", "other", "flock") if (baked / f"car/{name}.npz").exists()}
    shadow(pack, baked)
    # What the game's meter reads every hundred metres (bake/meter.mjs), without the stations.
    rows = json.loads((baked / "meter.json").read_text())
    (out / "meter.bin").write_bytes(b"".join(struct.pack("<4f" if VITA else ">4f", *r[1:]) for r in rows))
    (out.parent / "app/car-nodes.json").write_text(json.dumps(places))
    print(pack.write(out / "scene.pak"))


main()
