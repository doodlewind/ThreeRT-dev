"""The umbrella, from the Vita's cooked shapes. Its cloth carries how far it
moves, so a whole umbrella is one draw.
"""
import struct

import numpy as np

import scenepack as sp
from city import OUT

STRIDE = 28
LAYOUT = [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (5, 12, 4, "s16"), (4, 20, 4, "u8n"), (3, 24, 4, "u8n")]
PARTS = ["red", "red glass", "white", "white glass", "canopy"]


def build(pack, material, shade):
    raw, at = (OUT / "edrt-rigid.bin").read_bytes(), 4
    assert raw[:4] == b"ERG3"
    for _ in PARTS:                      # the umbrella is the last
        n, *counts = struct.unpack_from("<4I", raw, at)
        at += 16
        v = np.frombuffer(raw, [("p", "<i2", 3), ("n", "<i2", 3), ("d", "<i2", 3), ("s", "u1", 2), ("c", "u1", 4)], n, at)
        at += n * 24
        lists = []
        for c in counts:
            lists.append(np.frombuffer(raw, "<u2", c, at))
            at += c * 2
    assert at == len(raw)
    out = np.zeros(n, [("p", ">i2", 4), ("n", ">u4"), ("d", ">i2", 4), ("s", "u1", 4), ("c", "u1", 4)])
    out["p"][:, :3], out["d"][:, :3], out["s"][:, :2], out["c"] = v["p"], v["d"], v["s"], v["c"]
    out["n"] = sp.cmp_normals(v["n"] / 32767)
    half = (abs(v["p"].astype(int)) + abs(v["d"].astype(int))).max(0) / 8192
    vertices, runs = pack.add_vertices(out.tobytes()), [(pack.add_indices(l), len(l)) for l in lists]
    first = pack.part((0, 0, 0), 1 / 8192, half, material, vertices, [runs[k] for k in (0, 0, 0, 2, 2, 2, 2, 2)])
    pack.part((0, 0, 0), 1 / 8192, half, shade, vertices, [runs[2]])
    pack.model("canopy", first, 2, 1.3)
