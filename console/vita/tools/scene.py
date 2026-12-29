#!/usr/bin/env python3
"""A scene.pak of tools/scenepack.py (console/ps3) for console/vita/areas: the same sections, with numbers and texels in
the order of the Vita.

    scene.py scene.pak OUT [--finest 1024]     no picture larger than that; the top levels of larger ones go

What the GXM has not: boxes (3D pictures) become a sheet of their slices, 8 in a row, and packed normals four shorts.
"""
import argparse
import struct

import numpy as np

PAGE = 65536
ARGB8, DXT1, DXT45, B8 = 5, 6, 8, 1
UNIT = {ARGB8: 4, DXT1: 8, DXT45: 16, B8: 1}


def order(w, h, first):
    """Where each unit of a row-major picture is: bits of the two axes in turns, `first` 0 for x."""
    index, at = np.zeros((h, w), "u4"), 0
    x, y = np.arange(w, dtype="u4")[None], np.arange(h, dtype="u4")[:, None]
    for bit in range(max(w, h).bit_length()):
        for axis, size in ((x, w), (y, h)) if first == 0 else ((y, h), (x, w)):
            if 1 << bit < size:
                index |= (axis >> bit & 1) << at
                at += 1
    return index


def swizzle(a):
    """a: [h, w, bytes]"""
    h, w, n = a.shape
    out = np.empty((h * w, n), "u1")
    out[order(w, h, 1).ravel()] = a.reshape(-1, n)
    return out.tobytes()


def colours(a):
    return a[..., [1, 2, 3, 0]] if a.shape[-1] == 4 else a


def picture(t, texels, finest):
    name, fmt, mips, wrap, aniso, gamma, dim, depth, _, w, h, at, pitch = t
    unit, block = UNIT[fmt], fmt in (DXT1, DXT45)
    if dim == 3:
        n = w * h * depth
        index = np.zeros((depth, h, w), "u4")
        bits, k = np.meshgrid(np.arange(depth, dtype="u4"), np.arange(h, dtype="u4"), np.arange(w, dtype="u4"), indexing="ij"), 0
        for bit in range(max(w, h, depth).bit_length()):
            for axis, size in ((bits[2], w), (bits[1], h), (bits[0], depth)):
                if 1 << bit < size:
                    index |= (axis >> bit & 1) << k
                    k += 1
        a = colours(np.frombuffer(texels, "u1", n * unit, at).reshape(n, unit)[index])
        while w * 8 > finest:                                    # each slice by itself
            a = ((a[:, ::2, ::2].astype("u2") + a[:, 1::2, ::2] + a[:, ::2, 1::2] + a[:, 1::2, 1::2] + 2) // 4).astype("u1")
            w, h = w // 2, h // 2
        rows = depth // 8
        sheet = a.reshape(rows, 8, h, w, unit).transpose(0, 2, 1, 3, 4).reshape(rows * h, 8 * w, unit)
        return (name, fmt, 1, 0, 0, gamma, 2, depth, 0, 8 * w, rows * h, pitch), swizzle(sheet)
    out, kept, size = b"", 0, None
    for _ in range(mips):
        a, b = (max(1, w >> 2), max(1, h >> 2)) if block else (w, h)
        raw = np.frombuffer(texels, "u1", a * b * unit, at).reshape(a * b, unit)
        at += a * b * unit
        if max(w, h) <= finest or kept == 0 and mips == 1:
            grid = raw.reshape(b, a, unit) if block else colours(raw[order(a, b, 0)])
            out += swizzle(grid)
            kept += 1
            size = size or (w, h)
        w, h = max(1, w >> 1), max(1, h >> 1)
    return (name, fmt, kept, wrap, aniso, gamma, 2, 1, 0, *size, pitch), out


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("pack")
    p.add_argument("out")
    p.add_argument("--finest", type=int, default=1024)
    a = p.parse_args()
    raw = open(a.pack, "rb").read()
    _, count = struct.unpack_from(">2I", raw)
    sections = {}
    for i in range(count):
        tag, at, size, n = struct.unpack_from(">4s3I", raw, 16 + 16 * i)
        sections[tag.decode()] = (raw[at:at + size], n)
    texels, records = b"", b""
    for t in struct.iter_unpack(">24s8B2H2I", sections["TEXS"][0]):
        head, data = picture(t, sections["TEXL"][0], a.finest)
        texels += bytes(-len(texels) % 256)
        *first, pitch = head
        records += struct.pack("<24s8B2H2I", *first, len(texels), pitch)
        texels += data
    # Layouts: a packed normal grows by four bytes, and everything behind it moves.
    layouts, shapes = b"", []
    for i in range(sections["LAYO"][1]):
        n, stride, posed = struct.unpack_from(">3I", sections["LAYO"][0], i * 108)
        old = [struct.unpack_from(">5B", sections["LAYO"][0], i * 108 + 12 + k * 8) for k in range(n)]
        assert not posed, "what bends is not for this player yet"
        new, shift = [], 0
        for index, key, offset, size, kind in sorted(old, key=lambda q: q[2]):
            new.append((index, key, offset + shift, 4 if kind == 6 else size, 1 if kind == 6 else kind))
            shift += 4 * (kind == 6)
        shapes.append((stride, stride + shift, sorted(old, key=lambda q: q[2]), new))
        layouts += (struct.pack("<3I", n, stride + shift, 0) + b"".join(struct.pack("<5B3x", *q) for q in new)).ljust(108, b"\0")
    size = 24 + 18 * 32 + 16 + 8
    materials, of = b"", []
    for i in range(sections["MATS"][1]):
        m = sections["MATS"][0][i * size:(i + 1) * size]
        tail = struct.unpack(">8h2I", m[-24:])
        of.append(tail[-1])
        materials += m[:-24] + struct.pack("<8h2I", *tail)
    models = b"".join(struct.pack("<24s2If2I", *m) for m in struct.iter_unpack(">24s2If2I", sections["MODL"][0]))
    form, parts, vertices, moved = "3ff3f4f2I4B24I3f2I", b"", b"", {}
    rows = list(struct.iter_unpack(">" + form, sections["PART"][0]))
    # A run of vertices reaches to where the next begins.
    ends = sorted({r[12] for r in rows} | {len(sections["VERT"][0])})
    for r in rows:
        at, (stride, wide, old, new) = r[12], shapes[of[r[11]]]
        if at not in moved:
            n = (ends[ends.index(at) + 1] - at) // stride
            v, to = np.frombuffer(sections["VERT"][0], "u1", n * stride, at).reshape(n, stride), np.zeros((n, wide), "u1")
            for (_, _, offset, count, kind), (_, _, there, _, _) in zip(old, new):
                if kind == 6:
                    q = v[:, offset:offset + 4].copy().view(">u4")[:, 0].astype("i8")
                    x, y, z = q & 2047, q >> 11 & 2047, q >> 22 & 1023
                    n3 = np.stack([(x ^ 1024) - 1024, (y ^ 1024) - 1024, ((z ^ 512) - 512) * 2, x * 0], 1) * 32
                    to[:, there:there + 8] = np.clip(n3, -32767, 32767).astype("<i2").view("u1").reshape(n, 8)
                else:
                    wide_type = {1: 2, 2: 4, 3: 2, 4: 1, 5: 2, 7: 1}[kind]
                    b = v[:, offset:offset + count * wide_type].reshape(n, count, wide_type)[:, :, ::-1]
                    to[:, there:there + count * wide_type] = b.reshape(n, -1)
            vertices += bytes(-len(vertices) % 16)
            moved[at] = len(vertices)
            vertices += to.tobytes()
        parts += struct.pack("<" + form, *r[:12], moved[at], *r[13:])
    indices = np.frombuffer(sections["INDX"][0], ">u2").astype("<u2").tobytes()
    table = [("TEXS", records, sections["TEXS"][1]), ("LAYO", layouts, len(shapes)), ("MATS", materials, len(of)), ("MODL", models, sections["MODL"][1]),
             ("PART", parts, len(rows)), ("TEXL", texels, 0), ("VERT", vertices, 0), ("INDX", indices, len(indices) // 2)]
    head, body, at = b"", b"", 4096
    for tag, data, n in table:
        head += tag.encode() + struct.pack("<3I", at + len(body), len(data), n)
        body += data + bytes(-len(data) % 256)
    with open(a.out, "wb") as f:
        f.write((b"RPKv" + struct.pack("<3I", len(table), 0, 0) + head).ljust(at, b"\0") + body)
    print({tag: len(data) for tag, data, _ in table})


main()
