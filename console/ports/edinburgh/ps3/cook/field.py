"""The street's light where things move: field.bin beside the pack.

Every half metre of ground has the light a body gets there, by the same bake
that lights the street, and the three lamps that reach it. The app blends the
four samples around a body and sends the result with its node.

    sky from the side, sky from above, two suns, circuit, manual lamp: roots
    three times a lamp and how much of it can be seen
"""
import numpy as np
from scipy.spatial import KDTree

import bake
import world

ORIGIN, SIZE, STEP = (-64.0, 295.0), (248, 140), 0.5


def build(out, workers):
    w, h = SIZE
    y, x = np.mgrid[:h, :w] * STEP
    x, y = x.ravel() + ORIGIN[0], y.ravel() + ORIGIN[1]
    heights = np.fromfile(out / "heights.bin", ">u2").reshape(1120, 1984)
    ground = heights[(np.arange(h) * 8)[:, None], np.arange(w) * 8].ravel()
    ids = np.flatnonzero(ground)
    at = np.column_stack([x[ids], y[ids], 70 + ground[ids] * 0.001 + 1.05])
    ways = np.array([[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]], "f4")
    light, lamps = bake.solve(np.repeat(at, 5, 0).astype("f4"), np.tile(ways, (len(at), 1)), workers)
    light, lamps = light.reshape(-1, 5, 6), lamps.reshape(-1, 5, 16)
    inside = light[..., 5].mean(1)
    side, up = light[:, 1:, :5].mean(1), light[:, 0, :5]
    # What the sun and the lamps bounce comes from walls and ground alike.
    both = side * 0.75 + up * 0.25
    roots = np.column_stack([world.root(side[:, :1], 1), world.root(up[:, :1], 1), world.root(both[:, 1:3], world.SUN),
                             world.root(both[:, 3:5], world.LAMP)])
    seen = lamps.max(1) / 255
    reach = np.zeros_like(seen)
    table = np.fromfile(out / "lamps.bin", ">f4").reshape(-1, 6)
    for i, (lx, ly, lz, r, cd, _) in enumerate(table):
        d2 = (at[:, 0] - lx) ** 2 + (at[:, 1] - ly) ** 2 + (at[:, 2] - lz) ** 2
        reach[:, i] = cd * (1 - (d2 / r**2) ** 2).clip(0, 1) ** 2 / (d2 + 0.2)
    best = np.argsort(-(reach * seen), axis=1)[:, :3]
    share = np.rint(np.take_along_axis(seen, best, 1) * 255).astype("u1")
    row = np.zeros((len(ids), 12), "u1")
    row[:, :6] = roots
    row[:, 6::2], row[:, 7::2] = best, share
    # Places inside a wall, or without ground, take the nearest open one.
    open = inside < 0.35
    tree = KDTree(np.column_stack([x[ids][open], y[ids][open]]))
    _, near = tree.query(np.column_stack([x, y]))
    table = row[open][near]
    table[ids[open]] = row[open]
    table.astype("u1").tofile(out / "field.bin")
    print("field", len(ids), "places, open", int(open.sum()), "mean", roots.mean(0).round(1), flush=True)
