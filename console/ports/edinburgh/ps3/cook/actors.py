"""The player and the four walkers: one skinned mesh each.

vita/cook/characters.py has already chosen their triangles, packed their
charts and painted them. Its vertices are stored posed; this finds each one on
the source model again, by where it stands in one pose, and takes the weights.
"""
import os
import struct
import subprocess
from pathlib import Path

import numpy as np
from scipy.spatial import KDTree

import scenepack as sp
from city import OUT, ROOT

NAMES = ["space-marine", "business-woman", "teacher", "man-in-t-shirt", "fisherman"]
STRIDE = 28
LAYOUT = [(0, 0, 4, "s16"), (1, 8, 4, "u8n"), (6, 12, 4, "u8"), (2, 16, 1, "cmp"), (8, 20, 2, "s16"), (3, 24, 4, "u8n")]
# Which of the lists serves 0, 4, 8... metres: full, medium, street, mirror, shadow.
# The crowd has no charts left from the third list on, only a colour a vertex:
# those begin where the renderer takes the far programs, at 32 m.
SERVES = [0, 1, 1, 1, 2, 3, 4, 4]
HERO = [0, 1, 2, 3, 3, 4, 4, 4]
SIZE = 1024                         # of the maps


def sources():
    """The Vita's cooked meshes and maps, and the skins they came from."""
    if not (OUT / "edrt-rig4.bin").exists():
        subprocess.run([os.sys.executable, "vita/cook/characters.py"], cwd=ROOT, check=True)
    rigs = OUT / "cook/rigs"
    if not (rigs / f"{NAMES[-1]}.places").exists():
        subprocess.run(["node", "--no-warnings", "ps3/cook/rigs.mjs", str(rigs)], cwd=ROOT, check=True)
    return rigs


def maps(pack):
    raw, at = (OUT / "edrt-cloth.bin").read_bytes(), 4
    for name in NAMES:
        w, h, levels, codec, size = struct.unpack_from("<5I", raw, at)
        at += 20
        data, end = raw[at:at + size], at + size
        at = end
        # Block compressed rows, as the RSX reads them. The largest level stays behind.
        block, skip = 16 if codec == 2 else 8, 0
        while w > SIZE:
            skip += w * h // 16 * block
            w, h, levels = w // 2, h // 2, levels - 1
        pack.texture(name, data[skip:], w, h, sp.DXT45 if codec == 2 else sp.DXT1, levels, repeat=False, aniso=4, srgb=True)
    assert at == len(raw)


def mesh(raw):
    n, *counts = struct.unpack_from("<9I", raw)
    counts = [counts[0], *counts[4:8]], counts[1:4]
    lists, at = [], 36
    for c in counts[0]:
        lists.append(np.frombuffer(raw, "<u2", c, at).astype("u4"))
        at += c * 2
    static = np.frombuffer(raw, [("uv", "<i2", 2), ("paint", "u1", 4)], n, at)
    at += n * 8
    return n, lists, counts[1], static, at


def build(pack, materials):
    """materials: name to (picture, shadow). Returns the hands and feet of every pose."""
    rigs = sources()
    actors = (OUT / "edrt-actors.bin").read_bytes()
    places = []
    for i, name in enumerate(NAMES):
        raw = actors[4 + 16 * 8:] if i == 0 else (OUT / f"edrt-rig{i}.bin").read_bytes()
        n, lists, keys, static, at = mesh(raw)
        frames = sum(keys)
        skin = np.fromfile(rigs / f"{name}.skin", "<f4").reshape(-1, 14)
        bones = np.fromfile(rigs / f"{name}.bones", "<f4").reshape(frames, -1, 3, 4)
        first = keys[0]                                 # the walk begins here
        posed = np.frombuffer(raw, "<i2", n * 6, at + first * (n * 12 + 36)).reshape(n, 6)
        posed, faces = posed[:, :3] / 8192, posed[:, 3:] / 32767
        at_first, faces_first = np.zeros((len(skin), 3)), np.zeros((len(skin), 3))
        p = np.column_stack([skin[:, :3], np.ones(len(skin))])
        index, weight = skin[:, 6:10].astype(int), skin[:, 10:14]
        for c in range(4):
            at_first += np.einsum("ijk,ik->ij", bones[first][index[:, c]], p) * weight[:, c:c + 1]
            faces_first += np.einsum("ijk,ik->ij", bones[first][index[:, c]][:, :, :3], skin[:, 3:6]) * weight[:, c:c + 1]
        # Several share a place at an edge: the one that faces the same way.
        faces_first /= np.maximum(np.linalg.norm(faces_first, axis=1, keepdims=True), 1e-9)
        away, who = KDTree(np.column_stack([at_first, faces_first * 0.001])).query(np.column_stack([posed, faces * 0.001]))
        away = np.linalg.norm(at_first[who] - posed, axis=1)
        print(name, "off by", away.max(), "facing", np.percentile((faces_first[who] * faces).sum(1), [0, 1, 50]).round(3))
        assert away.max() < 0.002, (name, away.max())
        pos, normal = skin[who, :3], skin[who, 3:6]
        normal = normal / np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-9)
        # Bytes that still add up to one, the largest weight first.
        order = np.argsort(-weight[who], axis=1, kind="stable")
        w = np.take_along_axis(weight[who], order, 1)
        w = np.rint(w / w.sum(1, keepdims=True) * 255).astype(int)
        w[:, 0] += 255 - w.sum(1)
        lo, hi = pos.min(0), pos.max(0)
        center, half = (lo + hi) / 2, (hi - lo) / 2
        unit = float(half.max()) / 32000
        out = np.zeros(n, [("p", ">i2", 4), ("w", "u1", 4), ("b", "u1", 4), ("n", ">u4"), ("uv", ">i2", 2), ("c", "u1", 4)])
        out["p"][:, :3] = np.rint((pos - center) / unit)
        out["w"], out["b"] = w, np.take_along_axis(index[who], order, 1) * 3
        out["n"], out["uv"], out["c"] = sp.cmp_normals(normal), static["uv"], static["paint"]
        vertices = pack.add_vertices(out.tobytes())
        ranges = [(pack.add_indices(l), len(l)) for l in lists]
        part = pack.part(center, unit, half, materials[name], vertices, [ranges[k] for k in (SERVES if i else HERO)], value=(0, 0, 0, 0))
        pack.part(center, unit, half, materials["shade"], vertices, [ranges[4]])
        pack.model(name, part, 2, 2.1, bones)
        places.append(np.fromfile(rigs / f"{name}.places", "<f4").reshape(frames, 9))
        print(name, n, "vertices", [len(l) // 3 for l in lists], "triangles", bones.shape[1], "bones", frames, "poses", flush=True)
    return places


def people(places, path):
    """actors.bin: sixteen walkers as model and umbrella colour, then the
    hand and both feet of every pose, model after model."""
    raw = (OUT / "edrt-actors.bin").read_bytes()
    assert raw[:4] == b"EAC5"
    cast = np.zeros((16, 4), ">f4")
    for i in range(16):
        model, tint = struct.unpack_from("<2I", raw, 4 + 8 * i)
        cast[i] = [model, *(np.array([tint >> 16, tint >> 8, tint]) & 255) / 255]
    path.write_bytes(cast.tobytes() + np.concatenate(places).astype(">f4").tobytes())
