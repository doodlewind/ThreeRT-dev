"""Write the scene file of the native PS3 renderer (native/pack.h).

A cook adds textures, materials, layouts and models, then calls write(). All
arrays come in the machine's own order here and are swapped on the way out.
"""
import struct

import numpy as np

MAGIC = 0x52504B3B
PAGE = 65536
LEVELS = 8
BONES = 60
CLUSTER = 84                        # triangles, so one command draws one
PASSES = ("forward", "forward1", "forward3", "matte", "matte1", "matte3", "far", "farlit", "mirror", "mirrorlit", "depth", "above", "near", "neardry", "beyond", "beyonddry", "flat", "flatdry")
FLAGS = {"two_sided": 1, "blend": 2, "add": 4, "no_depth_write": 8, "alpha_test": 16,
         "no_prepass": 32, "offset": 64, "sky": 128, "no_shadow": 256, "premultiplied": 512, "wet": 1024}
# GCM codes. LINEAR marks an image stored row by row; the rest is in Morton order.
RGB565, ARGB8, DXT1, DXT23, DXT45, B8, G8B8 = 4, 5, 6, 7, 8, 1, 11
LINEAR = 0x20
ANISO = {1: 0, 2: 1, 4: 2, 6: 3, 8: 4, 10: 5, 12: 6, 16: 7}
# Vertex types with their numpy storage. "cmp" packs a unit vector as 11:11:10.
TYPES = {"s16n": 1, "f32": 2, "f16": 3, "u8n": 4, "s16": 5, "cmp": 6, "u8": 7}


def pad(data, size):
    return data + bytes(-len(data) % size)


def name(text, size):
    raw = text.encode()
    assert len(raw) < size or size == 16 and len(raw) <= size, text
    return raw.ljust(size, b"\0")


def cmp_normals(n):
    """Unit vectors to 11:11:10 signed, x in the low bits."""
    n = np.asarray(n, "f4")
    x, y = (np.rint(np.clip(n[..., i], -1, 1) * 1023).astype("i4") & 2047 for i in (0, 1))
    z = np.rint(np.clip(n[..., 2], -1, 1) * 511).astype("i4") & 1023
    return (x | y << 11 | z << 22).astype("u4")


def swizzle(image):
    """Morton order for power-of-two images, x in the lowest bit."""
    h, w = image.shape[:2]
    index = np.zeros((h, w), "u4")
    x, y = np.arange(w, dtype="u4"), np.arange(h, dtype="u4")[:, None]
    at, bit = 0, 0
    while 1 << bit < max(w, h):
        if 1 << bit < w:
            index |= (x >> bit & 1) << at
            at += 1
        if 1 << bit < h:
            index |= (y >> bit & 1) << at
            at += 1
        bit += 1
    out = np.empty_like(image.reshape(w * h, -1))
    out[index.ravel()] = image.reshape(w * h, -1)
    return out


def swizzle3(image):
    """The same for a cube of edge 2^n: x, y, z interleaved from the lowest bit."""
    n = image.shape[0]
    axis = np.arange(n, dtype="u4")
    index = np.zeros((n, n, n), "u4")
    for bit in range(n.bit_length() - 1):
        index |= (axis[None, None] >> bit & 1) << (3 * bit)
        index |= (axis[None, :, None] >> bit & 1) << (3 * bit + 1)
        index |= (axis[:, None, None] >> bit & 1) << (3 * bit + 2)
    out = np.empty_like(image.reshape(n**3, -1))
    out[index.ravel()] = image.reshape(n**3, -1)
    return out


def mips(image, filter=None):
    """Box-filtered levels of a power-of-two image, floats in linear light."""
    levels = [image]
    while max(levels[-1].shape[:2]) > 1:
        a = levels[-1]
        if a.shape[0] > 1:
            a = (a[::2] + a[1::2]) * 0.5
        if a.shape[1] > 1:
            a = (a[:, ::2] + a[:, 1::2]) * 0.5
        levels.append(filter(a) if filter else a)
    return levels


def clusters(points, triangles, cones=True, first=None):
    """Order triangles into clusters the renderer can leave out: those outside
    the view and those that all face away.

    points: a part's int16 positions, triangles: rows of three. Without cones
    they go by place alone, for what has two sides or only the sun sees: that
    leaves neighbours together, which is easier on the vertex units. `first` is
    a facing, 0 to 5 for x, y, z, -x, -y, -z, to draw before the others where it
    hides them. Returns the rows in their new order, the clusters' sizes and their
    records (pack_cluster).
    """
    p = np.asarray(points, "f8")[triangles]
    n = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    length = np.linalg.norm(n, axis=1, keepdims=True)
    n = np.where(length > 0, n / np.maximum(length, 1e-9), 0)
    centre = p.mean(1)
    facing = np.concatenate([n, -n], 1).argmax(1)
    groups = [np.flatnonzero(facing == side) for side in range(6)] if cones else [np.arange(len(n))]
    if cones and first is not None:
        groups.append(groups.pop(first))
    done = []
    while groups:
        ids = groups.pop()
        if len(ids) <= CLUSTER:
            if len(ids):
                done.append(ids)
            continue
        at = centre[ids]
        order = ids[np.argsort(at[:, np.ptp(at, axis=0).argmax()], kind="stable")]
        half = max(1, round(len(ids) / CLUSTER / 2)) * CLUSTER
        groups += [order[:half], order[half:]]
    rows = np.zeros(len(done), [("center", ">i2", 3), ("back", ">i2"), ("half", "u1", 3), ("count", "u1"), ("axis", "i1", 3), ("cutoff", "i1")])
    for row, ids in zip(rows, done):
        q, m = p[ids].reshape(-1, 3), n[ids]
        lo, hi = q.min(0), q.max(0)
        c = np.rint((lo + hi) / 2)
        row["center"], row["count"] = c, len(ids)
        row["half"] = np.minimum(np.ceil((np.maximum(hi - c, c - lo) + 1) / 256), 255)
        row["cutoff"] = 127
        # From behind the apex, in a cone around the axis, no front is seen.
        axis = m.sum(0)
        axis = np.rint(axis / max(np.linalg.norm(axis), 1e-9) * 127)
        long = np.linalg.norm(axis) / 127
        along = m @ axis / 127
        if cones and along.min() > 0.05:
            back = np.ceil((((c - p[ids]) * m[:, None]).sum(2).max(1) / along).max() / 4) + 1
            cutoff = np.ceil(np.sqrt(max(0, 1 - (along.min() / long) ** 2)) * long * 127) + 1
            if abs(back) < 32767 and cutoff < 127:
                row["axis"], row["back"], row["cutoff"] = axis, back, cutoff
    return triangles[np.concatenate(done)] if done else triangles, rows["count"].astype(int), rows.tobytes()


class Pack:
    def __init__(self):
        self.textures, self.texels = [], bytearray()
        self.materials, self.layouts, self.models, self.parts = [], [], [], []
        self.vertices, self.indices = bytearray(), []
        self.index_count = 0
        self.clusters, self.cluster_count = [], 0
        self.cells = None
        self.groups, self.runs, self.links = None, None, None
        self.poses, self.pose_rows = [], 0
        self.texture_ids, self.layout_ids = {}, {}

    def texture(self, label, data, width, height, format, levels=1, repeat=True, aniso=1, srgb=False,
                pitch=0, dimension=2, depth=1):
        """`data` holds every level back to back, in the RSX's order."""
        self.texels += bytes(-len(self.texels) % 128)
        gamma = 7 if srgb else 0
        self.textures.append(struct.pack(">24s8B2H2I", name(label, 24), format, levels, int(repeat), ANISO[aniso],
                                         gamma, dimension, depth, 0, width, height, len(self.texels), pitch))
        self.texels += data
        self.texture_ids[label] = len(self.textures) - 1
        return self.texture_ids[label]

    def layout(self, label, stride, attributes, posed=0):
        """attributes: (register, offset, size, type), and for what is in one of the four poses that a program reads which one, from 1.
        `posed`: bytes that a vertex has in each."""
        raw = struct.pack(">3I", len(attributes), stride, posed)
        for register, offset, size, kind, *key in attributes:
            raw += struct.pack(">5B3x", register, *(key or [0]), offset, size, TYPES[kind])
        self.layouts.append(raw.ljust(12 + 12 * 8, b"\0"))
        self.layout_ids[label] = len(self.layouts) - 1

    def material(self, label, layout, programs, textures=(), flags=()):
        """programs: pass name to (vertex, fragment); textures: unit to label"""
        raw = name(label, 24)
        for p in PASSES:
            v, f = programs.get(p, ("", ""))
            raw += name(v, 16) + name(f, 16)
        units = [-1] * 8
        for unit, texture in dict(textures).items():
            units[unit] = self.texture_ids[texture]
        raw += struct.pack(">8h2I", *units, sum(FLAGS[f] for f in flags), self.layout_ids[layout])
        self.materials.append(raw)
        return len(self.materials) - 1

    def add_vertices(self, raw, align=16):
        self.vertices += bytes(-len(self.vertices) % align)
        at = len(self.vertices)
        self.vertices += raw
        return at

    def add_indices(self, idx):
        idx = np.asarray(idx).astype(">u2").ravel()
        at = self.index_count
        self.indices.append(idx.tobytes())
        self.index_count += len(idx)
        assert self.index_count < 1 << 24, "too many indices for one buffer"
        return at

    def add_clusters(self, records):
        at = self.cluster_count
        self.clusters.append(records)
        self.cluster_count += len(records) // 16
        return at

    def part(self, center, unit, half, material, vertices, levels, lights=(), value=(0, 0, 0, 0), origin=None, under=0, poses=(0, 0)):
        """levels: (first, count) for distances of 0, 4, 8, 16...; the last one repeats.
        A third number is the first of the clusters its triangles are in. The places
        count from `origin`, or from the middle of the box. `poses`: bytes from its vertices to the first of its poses, that were
        added right after them, and from one to the next."""
        lights = [*(list(lights) + [255] * 3)[:3], under]
        levels = [(*level, 0xFFFFFFFF)[:3] for level in levels]
        levels += [levels[-1]] * (LEVELS - len(levels))
        self.parts.append(struct.pack(">3ff3f4f2I4B24I3f2I", *center, unit, *half, *value, material,
                                      vertices, *lights, *(v for level in levels for v in level), *(center if origin is None else origin), *poses))
        return len(self.parts) - 1

    def model(self, label, first, count, radius, poses=None):
        """poses: float [frames, bones, 3, 4], from the shape's own space to the posed one"""
        bones, at = 0, self.pose_rows
        if poses is not None:
            bones = poses.shape[1]
            assert bones <= BONES
            self.poses.append(np.asarray(poses, ">f4").tobytes())
            self.pose_rows += poses.shape[0] * bones * 3
        self.models.append(struct.pack(">24s2If2I", name(label, 24), first, count, radius, bones, at))

    def visibility(self, first, step, bits):
        """What can be seen of model 0 from the cells of a grid. first: the middle of
        the first cell, step: their size, both x, y, z; bits: bool [z, y, x, parts],
        all false for a cell nobody surveyed."""
        *count, n = bits.shape
        packed = np.packbits(bits, axis=3, bitorder="little")
        packed = np.concatenate([packed, bits.any(-1)[..., None].astype("u1")], axis=3)
        self.cells = struct.pack(">3I6f3I", *count[::-1], *first, *step, n, packed.shape[3], 0) + packed.tobytes()

    def detail(self, boxes, reach, made, into, links):
        """For parts that are runs of a prepared scene, the first of model 0 in
        order: boxes [n, 6] and `reach` [n] of the groups, which of them made and
        which replaces each run, -1 for none, and which stands on which."""
        n = len(reach)
        assert n < 0xFFFF, "too many groups"
        rows = np.zeros((-(-n // 4) * 4, 7), "f4")
        rows[:, 6] = 1e18
        rows[:n, :6], rows[:n, 6] = boxes, reach
        self.groups = rows.reshape(-1, 4, 7).transpose(0, 2, 1).astype(">f4").tobytes()
        self.runs = np.column_stack([made, into]).astype("i4").astype(">u2").tobytes()
        self.links = np.asarray(links).reshape(-1, 2).astype(">u2").tobytes()

    def write(self, path):
        sections = [("TEXS", self.textures), ("LAYO", self.layouts), ("MATS", self.materials), ("MODL", self.models),
                    ("PART", self.parts)]
        table = [(tag, b"".join(rows), len(rows)) for tag, rows in sections]
        if self.poses:
            table.append(("POSE", b"".join(self.poses), self.pose_rows))
        if self.clusters:
            table.append(("CLUS", b"".join(self.clusters), self.cluster_count))
        if self.groups:
            table += [("GRPS", self.groups, len(self.groups) // 112), ("RUNS", self.runs, len(self.runs) // 4),
                      ("LINK", self.links, len(self.links) // 4)]
        if self.cells:
            table.append(("CELL", self.cells, 1))
        table += [("TEXL", bytes(self.texels), 0), ("VERT", bytes(self.vertices), 0), ("INDX", b"".join(self.indices), self.index_count)]
        save(path, table)
        return {tag: len(data) for tag, data, _ in table}


def save(path, table):
    """table: rows of a tag, its bytes and how many records they are"""
    head, at = b"", PAGE
    for tag, data, count in table:
        head += struct.pack(">4s3I", tag.encode(), at, len(data), count)
        at += -(-len(data) // PAGE) * PAGE
    with open(path, "wb") as f:
        f.write(pad(struct.pack(">4I", MAGIC, len(table), 0, 0) + head, PAGE))
        for _, data, _ in table:
            f.write(pad(data, PAGE))
