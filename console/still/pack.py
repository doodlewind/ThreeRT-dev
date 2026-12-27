"""A prepared scene for renderers that draw ranges of an index buffer: src/lib.rs reads it and chooses among the runs.

`<name>.bin` says what there is, `<name>0.bin` and so on hold vertices and 16-bit indices, a block after the other, so
that they can go to a GPU as they are. All of it is little-endian.

A vertex is written after its layout: `{"words": 5, "attributes": {"position": {"word": 0, "format": "i16", "size": 3},
...}}`, as the materials of threert-vc4 have it (compiler/src/tsl.ts). What an attribute means is between the material and
the app's `Dress`, that gives it a column of numbers. So a new material changes nothing here.
"""
import multiprocessing as mp
import struct

import numpy as np

import share

PART = 16 * 1024 * 1024 - 65536     # bytes of a file: some loaders take no more at once
FORMATS = {"f32": ("<f4", None), "f16": ("<f2", None), "i16": ("<i2", (1, -32768, 32767)), "i16n": ("<i2", (32767, -32767, 32767)),
           "u8": ("u1", (1, 0, 255)), "u8n": ("u1", (255, 0, 255))}
NONE = 0xFFFFFFFF


def vertices(layout, columns, count):
    """Rows of bytes. Every attribute of the layout has a column."""
    out = np.zeros((count, layout["words"] * 4), "u1")
    for name, a in layout["attributes"].items():
        kind, whole = FORMATS[a["format"]]
        v = np.asarray(columns[name], "f8").reshape(count, -1)
        assert v.shape[1] == a["size"], f"{name} has {v.shape[1]} numbers, not {a['size']}"
        if whole:
            scale, low, high = whole
            v = np.rint(v * scale).clip(low, high)
        size = np.dtype(kind).itemsize
        at = a["word"] * 4 + a.get("part", 0) * size
        out[:, at: at + a["size"] * size] = v.astype(kind).view("u1").reshape(count, -1)
    return out


state = {}


def shape(job):
    """One block: its vertices in the order they are used, and its runs, those of one level next to each other."""
    surface, lamps, members = job
    g = state["surfaces"][surface]
    v, dress, layout = g["v"], state["dress"], state["layout"]
    members = sorted(members, key=lambda r: (-state["error"][g["into"][r]] if g["into"][r] >= 0 else -np.inf, r))
    parts = [(r, piece) for r in members for piece in share.pieces(g["runs"][r], v["position"], state["limits"])]
    ids, back = np.unique(np.concatenate([t.ravel() for _, t in parts]), return_inverse=True)
    q, unit, origin = share.places(v["position"][ids])
    columns = dress.columns(g["record"], {k: a[ids] for k, a in v.items()}, lamps)
    raw = vertices(layout, {**columns, "position": q}, len(ids))
    # Corners that look alike are one.
    _, first, same = np.unique(raw.view(f"V{raw.shape[1]}").ravel(), return_index=True, return_inverse=True)
    raw, q, back = raw[first], q[first], same[back]
    lists, at = [], 0
    for r, t in parts:
        t, at = share.whole(q, back.reshape(-1, 3)[at: at + len(t)]), at + len(t)
        if len(t):
            some, new = np.unique(t, return_inverse=True)
            lists.append((r, some[share.order(len(some), new.reshape(-1, 3))]))
    if not lists:
        return None
    used, seen = np.unique(np.concatenate([i for _, i in lists]), return_index=True)
    keep = used[np.argsort(seen)]
    place = np.zeros(len(raw), "u4")
    place[keep] = np.arange(len(keep))
    p = q * unit + origin
    runs, at = [], 0
    for r, i in lists:
        low, high = p[i].min(0), p[i].max(0)
        runs.append((r, at, len(i), (low + high) / 2, (high - low) / 2))
        at += len(i)
    return surface, unit, origin, len(keep), raw[keep].tobytes(), place[np.concatenate([i for _, i in lists])].astype("<u2").tobytes(), runs


def write(name, scene, dress, layout, limits=share.Limits(vertices=32768), workers=10, log=print):
    """Writes the files next to each other. Returns what they hold."""
    surfaces, jobs, groups, links = share.gather(scene, dress, limits)
    state.update(surfaces=surfaces, dress=dress, layout=layout, limits=limits, error=groups[:, 6])
    materials = sorted({g["material"] for g in surfaces})
    # By material, so that a renderer that goes through the runs in order changes them least.
    jobs.sort(key=lambda j: materials.index(surfaces[j[0]]["material"]))
    files, blocks, runs, of = [bytearray()], bytearray(), bytearray(), []
    total = dict(vertices=0, triangles=0, blocks=0, runs=0)
    with mp.get_context("fork").Pool(workers) as pool:
        for made in pool.imap(shape, jobs, chunksize=4):
            if made is None:
                continue
            n, unit, origin, count, raw, indices, lists = made
            g = surfaces[n]
            raw += bytes(-len(raw) % 16)
            indices += bytes(-len(indices) % 16)
            assert len(raw) + len(indices) <= PART
            if len(files[-1]) + len(raw) + len(indices) > PART:
                files.append(bytearray())
            at = len(files[-1])
            files[-1] += raw + indices
            blocks += struct.pack("<4f5I", *origin, unit, materials.index(g["material"]), len(files) - 1, at, at + len(raw), count)
            for r, first, many, center, half in lists:
                group = lambda k: g[k][r] if g[k][r] >= 0 else NONE
                runs += struct.pack("<5I6fI", group("made"), group("into"), total["blocks"], first, many, *center, *half, int(g["under"][r]))
                of.append(g["first"] + r)
                total["triangles"] += many // 3
            total["vertices"] += count
            total["blocks"] += 1
    total["runs"] = len(of)
    text = lambda s: struct.pack("<I", len(s.encode())) + s.encode() + bytes(-len(s.encode()) % 4)
    seen, known = share.squares(scene)
    rows, bits = np.flatnonzero(known), seen[known][:, of]
    bits = np.packbits(np.pad(bits, ((0, 0), (0, -len(of) % 32))), axis=1, bitorder="little")
    table = np.zeros(known.size, "<u4")
    table[rows] = np.arange(len(rows)) + 1
    m, sight = np.array(scene.plan["world"]).reshape(4, 4).T, scene.plan["sight"]
    with open(f"{name}.bin", "wb") as f:
        f.write(struct.pack("<4sIfI", b"STL1", layout["words"] * 4, scene.plan.get("radians", share.PIXEL), len(materials)) + b"".join(map(text, materials)))
        f.write(struct.pack(f"<{len(files) + 1}I", len(files), *map(len, files)))
        f.write(struct.pack("<I", total["blocks"]) + blocks + struct.pack("<I", len(of)) + runs)
        f.write(struct.pack("<I", len(groups)) + groups.astype("<f4").tobytes() + struct.pack("<I", len(links)) + links.astype("<u4").tobytes())
        f.write(m[[0, 2]].astype("<f4").tobytes() + struct.pack("<3f2I", sight["square"], *sight["from"], *sight["size"]))
        f.write(struct.pack("<I", table.size) + table.tobytes() + struct.pack("<I", bits.size // 4) + bits.tobytes())
    for k, data in enumerate(files):
        with open(f"{name}{k}.bin", "wb") as f:
            f.write(data)
    total.update(groups=len(groups), squares=len(rows), files=len(files), bytes=sum(map(len, files)), stride=layout["words"] * 4, materials=materials)
    log(total)
    return total
