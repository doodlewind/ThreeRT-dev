"""Upload-ready mip chains, and the two independent navigation grids."""

import struct
from io import BytesIO

import bc1
import numpy as np
from city import OUT, grid
from PIL import Image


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
