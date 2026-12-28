"""Upload-ready material mip chains and the two independent navigation grids."""

import struct
from io import BytesIO

import bc1
import numpy as np
from city import OUT, SRC, grid, street
from PIL import Image

MATERIALS = [
    "white",
    "blocks",
    "roof",
    "rubble",
    "plaster",
    "stone",
    "kirk",
    "fronts",
    "fabric",
    "road",
    "flags",
    "paving",
    "water",
]


def write_texture(file, im, *, compressed=True, mipmaps=True, gloss=False, smallest=8):
    levels = []
    w, h = im.size
    while True:
        if compressed:
            codec = "DXT5" if gloss else "DXT1"
            if gloss:
                dds = BytesIO()
                im.save(dds, format="DDS", pixel_format=codec)
                raw = dds.getvalue()
            else:
                raw = bc1.encode(im)
            size = im.width * im.height // (1 if gloss else 2)
            assert raw[84:88] == codec.encode() and len(raw) == 128 + size
            levels.append(raw[128:])
        else:
            levels.append(im.convert("RGBA").tobytes())
        if not mipmaps or min(im.size) <= smallest:
            break
        shape = (im.width // 2, im.height // 2)
        if gloss:
            # The fourth channel is a specular mask. It does not change
            # coverage or the relative weights of the colour samples.
            mask = im.getchannel("A").resize(shape, Image.Resampling.BOX)
            im = im.convert("RGB").resize(shape, Image.Resampling.BOX)
            im.putalpha(mask)
        else:
            im = im.resize(shape, Image.Resampling.BOX)
    data = b"".join(levels)
    file.write(
        struct.pack(
            "<5I", w, h, len(levels), 2 if gloss else int(compressed), len(data)
        )
    )
    file.write(data)


def sky():
    env = (
        np.fromfile(SRC / "clouds.bin", "<f2")
        .reshape(1024, 2048, 4)[:, :, :3]
        .astype("f4")
    )
    env *= np.array([1.07, 0.99, 0.92], "f4")
    value = (env * 0.92 / (0.92 * env + 0.63)) ** 0.52
    return Image.fromarray(np.rint(value * 255).astype("u1")).resize(
        (1024, 512), Image.Resampling.LANCZOS
    )


def materials():
    with open(OUT / "edrt-textures.bin", "wb") as file:
        file.write(struct.pack("<4sI", b"ETX1", len(MATERIALS) + 1))
        for tag in MATERIALS:
            if tag == "white":
                write_texture(file, Image.new("RGB", (8, 8), "white"), compressed=False)
                continue
            if tag == "fronts":
                write_texture(file, Image.open(SRC / "fronts.jpg").convert("RGB"))
                continue
            if tag == "fabric":
                w, h = street()["cloth"]
                pixels = np.fromfile(OUT / "cook/fabric.rgba", "u1").reshape(h, w, 4)
                data = np.rint(
                    255 * (pixels[:, :, :3].astype("f4") / 255) ** 0.52
                ).astype("u1")
                im = Image.fromarray(data).resize((256, 512), Image.Resampling.BILINEAR)
                write_texture(file, im)
                continue
            if tag == "water":
                write_texture(
                    file,
                    Image.new("RGBA", (8, 8), (125, 135, 148, 255)),
                    compressed=False,
                )
                continue
            albedo = Image.open(SRC / f"{tag}.jpg").convert("RGB")
            normal = Image.open(SRC / f"{tag}-n.jpg").convert("RGB")
            # The viewer uses the maps as linear multipliers. Apply the display
            # curve before sampling and fold the local micro-normal contrast in.
            n = np.asarray(normal, "f4") / 127.5 - 1
            raw = np.asarray(albedo, "f4") / (145 if tag == "stone" else 172)
            bump = 1 - 0.20 * n[:, :, 0] + 0.22 * n[:, :, 1] + 0.3 * (n[:, :, 2] - 1)
            # Compress the high-frequency contrast that otherwise shimmers
            # across the cathedral at the Vita's native pixel density.
            contrast = 0.51 if tag == "kirk" else (0.64 if tag == "stone" else 0.74)
            data = np.clip(170 * raw**contrast * bump[:, :, None], 0, 255).astype("u1")
            if tag in ("road", "flags", "paving"):
                r = (
                    np.asarray(Image.open(SRC / f"{tag}-r.jpg").convert("L"), "f4")
                    / 255
                )
                gloss = np.clip((1 - r) * 1.6 + 0.15 * n[:, :, 1], 0, 1)
                rgba = np.dstack([data, np.rint(gloss * 255).astype("u1")])
                write_texture(file, Image.fromarray(rgba), compressed=False)
            else:
                write_texture(file, Image.fromarray(data))
        write_texture(file, sky(), compressed=False, mipmaps=False)


def nav():
    with open(OUT / "edrt-paths.bin", "wb") as file:
        file.write(b"ENV1")
        for name in ("ground", "paving-height"):
            info, array = grid(name)
            if name == "ground":
                array = np.where(array > 0, np.rint((array - 70) * 1000), 0).astype(
                    "<u2"
                )
            file.write(
                struct.pack(
                    "<3fII",
                    info["ox"],
                    info["oy"],
                    info["scale"],
                    info["width"],
                    info["height"],
                )
            )
            # Sparse rows, no downsampling. Codes retain millimetres and zero
            # continues to mean "no hit", including gaps in the obstacle grid.
            for row in array:
                ids = np.flatnonzero(row)
                i, j = (int(ids[0]), int(ids[-1]) + 1) if len(ids) else (0, 0)
                file.write(struct.pack("<HH", i, j - i))
                file.write(row[i:j].tobytes())


if __name__ == "__main__":
    nav()
    materials()
