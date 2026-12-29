"""scene.pak: the tables, pictures and bodies that all of a world's programs share: scene.py DATA BAKED OUT"""
import json
import pathlib
import struct
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "ps3/tools"))
import scenepack as sp




def roots(v, most=1.0):
    return np.rint(np.sqrt(np.clip(v / most, 0, 1)) * 255).astype("u1")


def dxt5(image):
    """An RGBA picture as blocks, by ImageMagick."""
    with tempfile.TemporaryDirectory() as d:
        image.save(d + "/a.png")
        subprocess.run(["magick", d + "/a.png", "-define", "dds:compression=dxt5", "-define", "dds:mipmaps=0", d + "/a.dds"], check=True, stderr=subprocess.DEVNULL)
        return pathlib.Path(d + "/a.dds").read_bytes()[128:]


def picture(pack, label, path):
    """A picture as DXT5, both ways a power of two."""
    image = Image.open(path).convert("RGBA")
    w, h = size = [2 ** min(11, round(np.log2(n))) for n in image.size]
    image, data, levels = image.resize(size, Image.LANCZOS).transpose(Image.FLIP_TOP_BOTTOM), b"", 0
    while min(w, h) >= 4:
        data += dxt5(image.resize((w, h), Image.LANCZOS))
        w, h, levels = w // 2, h // 2, levels + 1
    pack.texture(label, data, *size, sp.DXT45, levels, srgb=True, aniso=4)


models = []                              # in the order that the script knows them by


def body(pack, data, name, facts):
    """Models NAME-PART of the parts that move, and where each is in its body."""
    z = np.load(data / f"bodies/{name}.npz")
    if "body" not in pack.layout_ids:
        pack.layout("body", 40, [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (3, 12, 4, "u8n"), (4, 16, 4, "u8n"), (5, 20, 4, "u8n"), (6, 24, 4, "u8n"),
                                 (7, 28, 4, "u8n"), (9, 32, 4, "u8n"), (8, 36, 2, "s16")])
    materials, nodes, inside = {}, {}, "inside" in facts
    paths = {p["kind"]: p["picture"] for p in json.loads((data / f"bodies/{name}.json").read_text())["parts"] if "picture" in p}
    for key in z.files:
        if key.count("|") == 2:
            node, kind, _ = key.split("|")
            nodes.setdefault(node, set()).add(kind)
    for node, kinds in sorted(nodes.items()):
        first, radius = len(pack.parts), 0
        # One looks through the panes from in there: they would only take light.
        for kind in sorted(kinds - ({"glass", "lens"} if inside else set())):
            g = {k: z[f"{node}|{kind}|{k}"] for k in ("at", "normal", "uv", "color", "finish", "ao", "sun", "index")}
            made = kind.split(":")[0]
            if kind not in materials:
                label, still = f"{name} {kind}"[:23], ["no_shadow"]
                if kind in paths:
                    label = f"{name} {len(materials)}"
                    picture(pack, label, paths[kind])
                    materials[kind] = pack.material(label, "body", {"forward": ("body", "litp" if made == "lit" else "bodyp")}, {0: label}, still)
                elif made in ("glass", "lens"):
                    materials[kind] = pack.material(label, "body", {"forward": ("body", "glass")}, flags=["blend", "premultiplied", "two_sided", *still, "no_depth_write"])
                elif made == "solid":
                    materials[kind] = pack.material(label, "body", {"forward": ("inside", "inside") if inside else ("body", "body")}, flags=still)
                else:                                                   # lit, mirror0, mirror1
                    materials[kind] = pack.material(label, "body", {"forward": ("body", made)}, flags=["two_sided", *still])
            tri = g["index"].reshape(-1, 3)
            # Along the body, so that no part has more vertices than its indices can say.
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
                if made == "lit":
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
        models.append(f"{name}-{node}")
        pack.model(models[-1], first, len(pack.parts) - first, radius + 0.1)
    print(name, ", ".join(f"{n} {sum(z[f'{n}|{k}|index'].size for k in ks) // 3}" for n, ks in sorted(nodes.items())))
    return json.loads(str(z["nodes"]))


def shadow(pack, data, name):
    """What that body keeps from the ground: a sheet a little over it."""
    keeps = np.load(data / f"bodies/{name}.npz")["shadow"]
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
    models.append("shadow")
    pack.model("shadow", len(pack.parts) - 1, 1, 8)


def letters(pack, data):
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
    (data / "letters.json").write_text(json.dumps({"advance": advance}))


def grain(facts, size):
    """What the world's kinds of rock do to the light on them, over its own mean: how bright the stone is, and how far its face turns away."""
    read = lambda n: np.asarray(Image.open(pathlib.Path(facts["public"]) / n).convert("RGB").resize((size, size), Image.LANCZOS), "f4") / 255
    for g in facts["grain"]:
        value, n = read(g["picture"]) ** g["power"] @ np.array(g["weights"], "f4"), read(g["normals"])[..., g["across"]] - 0.5
        tint = np.clip(1 + g["gain"] * (value - g["from"]), g["least"], g["most"])
        logs = np.log(np.clip(tint, 0.02, None)) + np.log(np.clip(1 + n @ np.array(g["light"], "f4"), 0.2, None))
        k = np.hypot(np.fft.fftfreq(size)[:, None], np.fft.fftfreq(size)[None]) * size
        logs = np.fft.ifft2(np.fft.fft2(logs) * (1 - np.exp(-((k / 4) ** 2)))).real
        v = np.exp(np.clip(logs, -1.6, 0.9))
        yield v / v.mean()


def main():
    data, baked, out = map(pathlib.Path, sys.argv[1:])
    facts, pack = json.loads((data / "facts.json").read_text()), sp.Pack()
    # The film without its shoulder and with as much of it as the meter asks for anywhere (world.mjs).
    film = np.fromfile(data / "film.bin", "<f4").reshape(2, -1, 3)
    n = round(film.shape[1] ** (1 / 3))
    for name, table in zip(("@12 grade", "@14 shoulder"), film):
        cube = np.full((n, n, n, 4), 255, "u1")                # z, y, x: blue, green, red
        cube[..., 1:] = np.rint(table.reshape(n, n, n, 3) * 255)
        pack.texture(name, sp.swizzle3(cube).tobytes(), n, n, sp.ARGB8, repeat=False, dimension=3, depth=n)
    # Film grain in red; in green and blue the two of rock, half for one.
    size = 512
    rocks, levels, film_grain = list(grain(facts, size)) if facts.get("grain") else [np.ones((size, size))] * 2, [], np.random.default_rng(1).triangular(0, 0.5, 1, (size, size))
    assert len(rocks) == 2
    while size >= 1:
        image = np.full((size, size, 4), 255, "u1")
        image[..., 1] = np.rint(film_grain[:size, :size] * 255)
        image[..., 2], image[..., 3] = (np.rint(np.clip(v * 0.5, 0, 1) * 255) for v in rocks)
        levels.append(sp.swizzle(image).tobytes())
        if size > 1:
            rocks = [(v[::2, ::2] + v[1::2, ::2] + v[::2, 1::2] + v[1::2, 1::2]) / 4 for v in rocks]
        size //= 2
    pack.texture("@13 noise", b"".join(levels), 512, 512, sp.ARGB8, len(levels), aniso=2)
    levels = json.loads((baked / "things/atlas.json").read_text())
    for unit, name in [(5 + i, name) for i, name in enumerate(facts["leaves"])] + [(7, "cards")]:
        if name + " levels" not in levels:
            continue
        pack.texture(f"@{unit} {name}", (baked / f"things/{name}.dxt5").read_bytes(), 2048, 2048, sp.DXT45, levels[name + " levels"], repeat=False, srgb=True)
    letters(pack, data)
    pack.model("world", 0, 0, 1)
    rest = {name: body(pack, data, name, b) for name, b in facts["bodies"].items()}
    for name, b in facts["bodies"].items():
        if b.get("shadow"):
            shadow(pack, data, name)
    (data / "bodies.json").write_text(json.dumps({"models": models, "rest": rest}))
    print("scene:", pack.write(out))


main()
