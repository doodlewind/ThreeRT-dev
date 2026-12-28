"""Bake a shared dictionary of visible index lists for the walkable streets.

For each batch, nearby eyes observing similar surfaces reuse a single U16
index buffer. Its prefixes are ranked by projected contribution. Every variant
references the parent batch's vertices and can be drawn without CPU decoding.
"""

import itertools
import struct

import numpy as np
from city import CACHE, OUT
from mesh import CHUNK, LEVELS, SITES
from scipy.sparse import csr_matrix

BATCH = np.dtype(
    [
        ("bounds", "<f4", 10),
        ("mat", "<u4"),
        ("part", "<u4"),
        ("offset", "<u4"),
        ("verts", "<u4"),
        ("counts", "<u2", LEVELS),
    ]
)


def projected_hits(target, sites, air=False):
    folder = CACHE / ("air" if air else "detail")
    valid = [i for i in range(len(sites)) if (folder / f"{i}.bin").exists()]
    if not valid:
        raise ValueError("No high resolution visibility samples")
    inverse = np.full(target.max() + 1, -1, "i4")
    inverse[target] = np.arange(len(target))
    counts, offsets, indices = [], [0], []
    for i in valid:
        a = np.fromfile(folder / f"{i}.bin", "<u4").reshape(-1, 2)
        a = a[a[:, 0] < len(inverse)]
        ids = inverse[a[:, 0]]
        indices.append(ids[ids >= 0])
        counts.append(np.minimum(a[ids >= 0, 1], 4096).astype("u2"))
        offsets.append(offsets[-1] + len(indices[-1]))
    obs = csr_matrix(
        (np.concatenate(counts), np.concatenate(indices), offsets),
        shape=(len(valid), len(target)),
    ).tocsc()
    r2 = np.sum((sites[:, None, :3] - sites[valid, :3]) ** 2, axis=2)
    if air:
        # Ellipsoidal footprints grow together with the probe spacing.
        scale = sites[:, 3, None]
        norm = r2 / (scale * scale)
        weights = np.where(norm <= 3.7, (1.0 + norm * 1.15) ** (-2.3), 0).astype("f4")
        return obs, csr_matrix(weights)

    weights = np.where(r2 <= 65, (1 + r2 * 0.1092) ** (-2.6), 0).astype("f4")
    weights[r2.min(1) >= 35] = 0
    return obs, csr_matrix(weights)


def sectors(d, limit):
    # Bisect spherical k-means groups in visibility space. A view behind a
    # building can differ greatly from another view a metre around the corner.
    def candidate(group):
        if len(group) < 3:
            return 0, None
        a = d[group]
        mean = a.mean(0)
        mean /= np.linalg.norm(mean) + 1e-8
        left = np.argmin((a * mean).sum(1))
        x = (a * a[left]).sum(1)
        if x.min() > 0.78:
            return 0, None
        right = x.argmin()
        m = x > (a * a[right]).sum(1)
        for _ in range(2):
            if m.all() or not m.any():
                return 0, None
            b, c = a[m].mean(0), a[~m].mean(0)
            b /= np.linalg.norm(b) + 1e-9
            c /= np.linalg.norm(c) + 1e-9
            m = (a * (b - c)).sum(1) > 0
        if m.all() or not m.any():
            return 0, None
        return np.sum(1 - (a * mean).sum(1)), (group[m], group[~m])

    groups = [np.arange(len(d))]
    pool = [candidate(groups[0])]
    while len(groups) < limit:
        i = np.argmax([cost for cost, _ in pool])
        if pool[i][0] <= 0.02:
            break
        split = pool.pop(i)[1]
        groups.pop(i)
        groups.extend(split)
        pool.extend(map(candidate, split))
    return groups


def estimate(obs, weights, offsets, priority, limit, with_scores=False):
    levels = 2 ** ((np.arange(LEVELS) - 9) * 0.5)
    for i, (l, r) in enumerate(itertools.pairwise(offsets)):
        hits = weights @ obs[:, l:r]
        eyes = np.flatnonzero(np.diff(hits.indptr))
        if not len(eyes):
            continue
        pixels = hits[eyes].toarray()
        feat = np.sqrt(pixels[:, :: max(1, (r - l) // 160)]) ** 0.74
        feat /= np.maximum(np.linalg.norm(feat, axis=1), 1e-6)[:, None]
        for group in sectors(feat, limit):
            hits = np.sqrt(pixels[group]) * priority[l:r]
            # Normalize each eye before mixing nearby and far-away views.
            # Store its projected-size correction in half stops.
            mean = hits.sum(1) / (hits > 0).sum(1)
            relative = hits / mean[:, None]
            score = 0.64 * relative.mean(0) + 0.36 * relative.max(0)
            bias = np.rint(2 * np.log2(mean)).astype("i4").clip(-15, 15)
            level = np.searchsorted(levels, score)
            order = np.flatnonzero(score > 0)
            order = order[np.argsort(-level[order], kind="stable")]
            counts = [len(order)] + [
                np.count_nonzero(level >= j) for j in range(1, LEVELS)
            ]
            item = (i, eyes[group], bias, order, counts)
            if with_scores:
                yield (*item, score[order].astype("f4"))
            else:
                yield item


def write_lists(sites, variants, air):
    meta = (OUT / "edrt-city.bin").read_bytes()
    magic, n, parts = struct.unpack_from("<4sII", meta)
    assert magic == b"ECT2"
    rows = np.frombuffer(meta, dtype=BATCH, offset=12, count=n)
    w, h, x, y, step = struct.unpack_from("<II3f", meta, 12 + n * BATCH.itemsize)
    cells = [[] for _ in range(w * h)]
    xy = np.rint((sites[:, :2] - [x, y]) / step).astype("i4")
    grid = xy[:, 0] + xy[:, 1] * w
    label, prefix, version = "views", "index", b"EVW1"
    if air:
        cells = [[] for _ in range(len(sites))]
        grid = np.arange(len(sites))
        label, prefix, version = "air", "aerial", b"EAV1"
    meshes = [
        np.memmap(OUT / f"edrt-mesh{i}.bin", mode="r", dtype="u1") for i in range(parts)
    ]
    data = bytearray()
    files, descriptions = [], []
    for batch, eyes, bias, order, counts in variants:
        b = rows[batch]
        start = int(b["offset"]) + int(b["verts"]) * 16
        indices = np.frombuffer(
            meshes[b["part"]], offset=start, count=int(b["counts"][0]) * 3, dtype="<u2"
        )
        raw = indices.reshape(-1, 3)[order].tobytes()
        if len(data) + len(raw) > CHUNK:
            files.append(data)
            data = bytearray()
        for site, adjustment in zip(eyes, bias):
            cells[grid[site]].append((len(descriptions), int(adjustment) + 16))
        descriptions.append(
            struct.pack("<HHI16H", batch, len(files), len(data), *counts)
        )
        data.extend(raw)
        data.extend(bytes(-len(raw) % 16))
    files.append(data)
    with open(OUT / f"edrt-{label}.bin", "wb") as file:
        file.write(
            struct.pack("<4sIII", version, len(descriptions), len(files), len(cells))
        )
        if air:
            file.write(sites.astype("<f4").tobytes())
        file.write(b"".join(descriptions))
        for cell in cells:
            file.write(struct.pack("<H", len(cell)))
            file.write(np.array(cell, dtype="<u2").tobytes())
    for i, blob in enumerate(files):
        (OUT / f"edrt-{prefix}{i}.bin").write_bytes(blob)
    print(
        len(descriptions),
        "variants,",
        sum(map(len, files)),
        "index bytes,",
        len(files),
        "parts",
    )


def build(target, offsets, tags, names, air=False, city=None):
    sites = np.load(CACHE / "air" / "probes.npy" if air else SITES / "eyes.npy")
    priority = np.ones(len(tags), "f4")
    for i, tag in enumerate(names):
        priority[tags == i] = {
            "fronts": 1.6,
            "fabric": 1.32,
            "plain": 1.21,
            "lamp": 1.8,
            "paving": 0.8,
            "flags": 0.88,
            "water": 0.65,
            "kirk": 1.08,
            "pane": 1.5,
        }.get(tag, 1.0)
    if air:
        priority[tags == names.tolist().index("paving")] = 0.56
    variants = estimate(
        *projected_hits(target, sites, air),
        offsets,
        priority,
        6 if air else 22,
        with_scores=not air,
    )
    if not air:
        from silhouette import refine

        variants = refine(city, sites, target, offsets, tags, names, variants)
    write_lists(sites, variants, air)


if __name__ == "__main__":
    src = np.load(CACHE / "source.npz")
    for air in (False, True):
        build(src["target"], src["offsets"], src["tags"], src["tag_names"], air)
