"""The overlay's atlas: letters, a dot, a solid patch and the plan of the street.
hud.bin gives every letter's box, offset and advance in atlas pixels."""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import scenepack as sp

SIZE = 512
# Geist, under the SIL Open Font License, from the ThreeRT checkout.
FONTS = Path(__file__).resolve().parents[5] / "macos/ThreeRT/Resources/fonts"
SETS = [("Geist-Regular.ttf", 24, None), ("Geist-SemiBold.ttf", 24, None), ("Geist-SemiBold.ttf", 52, "EdinburghRT")]
PLAN = (0, SIZE - 210)                      # 3 pixels a metre, 124 by 70 metres


def build(pack, out):
    ink = Image.new("L", (SIZE, SIZE))
    draw = ImageDraw.Draw(ink)
    table = np.zeros((len(SETS), 95, 7), ">f4")
    x, y = 0, 0
    for f, (file, size, only) in enumerate(SETS):
        font = ImageFont.truetype(FONTS / file, size)
        line = size + 5
        for code in range(32, 127):
            letter = chr(code)
            if only and letter not in only:
                continue
            box = font.getbbox(letter, anchor="ls")
            w, h = box[2] - box[0] + 2, box[3] - box[1] + 2
            if x + w > SIZE:
                x, y = 0, y + line
            draw.text((x + 1 - box[0], y + 1 - box[1]), letter, 255, font, anchor="ls")
            table[f, code - 32] = [x, y, w, h, box[0] - 1, box[1] - 1, font.getlength(letter)]
            x += w + 1
        x, y = 0, y + line
    assert y <= SIZE - 210, y
    alpha = np.asarray(ink).copy()
    rgb = np.full((SIZE, SIZE, 3), 255, "u1")
    # A dot of radius 15 and a solid patch, right of the plan.
    j, i = np.mgrid[:32, :32]
    alpha[SIZE - 32:, SIZE - 32:] = (255 * (15.5 - np.hypot(i - 15.5, j - 15.5)).clip(0, 1)).astype("u1")
    alpha[SIZE - 48: SIZE - 40, SIZE - 32: SIZE - 24] = 255
    clear = np.unpackbits(np.fromfile(out / "district.bin", "u1"), bitorder="little")[: 1984 * 1120].reshape(1120, 1984).astype("f4")
    soft = np.asarray(Image.fromarray(clear * 255).convert("L").resize((372, 210), Image.Resampling.BOX), "f4")[::-1] / 255
    edge = np.abs(np.gradient(soft)[0]) + np.abs(np.gradient(soft)[1])
    plan = (np.array([33, 31, 29]) + soft[..., None] * np.array([50, 49, 45]) + edge.clip(0, 0.5)[..., None] * 130).clip(0, 255)
    rgb[PLAN[1]:, : 372], alpha[PLAN[1]:, : 372] = plan, 255
    image = np.concatenate([alpha[..., None], rgb], 2)
    pack.texture("hud", sp.swizzle(image).tobytes(), SIZE, SIZE, sp.ARGB8, 1, repeat=False)
    (out / "hud.bin").write_bytes(table.tobytes())
