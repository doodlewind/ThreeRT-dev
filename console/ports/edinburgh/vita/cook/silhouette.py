"""Keep edges that would otherwise expose sky through a solid facade.

The survey measures the surface behind a visible triangle when that triangle
is absent. Losing a stone carving in front of another stone and dropping
the only surface in a window cause very different errors on the display.
All extra rays run on the host. The Vita still reads one index prefix.
"""

import numpy as np
from city import City
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene
from visibility import cube


def probes(positions, radius=5.0):
    """A deterministic cover of the occupied street cells."""
    used = [0]
    dist = np.full(len(positions), np.inf)
    while True:
        delta = positions - positions[used[-1]]
        np.minimum(dist, np.sum(delta * delta, axis=1), out=dist)
        candidate = int(dist.argmax())
        if dist[candidate] <= radius * radius:
            return used
        used.append(candidate)


def depth_weight(full, backdrop, eye, rays):
    origin = np.empty_like(rays)
    origin[:] = eye
    hit = full.run(origin, rays, output=1)
    seen = hit["primID"] >= 0
    d = rays[seen]
    # Move past the front surface. Quantized, split corners can coincide
    # and are not useful backing surfaces.
    origin = eye + d * (hit["tfar"][seen, None] + 0.018)
    behind = backdrop.run(origin, d, output=1)
    r = np.where(behind["primID"] < 0, np.inf, behind["tfar"])
    # Weight changes in depth by distance, with the largest increase
    # reserved for an uncovered ray. Accumulate in integer hundredths.
    tier = np.searchsorted(np.array([0.04, 0.15, 0.75, 2.0, 10.0, 9998.0], "f4"), r)
    loss = np.array([67, 87, 109, 143, 171, 212, 332], "u2")[tier]
    return hit["primID"][seen], loss


def measure(city, sites, target, offsets, variants):
    # Approximate what remains at the usual outdoor display budget. A full
    # sphere includes the active prefixes of all batches around that eye.
    cells = np.unique(np.concatenate([v[1] for v in variants]))
    selected = cells[probes(sites[cells])]
    decks = {int(i): [] for i in selected}
    for batch, eyes, biases, order, counts, _ in variants:
        source = target[offsets[batch] + order]
        for i, bias in zip(eyes, biases):
            if i not in decks:
                continue
            n = counts[max(0, min(len(counts) - 1, 12 - int(bias)))]
            if n:
                decks[i].append(source[:n])
    total = np.zeros(len(city.pos), "i8")
    count = np.zeros(len(city.pos), "u4")
    greatest = np.zeros(len(city.pos), "u2")
    full = city.scene()
    rays = cube(344)
    rays /= np.linalg.norm(rays, axis=1)[:, None]
    for number, i in enumerate(selected):
        if not decks[i]:
            continue
        scenery = city.pos[np.concatenate(decks[i])]
        backdrop = EmbreeScene()
        TriangleMesh(backdrop, scenery)
        ids, loss = depth_weight(full, backdrop, sites[i], rays)
        np.add.at(total, ids, loss)
        np.add.at(count, ids, 1)
        np.maximum.at(greatest, ids, loss)
        if number % 32 == 0:
            print("Building silhouettes", number, "/", len(selected), flush=True)
    # Retain thin details visible from just one side of a close.
    average = total / np.maximum(count, 1)
    return np.where(count > 0, (0.88 * average + 0.12 * greatest) * 0.01, 1.14).astype(
        "f4"
    )


def refine(city, sites, target, offsets, tags, names, variants):
    variants = list(variants)
    loss = measure(
        city if city is not None else City(), sites, target, offsets, variants
    )
    ground = np.isin(
        tags, np.flatnonzero(np.isin(names, ["paving", "water", "flags", "road"]))
    )
    levels = 2 ** ((np.arange(16) - 9) * 0.5)
    for batch, eyes, bias, order, counts, score in variants:
        start = offsets[batch]
        if not ground[start]:
            # Partial normalization prevents an entire wall gaining priority
            # at the expense of all the nearby street furniture.
            gain = loss[target[start + order]] ** 0.6
            rank = score * gain
            scale = np.exp2(0.70 * np.mean(np.log2(gain), dtype=np.float64))
            level = np.searchsorted(levels, rank / scale)
            order = order[np.argsort(-rank, kind="stable")]
            # Preserve the set of active batches in every prefix. Limit
            # growth in a single level and retain the complete first one.
            for j in range(1, len(counts)):
                old = counts[j]
                if old:
                    n = np.count_nonzero(level >= j)
                    counts[j] = min(
                        counts[j - 1], max(old * 2, old + 8), max(n, min(old, 2))
                    )
        yield batch, eyes, bias, order, counts
