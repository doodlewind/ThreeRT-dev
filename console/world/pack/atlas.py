"""The leaves' and plants' pictures of ../bake/props.js as DXT5, as the game draws every level: atlas.py DATA BAKED.
Each cell is over the light a probe of it says, so that a vertex multiplies it with its own."""
import json
import pathlib
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

facts, out = json.loads((pathlib.Path(sys.argv[1]) / "facts.json").read_text()), pathlib.Path(sys.argv[2]) / "things"
gains, soft = {}, facts["plants"]["soft"]
for name, kind in {**facts["leaves"], "cards": facts["plants"]}.items():
    if not (out / f"{name}.json").exists():
        continue                                  # a world without plants
    cells, test = kind["cells"], kind["test"]
    meta = json.loads((out / f"{name}.json").read_text())
    n, scale, blocks, at, level = meta["size"], None, [], 0, 0
    raw = np.frombuffer((out / f"{name}.half").read_bytes(), "<f2")
    size, seen = n, []
    while size >= 16:
        a = np.nan_to_num(raw[at:at + size * size * 4].reshape(size, size, 4).astype("f4"))[::-1]         # row 0 is v = 0
        at += size * size * 4
        cell = size // cells
        rgb, alpha = np.maximum(a[..., :3], 0).copy(), np.clip(a[..., 3] * 0.5 / test, 0, 1)
        for i, m in enumerate(np.array(meta["mean"]).reshape(-1, 3)):
            y, x = i // cells * cell, i % cells * cell
            rgb[y:y + cell, x:x + cell] /= np.maximum(m, 1e-5)
        if scale is None:
            scale = gains[name] = float(np.percentile(rgb[alpha > 0.5], 99.7))
        rgb = np.clip(rgb / scale, 0, 1)
        # The game looks at its plants many times a pixel; here one look decides. Every level keeps most of what the finest has.
        for i in range(cells * cells):
            y, x = i // cells * cell, i % cells * cell
            q = alpha[y:y + cell, x:x + cell]
            if name == "cards" and i < soft:
                seen.append(0)                        # grass has soft edges (areas.h, AREAS_FRINGE)
            elif level == 0:
                seen.append((q >= 0.5).mean())
            elif 0 < seen[i] < 1:
                limit = np.quantile(q, 1 - seen[i] * 0.85)
                alpha[y:y + cell, x:x + cell] = np.clip(q * max(1, 0.5 / max(limit, 0.1)), 0, 1)
        # Colours of what is seen run into what is not.
        c, w = rgb * (alpha[..., None] + 1e-4), alpha + 1e-4
        for _ in range(3):
            c = c + 0.01 * sum(np.roll(c, d, (0, 1)) for d in ((0, 1), (1, 0), (0, -1), (-1, 0)))
            w = w + 0.01 * sum(np.roll(w, d, (0, 1)) for d in ((0, 1), (1, 0), (0, -1), (-1, 0)))
        full = c / w[..., None]
        srgb = np.where(full <= 0.0031308, full * 12.92, 1.055 * np.maximum(full, 1e-9) ** (1 / 2.4) - 0.055)
        image = np.concatenate([srgb, alpha[..., None]], -1)
        with tempfile.TemporaryDirectory() as d:
            Image.fromarray(np.rint(np.clip(image, 0, 1) * 255).astype("u1"), "RGBA").save(d + "/a.png")
            subprocess.run(["magick", d + "/a.png", "-define", "dds:compression=dxt5", "-define", "dds:mipmaps=0", d + "/a.dds"], check=True, stderr=subprocess.DEVNULL)
            data = pathlib.Path(d + "/a.dds").read_bytes()[128:]
        assert len(data) == size * size, (len(data), size)
        blocks.append(data)
        size //= 2
        level += 1
    (out / f"{name}.dxt5").write_bytes(b"".join(blocks))
    gains[name + " levels"] = level
    gains[name + " mean"] = meta["mean"]
(out / "atlas.json").write_text(json.dumps(gains))
print({k: v for k, v in gains.items() if "mean" not in k})
