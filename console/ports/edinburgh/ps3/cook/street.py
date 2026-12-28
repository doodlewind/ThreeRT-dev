"""The visible street as single-sided, evenly sized triangles.

The survey is double sided and mixes slabs of ten metres with ornament of a
centimetre. Every triangle here faces the side people see, a sheet seen from
both sides appears twice, and long edges are split so light can vary along them.
"""
import json

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene
from scipy.spatial import KDTree

NEAR = np.array([[-72, 284, 84], [72, 380, 95]], "f4")   # where people walk

GROUND = ("road", "flags", "paving")


def spread(edges, ground, eyes):
    """The longest edge allowed around a point: 1.5 m in the street and more far
    away. Walls people pass within three metres have light of a finer grain."""
    away = np.linalg.norm(np.maximum(0, np.maximum(NEAR[0] - edges, edges - NEAR[1])), axis=-1)
    beside = eyes.query(edges, distance_upper_bound=5, workers=-1)[0]
    fine = np.where(ground, 1.5, 0.8 + 0.7 * ((np.minimum(beside, 5) - 3) / 2).clip(0, 1))
    return fine + 0.09 * away


def places(pos, most=64):
    """Corners by the place they share, as rows of equal length."""
    p = pos.reshape(-1, 3)
    order = np.argsort(np.ascontiguousarray(p).view("V12").ravel(), kind="stable")
    row = p[order]
    first = np.flatnonzero(np.r_[True, (row[1:] != row[:-1]).any(1)])
    size = np.diff(np.r_[first, len(p)])
    for count in np.unique(size):
        if 2 <= count <= most:
            ids = order[first[size == count][:, None] + np.arange(count)]
            yield from np.array_split(ids, max(1, ids.size * count // 40_000_000))


def smooth(pos, normal, cosine):
    """Average normals of corners at one place that lie within a cone of each other."""
    n = normal.reshape(-1, 3)
    a = np.roll(pos, -1, 1) - pos
    b = np.roll(pos, 1, 1) - pos
    angle = np.arctan2(np.linalg.norm(np.cross(a, b), axis=2), (a * b).sum(2)).ravel()
    out = n.copy()
    for ids in places(pos):
        m = n[ids]
        near = np.einsum("aik,ajk->aij", m, m) >= cosine
        total = np.einsum("aij,aj,ajk->aik", near.astype("f4"), angle[ids], m)
        length = np.linalg.norm(total, axis=2, keepdims=True)
        out[ids] = np.where(length > 1e-5, total / np.maximum(length, 1e-9), m)
    return out.reshape(normal.shape)


def bevel(tri, cosine=np.cos(np.radians(62)), ratio=6, width=0.035):
    """A narrow face beside a wide one bends away from it instead of standing
    apart: it takes the normal and the texture of the wide one where they meet.
    A chamfered stone then needs one vertex a corner, not three. The sides of
    a joint, under `width` metres deep, may turn by a right angle. The corners
    at their other edge are `soft`, and `flat` is the normal of the wide face:
    a coarser level may take that face as far as there."""
    pos, uv = tri["pos"], tri["uv"].reshape(-1, 2).copy()
    cross = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    area = np.linalg.norm(cross, axis=1) / 2
    face = np.repeat(cross / np.maximum(area * 2, 1e-12)[:, None], 3, 0)
    longest = np.linalg.norm(pos - np.roll(pos, -1, 1), axis=2).max(1)
    thin = np.repeat(2 * area / np.maximum(longest, 1e-9) < width, 3)
    area = np.repeat(area, 3)
    rgb = tri["color"].reshape(-1, 3)
    n = tri["normal"].reshape(-1, 3).copy()
    wide = np.full(len(n), -1)
    for ids in places(pos):
        f = face[ids]
        cos = np.einsum("aik,ajk->aij", f, f)
        same = abs(rgb[ids][:, :, None] - rgb[ids][:, None]).max(3) < 0.03
        patch = np.einsum("aij,aj->ai", ((cos > 0.998) & same).astype("f4"), area[ids])
        gain = np.where(((cos >= cosine) | thin[ids][:, :, None] & (cos > -0.1)) & same & (patch[:, None] > ratio * patch[:, :, None]), patch[:, None], 0)
        best = gain.argmax(2)
        found = np.take_along_axis(gain, best[..., None], 2)[..., 0] > 0
        wide[ids[found]] = np.take_along_axis(ids, best, 1)[found]
    met = wide >= 0
    n0, uv0 = n.copy(), uv.copy()
    n[met], uv[met] = n0[wide[met]], uv0[wide[met]]
    # The other edge of a narrow face: its texture goes on from the wide one,
    # and it meets the next narrow face half way.
    met = met.reshape(-1, 3)
    edge = met.any(1)[:, None] & ~met
    who, k = np.nonzero(edge)
    from_ = wide.reshape(-1, 3)[who, met[who].argmax(1)] // 3
    p, w = pos[from_].astype("f8"), tri["uv"][from_]
    e1, e2, d = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0], pos[who, k] - p[:, 0]
    a, b, c = (e1 * e1).sum(1), (e1 * e2).sum(1), (e2 * e2).sum(1)
    x, y = (d * e1).sum(1), (d * e2).sum(1)
    det = a * c - b * b
    ok = det > 1e-4 * a * c
    flat = n.copy()
    flat[who * 3 + k] = n[who * 3 + met[who].argmax(1)]
    det = np.where(ok, det, 1)
    s, t = (c * x - b * y) / det, (a * y - b * x) / det
    on = w[:, 0] + (w[:, 1] - w[:, 0]) * s[:, None] + (w[:, 2] - w[:, 0]) * t[:, None]
    ok &= abs(on - tri["uv"][who, k]).max(1) < 1e3
    uv[(who * 3 + k)[ok]] = on[ok]
    soft = edge.ravel()
    for ids in places(pos):
        m = soft[ids]
        busy = m.any(1)
        ids, m = ids[busy], m[busy]
        f = face[ids]
        near = (np.einsum("aik,ajk->aij", f, f) > -0.1) & m[:, None] & (abs(rgb[ids][:, :, None] - rgb[ids][:, None]).max(3) < 0.03)
        total = np.einsum("aij,aj,ajk->aik", near.astype("f4"), area[ids], f)
        length = np.linalg.norm(total, axis=2, keepdims=True)
        n[ids[m]] = np.where(length > 1e-3 * area[ids][..., None], total / np.maximum(length, 1e-12), f)[m]
    print("narrow faces", int(met.any(1).sum()), "of", len(pos), flush=True)
    flat = np.where(soft[:, None], flat, n)
    return dict(tri, normal=n.reshape(-1, 3, 3), uv=uv.reshape(-1, 3, 2), flat=flat.reshape(-1, 3, 3), soft=soft.reshape(-1, 3, 1).astype("f4"))


def split(tri, tags, eyes):
    """Halve edges longer than `spread` until none is left. An edge is always
    cut at its middle, so the two triangles that share it stay closed."""
    done = []
    while len(tri["pos"]):
        p = tri["pos"]
        q = np.roll(p, -1, 1)
        ratio = np.linalg.norm(q - p, axis=2) / spread((p + q) * 0.5, np.isin(tags[tri["tag"]], GROUND)[:, None], eyes)
        long = ratio.max(1) > 1
        done.append({k: v[~long] for k, v in tri.items()})
        tri = {k: v[long] for k, v in tri.items()}
        if not len(tri["pos"]):
            break
        turn = (ratio[long].argmax(1)[:, None] + np.arange(3)) % 3
        halves = [{}, {}]
        for key, v in tri.items():
            if v.ndim < 3:
                halves[0][key] = halves[1][key] = v
                continue
            a, b, c = (v[np.arange(len(v)), turn[:, i]] for i in range(3))
            # The same sum whichever way round the neighbour sees the edge.
            m = (a + b) * 0.5
            if key in ("normal", "flat"):
                m /= np.maximum(np.linalg.norm(m, axis=1, keepdims=True), 1e-9)
            halves[0][key] = np.stack([a, m, c], 1)
            halves[1][key] = np.stack([m, b, c], 1)
        tri = {k: np.concatenate([halves[0][k], halves[1][k]]) for k in tri}
    return {k: np.concatenate([d[k] for d in done]) for k in done[0]}


def solid(pos):
    scene = EmbreeScene()
    TriangleMesh(scene, np.ascontiguousarray(pos, "f4"))
    return scene


def seen(scene, p, d, reach=1.0):
    """Which rays from p along d run further than `reach`."""
    return scene.run(p, d, query="DISTANCE") > reach


def shallow(tri, tags, scene):
    """Paving without what no one standing on it sees. Its stones are boxes with
    a finger's gap between them on a bed of their own size: an eye sees their
    sides a little way down and nothing of the bed. The console would draw all
    of it before it hides it, several times what is seen in the end."""
    ground = np.flatnonzero(np.isin(tags[tri["tag"]], GROUND))
    pos = tri["pos"][ground]
    face = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
    hits = np.zeros(len(ground), "i4")
    for v in np.random.default_rng(5).dirichlet((1, 1, 1), 24).astype("f4"):
        some = np.zeros(len(ground), bool)
        for e in np.radians((6, 16, 30, 48, 68)):
            for a in np.arange(8) * np.pi / 4 + e:
                d = np.array([np.cos(e) * np.cos(a), np.cos(e) * np.sin(a), np.sin(e)], "f4")
                ids = np.flatnonzero((hits < 2) & ~some & (face @ d > 0.05))
                some[ids] = seen(scene, np.einsum("i,aij->aj", v, pos[ids]) + face[ids] * 0.002, np.tile(d, (len(ids), 1)))
        hits += some
    # A bed shows through wide gaps; a sliver of a side is not worth its cost.
    keep = hits > np.where(face[:, 2] > 0.7, 0, 1)
    flat = pos.reshape(-1, 3)
    _, index = np.unique(np.ascontiguousarray(flat).view("V12").ravel(), return_inverse=True)
    count = index.max() + 1
    at = np.zeros((count, 3), "f4")
    at[index] = flat
    index = index.reshape(-1, 3)
    # A side stays or goes as a whole, not one half of it.
    turn = np.rint(face * 4).astype("i8") @ [1, 16, 256]
    ends = np.sort(np.concatenate([index[:, [i, (i + 1) % 3]] for i in range(3)]), 1)
    _, key = np.unique(np.column_stack([ends, np.tile(turn, 3)]), axis=0, return_inverse=True)
    key = key.reshape(3, -1)
    held = np.zeros(key.max() + 1, bool)
    for k in key:
        held[k[keep]] = True
    keep |= held[key].any(0) & (abs(face[:, 2]) < 0.7)
    print("paving no one sees", int((~keep).sum()), "of", len(ground), flush=True)
    drop, ground, pos, face, index = ground[~keep], ground[keep], pos[keep], face[keep], index[keep]

    # The lower edges of the sides, and how high the stone stands over their ends.
    on_top = np.zeros(count, bool)
    on_top[index[face[:, 2] > 0.7]] = True
    side = abs(face[:, 2]) < 0.7
    a, b, c = (np.concatenate([index[side][:, (i + k) % 3] for i in range(3)]) for k in range(3))
    way, out = at[b] - at[a], np.tile(face[side], (3, 1))
    run = np.hypot(way[:, 0], way[:, 1])
    tall = np.full(count, np.inf, "f4")
    up = abs(way[:, 2]) > 2 * run
    np.minimum.at(tall, np.where(way[:, 2] > 0, a, b)[up], abs(way[up, 2]))
    along = ((at[c] - at[a])[:, :2] * way[:, :2]).sum(1) / np.maximum(run, 1e-9) ** 2
    above = at[c, 2] - at[a, 2] - along * way[:, 2]
    key = np.minimum(a, b).astype("i8") * count + np.maximum(a, b)
    foot = (run >= abs(way[:, 2])) & (above > 1e-4) & ~np.isin(key, key[~up & (above < -1e-4)])
    low = np.zeros(count, bool)
    low[a[foot]] = low[b[foot]] = True
    low &= ~on_top & np.isfinite(tall) & (tall > 0.02)
    foot &= low[a] | low[b]
    edge, out = np.stack([a, b], 1)[foot], np.arctan2(out[foot, 1], out[foot, 0])
    high = np.where(np.isfinite(tall[edge]), tall[edge], 0)
    high = np.where(high > 0, high, high.max(1, keepdims=True))

    # Down each, along its whole length, until nothing looks in from above.
    # The long joints are seen deepest almost along themselves.
    steps = 12
    turns = np.radians((0, -30, 30, -55, 55, -72, 72, -81, 81, -86, 86))
    down, on = np.full(len(edge), steps), np.arange(len(edge))
    for k in range(steps - 1, -1, -1):
        found = np.zeros(len(on), bool)
        for t in (0.5, 0.03, 0.97, 0.27, 0.73):
            for e in np.radians((40, 20, 60, 8, 75)):
                for turn in turns:
                    left = np.flatnonzero(~found)
                    a, b = edge[on[left]].T
                    p = at[a] * (1 - t) + at[b] * t
                    p[:, 2] += high[on[left]] @ [1 - t, t] * k / steps
                    p[:, 0] += np.cos(out[on[left]]) * 0.0015
                    p[:, 1] += np.sin(out[on[left]]) * 0.0015
                    w = out[on[left]] + turn
                    d = np.stack([np.cos(w) * np.cos(e), np.sin(w) * np.cos(e), np.full(len(w), np.sin(e))], 1)
                    found[left] = seen(scene, p.astype("f4"), d.astype("f4"))
        on = on[found]
        down[on] = k
    deep = np.full(count, steps)
    np.minimum.at(deep, edge.ravel(), np.repeat(down, 2))
    tall[~low] = 0
    rise = np.clip(tall * (np.minimum(deep, steps - 1) - 1) / steps, 0, np.maximum(tall - 0.008, 0)).astype("f4")
    rise[rise < 0.008] = 0
    print("feet of stones", int(low.sum()), "raised", int((rise > 0).sum()), "by", np.percentile(rise[rise > 0] * 100, [10, 50, 90]).round(1).tolist(), "cm", flush=True)
    up = rise[index]

    # Its texture stays where it was on the side.
    uv = tri["uv"][ground].copy()
    p = pos.astype("f8")
    e1, e2 = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
    a, b, c = (e1 * e1).sum(1), (e1 * e2).sum(1), (e2 * e2).sum(1)
    det = a * c - b * b
    ok = det > 1e-6 * a * c
    det = np.where(ok, det, 1)
    s, t = (c * e1[:, 2] - b * e2[:, 2]) / det * ok, (a * e2[:, 2] - b * e1[:, 2]) / det * ok
    climb = (uv[:, 1] - uv[:, 0]) * s[:, None] + (uv[:, 2] - uv[:, 0]) * t[:, None]
    tri["uv"][ground] = uv + climb[:, None] * up[:, :, None]
    pos[:, :, 2] += up
    tri["pos"][ground] = pos
    keep = np.ones(len(tri["pos"]), bool)
    keep[drop] = False
    return {k: v[keep] for k, v in tri.items()}


def bed(tri, tags, scene, step=0.75):
    """What lies under the paving instead of the stones' own beds: one sheet a
    little below them, so a wide joint shows the dark and not the sky."""
    ids = np.flatnonzero(np.isin(tags[tri["tag"]], GROUND) & (tri["normal"][:, :, 2].min(1) > 0.7))
    n = 5
    w = np.array([(i, j, n - i - j) for i in range(n + 1) for j in range(n + 1 - i)], "f4") / n
    p = np.einsum("ki,aij->akj", w, tri["pos"][ids]).reshape(-1, 3)
    lo = p[:, :2].min(0) - 2 * step
    x, y = np.floor((p[:, :2] - lo) / step).astype(int).T
    h, width = y.max() + 3, x.max() + 3
    low = np.full((h, width), 1e9, "f4")
    np.minimum.at(low, (y, x), p[:, 2])
    corner = np.minimum(np.minimum(low, np.roll(low, 1, 0)), np.minimum(np.roll(low, 1, 1), np.roll(low, (1, 1), (0, 1)))) - 0.05
    y, x = np.nonzero(low < 1e8)
    at = lambda i, j: np.column_stack([lo[0] + (x + i) * step, lo[1] + (y + j) * step, corner[y + j, x + i]])
    quad = np.stack([at(0, 0), at(1, 0), at(1, 1), at(0, 1)], 1).astype("f4")
    # Not where it would hang over an area or stick out of a stair. A joint
    # lets few rays through.
    ways = [(np.cos(a) * np.cos(e), np.sin(a) * np.cos(e), np.sin(e)) for e in np.radians((12, 35)) for a in np.arange(8) * np.pi / 4 + e] + [(0, 0, 1)]
    free = np.zeros(len(quad), "i4")
    spots = [(u, v) for u in (0.1, 0.35, 0.65, 0.9) for v in (0.1, 0.35, 0.65, 0.9)]
    for u, v in spots:
        q = np.einsum("i,aij->aj", np.array([(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v], "f4"), quad)
        q[:, 2] += 0.01
        for d in ways:
            free += seen(scene, q, np.tile(np.array(d, "f4"), (len(q), 1)))
    keep = free < 0.09 * len(ways) * len(spots)
    print("bed of", len(quad), "squares, left out", int((~keep).sum()), flush=True)
    quad = quad[keep]
    return np.concatenate([quad[:, [0, 1, 2]], quad[:, [0, 2, 3]]])


def plate(city, front, back):
    """The street plate as walk/plaque.ts has it, and what it hid where it was.
    Its letters are returned, and stand for the largest of the panels behind
    them wherever that counts."""
    from city import OUT

    made = json.loads((OUT / "cook/plate.json").read_text())
    moved, pos = np.array(made["moved"]), np.array(made["letters"]["pos"], "f4").reshape(-1, 3, 3)
    behind = moved[np.argmax(np.where((front + back > 0)[moved], city.area[moved], 0))]
    old = city.pos[moved].reshape(-1, 3)
    bare = ((city.pos.max(1) > old.min(0) - 0.2) & (city.pos.min(1) < old.max(0) + 0.2)).all(1) & (front + back == 0)
    toward = city.face @ city.face[behind]
    front[bare & (toward > -0.1)] = back[bare & (toward < 0.1)] = 2
    front[made["gone"]] = back[made["gone"]] = 0
    city.pos[moved] = np.array(made["places"], "f4").reshape(-1, 3, 3)
    face = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    pos, normal = (v[face @ city.face[behind] > -1e-9] for v in (pos, np.array(made["letters"]["normal"], "f4").reshape(-1, 3, 3)))
    count = len(pos)
    return dict(pos=pos, normal=normal, color=np.tile(np.array(made["letters"]["color"], "f4"), (count, 3, 1)), uv=np.zeros((count, 3, 2), "f4"),
                tag=np.full(count, city.tag[behind]), emission=np.zeros(count, "f4"), source=np.full(count, behind), sheet=np.zeros(count, "i1"))


def visible(city, front, back, eyes):
    letters = plate(city, front, back)
    seen = front + back > 0
    # A few rays through a gap do not make a second side worth its cost.
    both = seen & (np.minimum(front, back) > np.maximum(1, 0.02 * (front + back)))
    print("visible", int(seen.sum()), "both sides", int(both.sum()))
    normal = city.norm.copy()
    stone = city.mask("stone")
    normal[stone] = smooth(city.pos[stone], city.norm[stone], np.cos(np.radians(23)))
    rows = []
    for side, mask in ((1, seen & (both | (front >= back))), (-1, seen & (both | (front < back)))):
        ids = np.flatnonzero(mask)
        tri = dict(pos=city.pos[ids], normal=normal[ids], color=city.rgb[ids], uv=city.uv[ids], tag=city.tag[ids],
                   emission=city.emission[ids], source=ids, sheet=np.where(both[ids], side, 0).astype("i1"))
        # Corner normals take the side of the face they belong to.
        turn = np.sign(np.einsum("aij,aj->ai", tri["normal"], city.face[ids] * side))[:, :, None]
        tri["normal"] = tri["normal"] * np.where(turn == 0, 1, turn)
        if side < 0:
            for key in ("pos", "normal", "color", "uv"):
                tri[key] = tri[key][:, [0, 2, 1]]
        rows.append(tri)
    rows.append(letters)
    tri = {k: np.concatenate([r[k] for r in rows]) for k in rows[0]}
    count = len(tri["pos"])
    # Judged by what ships: the survey has left out some that hide others, and
    # puddles are not there when it is dry.
    tags = np.array(city.tags)
    tri = split(bevel(shallow(tri, tags, solid(tri["pos"][tags[tri["tag"]] != "water"]))), tags, KDTree(eyes))
    print("triangles", count, "after splitting long edges", len(tri["pos"]))
    return tri


def corners(tri):
    """One bake point for all corners that share a place and roughly a direction."""
    pos, n = tri["pos"], tri["normal"]
    face = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
    inner = pos.mean(1, keepdims=True) - pos
    length = np.linalg.norm(inner, axis=2, keepdims=True)
    # Step off the edge, or half the hemisphere starts inside the next wall.
    p = pos + inner * np.minimum(0.25, 0.03 / np.maximum(length, 1e-6)) + face[:, None] * 0.004
    place = np.rint(pos.reshape(-1, 3) * 1000).astype("i4")
    turn = np.rint(n.reshape(-1, 3) * 3).astype("i4")
    key = np.concatenate([place, turn], 1)
    _, first, index = np.unique(np.ascontiguousarray(key).view("V24").ravel(), return_index=True, return_inverse=True)
    many = np.bincount(index)
    mean = lambda v: np.stack([np.bincount(index, v[:, i]) for i in range(3)], 1) / many[:, None]
    points = mean(p.reshape(-1, 3))
    normals = mean(n.reshape(-1, 3))
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9)
    return points.astype("f4"), normals.astype("f4"), index.reshape(-1, 3)
