"""Write rays.pak, what the SPUs trace (native/trace.h): one level of the still
parts of a scene.pak under a bounding volume hierarchy, with the light baked for
every corner. A cook reads the corners with still(), says what its own vertex
format means, and calls write()."""
import struct

import numpy as np

import bvh
import scenepack as sp

CHANNELS = 7
PART = np.dtype([("center", ">f4", 3), ("unit", ">f4"), ("half", ">f4", 3), ("value", ">f4", 4), ("material", ">u4"),
                 ("vertices", ">u4"), ("light", "u1", 4), ("level", ">u4", (sp.LEVELS, 3)),
                 ("origin", ">f4", 3)])


def sections(path):
    data = np.memmap(path, "u1", "r")
    magic, count = struct.unpack(">2I", data[:8].tobytes())
    assert magic == sp.MAGIC, path
    rows = (struct.unpack(">4s3I", data[16 + i * 16: 32 + i * 16].tobytes()) for i in range(count))
    return {tag.decode(): (data[at: at + size], n) for tag, at, size, n in rows}


def still(path, level, most=0):
    """Triangles of model 0: for every part that has some, its record, the name of
    its material, their corners' places [n, 3, 3] and whole vertices [n, 3, stride].
    Of a prepared scene the finest that are `most` triangles at most."""
    s = sections(path)
    raw, n = s["MATS"]
    size, raw = len(raw) // n, raw.tobytes()
    names = [raw[i * size: i * size + 24].split(b"\0")[0].decode() for i in range(n)]
    kinds = [struct.unpack(">I", raw[(i + 1) * size - 4: (i + 1) * size])[0] for i in range(n)]
    raw, n = s["LAYO"]
    size, raw = len(raw) // n, raw.tobytes()
    strides = [struct.unpack(">I", raw[i * size + 4: i * size + 8])[0] for i in range(n)]
    parts, index = np.frombuffer(s["PART"][0].tobytes(), PART), np.frombuffer(s["INDX"][0].tobytes(), ">u2")
    first, count = struct.unpack(">2I", s["MODL"][0][24:32].tobytes())
    shown = cut(s, fitting(s, parts["level"][first: first + count], level, count, most), count)
    for part, show in zip(parts[first: first + count], shown):
        at, n, _ = part["level"][level]
        if not n or not show:
            continue
        i, stride = index[at: at + n].astype(int), strides[kinds[part["material"]]]
        vertex = s["VERT"][0][part["vertices"]:][: (i.max() + 1) * stride].reshape(-1, stride)[i]
        place = vertex[:, :6].copy().view(">i2") * part["unit"] + part["origin"]
        yield part, names[part["material"]], place.reshape(-1, 3, 3).astype("f4"), vertex.reshape(-1, 3, stride)


def fitting(s, levels, level, count, most):
    """From how far away the scene has so many triangles."""
    low, high = 1.0, 65536.0
    if "RUNS" not in s or not most:
        return 2 << level
    for _ in range(20):
        middle = (low * high) ** 0.5
        few = levels[cut(s, middle, count), level, 1].sum() // 3 <= most
        low, high = (low, middle) if few else (middle, high)
    return high


def cut(s, distance, count):
    """Of a prepared scene, whose parts are runs: which would be drawn if all of it
    were that far away. Every other part is."""
    shown = np.ones(count, bool)
    if "RUNS" in s:
        reach = np.frombuffer(s["GRPS"][0].tobytes(), ">f4").reshape(-1, 7, 4)[:, 6].ravel()
        good = np.append(reach <= distance, [True, False])      # what nothing made, what nothing replaces
        runs = np.frombuffer(s["RUNS"][0].tobytes(), ">u2").reshape(-1, 2).astype(int)
        shown[: len(runs)] = good[np.where(runs[:, 0] == 0xFFFF, len(reach), runs[:, 0])] & ~good[np.where(runs[:, 1] == 0xFFFF, len(reach) + 1, runs[:, 1])]
    return shown


def write(path, points, albedo, channels):
    """points: places in the app's unit [n, 3, 3]; albedo [n, 3, 3] and channels
    [n, 3, 7]: square roots over 255. The first channel is the light from above
    and below, the others are the app's: it tells the renderer what each is
    worth."""
    lo, hi = points.min((0, 1)), points.max((0, 1))
    center, unit = (lo + hi) / 2, float((hi - lo).max() / 2 / 32000)
    q = np.rint((points - center) / unit).astype("i4")
    whole = np.linalg.norm(np.cross((q[:, 1] - q[:, 0]).astype("f8"), q[:, 2] - q[:, 0]), axis=1) > 0
    q, albedo, channels = q[whole], albedo[whole], channels[whole]
    nodes, order = bvh.build(q)
    triangles = np.zeros(len(q), [("place", ">i2", 9), ("color", "u1", 14)])
    triangles["place"] = q[order].reshape(-1, 9)
    lit = np.zeros(len(q), [("albedo", "u1", (3, 3)), ("channel", "u1", (3, CHANNELS)), ("pad", "u1", 2)])
    lit["albedo"], lit["channel"] = albedo[order], channels[order]
    sp.save(path, [("RAYS", struct.pack(">4f", *center, unit), 1), ("NODE", nodes.tobytes(), len(nodes)),
                       ("TRIS", triangles.tobytes(), len(triangles)), ("LITE", lit.tobytes(), len(lit))])
    return len(triangles), len(nodes)
