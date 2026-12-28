"""What moves about in a prepared scene (packages/three/src/prepare/body.ts), for every console: its vertices with a look that
still needs a light, and the light over the ground for the script, at the moments that the app declared.

A model is one body in one pose: "2.5" is the sixth pose of the third body. Its meshes are itself, drawn by the program `body` of
materials.ts, or by `mappedbody:<surface>` with the map of that, its panes, drawn by `glass`, and what it keeps from the ground,
drawn by `shade`. The last two blend, and come when everything else is there. A renderer that draws nodes needs nothing more:
`bodies` for one with vertex and index buffers of its own (console/ps3/tools/title.py), and `write` for those that read a
file (console/still/src/bodies.rs). `script` has the files of walk.ts.
"""
import struct
from typing import NamedTuple

import numpy as np

import pack
import share

GLOW, TURN = 16, 4096               # materials.ts
MIRROR = 0.6                        # a surface this rough shows nothing of the sky
LIFT = 0.02                         # metres that the shade lies over the ground
FACES = 6                           # packages/three/src/prepare/file.ts
FALL = (0.09, -1, 0.05)             # materials.ts: which way rain falls
CELL, HIGH = 5, 8                   # metres of a block of it: from side to side, and from one repeat to the next
BLOCKS = 4                          # each way around the eye: walk.ts
DROPS, STREAK, FAST = 150, 0.4, 9  # how many in that, how long one is, and metres a second


class Mesh(NamedTuple):
    material: str
    unit: float
    origin: np.ndarray
    vertices: bytes
    stride: int
    count: int
    levels: list                    # indices of each: those of the poses of one body are the same arrays


class Model(NamedTuple):
    name: str
    middle: np.ndarray
    radius: float
    errors: list                    # of the levels, in metres
    meshes: list


def look(scene, baked, part):
    """The columns `own`, `sends`, how much of a mirror it is, and `uv`."""
    of, metal = part["look"], part["look"]["metalness"]
    own, open_ = (scene.array(part["color"], 4)[:, :3] / 65535).astype("f4") * of["color"], scene.array(part["open"]).astype("f4")
    if "painted" in part:
        own = own * part["painted"]
    # A map repeats, so it may count from any of its corners.
    uv = scene.array(part["uv"], 2)
    uv = uv - np.rint((uv.min(0) + uv.max(0)) / 2)
    sent = np.array(of["emissive"]) * of["intensity"]
    if sent.max() > 0:
        # One that shines has the colour of that.
        own = own * sent / sent.max()
    # A pane sends nothing out, and has how much it hides there.
    sends = [of["opacity"] * GLOW] if of["opacity"] < 1 else [sent.max() * now["glow"].get(part["key"], 1) * now["exposure"] for now in baked.app["moments"]]
    count = len(own)
    shine = np.clip(1 - of["roughness"] / MIRROR, 0, 1)
    return (np.column_stack([np.sqrt((own * (1 - metal + 0.42 * metal)).clip(0, 1)), open_ / 255]),
            np.tile(np.sqrt(np.clip(np.pad(sends, (0, 4 - len(sends))) / GLOW, 0, 1)), (count, 1)), np.full(count, shine),
            np.rint(uv * min(TURN, 32000 / max(abs(uv).max(), 1e-6))))


def shade(body, layout, order):
    """What it keeps from the ground: a net over that, a little above it."""
    of, (data, wide) = body["shade"], body["net"]
    j, i = np.divmod(np.arange(len(data)), wide)
    p = np.column_stack([of["from"][0] + i * of["step"][0], np.full(len(data), body["box"][1] + LIFT), of["from"][1] + j * of["step"][1]])
    a = np.arange(len(data)).reshape(-1, wide)[:-1, :-1].ravel()
    t = np.concatenate([np.stack([a, a + wide, a + 1], 1), np.stack([a + 1, a + wide, a + wide + 1], 1)])
    t = t[data[t].any(1)]
    if not len(t):
        return None
    q, unit, origin = share.places(p)
    raw = pack.vertices(layout, dict(position=q, dark=np.tile(data[:, None] / 255, (1, 4))), len(p), order)
    return Mesh("shade", unit, origin, raw.tobytes(), raw.shape[1], len(p), [share.order(len(p), t)])


def levels(part, first, last):
    """The same with triangles in these levels only."""
    return {**part, "ranges": [n if first <= i // 2 < last else 0 for i, n in enumerate(part["ranges"])]}


def painted(scene, baked, body, part):
    """Its levels beyond those that a map is for, and for each corner the mean of the map around it: over the finest level,
    as far as the corners of the others are apart."""
    far, own = levels(part, part["pictured"], len(body["levels"])), baked.texels(part["key"], 512)
    n, texel = part["vertices"], lambda uv: own[tuple((np.floor(uv[:, ::-1] * 512).astype("i8") % 512).T)]
    p, uv, index = scene.array(part["position"], 3)[:n].astype("f8"), scene.array(part["uv"], 2), scene.array(part["index"]).astype("i8")
    colour = texel(uv)
    if part["pictured"] and part["ranges"][1]:
        t = index[part["ranges"][0]:][: part["ranges"][1]].reshape(-1, 3)
        side = np.linalg.norm(np.cross(p[t[:, 1]] - p[t[:, 0]], p[t[:, 2]] - p[t[:, 0]]), axis=1)
        chance = np.random.default_rng(1)
        some = t[chance.choice(len(t), 40000, p=side / side.sum())]
        share_ = chance.dirichlet((1, 1, 1), len(some))
        places, seen = (p[some] * share_[..., None]).sum(1), texel((uv[some] * share_[..., None]).sum(1))
        for l in range(part["pictured"], len(body["levels"])):
            t = index[part["ranges"][2 * l]:][: part["ranges"][2 * l + 1]].reshape(-1, 3)
            if not len(t):
                continue
            wide = np.median(np.linalg.norm(p[t] - p[np.roll(t, 1, 1)], axis=2)) / 5
            for at in np.array_split(np.unique(t), len(t) // 500 + 1):
                near = np.exp(-((p[at][:, None] - places[None]) ** 2).sum(2) / (2 * wide * wide))
                colour[at] = np.where(near.sum(1, keepdims=True) > 1e-3, near @ seen / near.sum(1, keepdims=True).clip(1e-9), colour[at])
    return {**far, "painted": colour}


def blends(material):
    return material in ("glass", "shade", "rain")


def rains(app):
    return any(m["rain"] for m in app["moments"])


def rain(layout, order):
    """A block of rain, twice as high as it takes to repeat, for the script to let it fall: for each streak its two ends, each
    twice. materials.ts gives it a width."""
    chance = np.random.default_rng(3)
    at = np.tile(chance.random((DROPS, 3)) * [CELL, HIGH, CELL], (2, 1))
    at[DROPS:, 1] += HIGH
    bright, long = np.tile(chance.uniform(0.5, 1, DROPS), 2), np.tile(chance.uniform(0.6, 1, DROPS), 2) * STREAK
    p = (at[:, None] + np.array(FALL) * (long[:, None, None] * np.array([0, 0, 1, 1])[:, None])).reshape(-1, 3)
    n = len(at)
    streak = np.column_stack([np.tile([0, 1, 0, 1], n), np.tile([0, 0, 1, 1], n), np.repeat(bright, 4), np.zeros(4 * n)])
    t = (np.arange(n)[:, None, None] * 4 + np.array([[0, 2, 1], [1, 2, 3]])).reshape(-1, 3)
    q, unit, origin = share.places(p)
    raw = pack.vertices(layout, dict(position=q, streak=streak), len(p), order)
    low, high = p.min(0), p.max(0)
    return Model("rain", (low + high) / 2, float(np.linalg.norm(high - low) / 2), [0.0], [Mesh("rain", unit, origin, raw.tobytes(), raw.shape[1], len(p), [t.ravel().astype("u4")])])


def bodies(scene, baked, layouts, order="<"):
    """All models: a body in all of its poses after the other."""
    out = []
    for number, body in enumerate(scene.plan.get("bodies", [])):
        poses, panes = body["poses"], [p for p in body["parts"] if p["look"]["opacity"] < 1]
        parts = [p for p in body["parts"] if p["look"]["opacity"] >= 1]
        maps = sorted({p["key"] for p in parts} & set(baked.app["maps"]))
        mapped = {key: [p for p in parts if p["key"] == key] for key in maps}
        # Where a level does not keep to the seams of a map, its corners have the colours of that.
        plain = [p for p in parts if p["key"] not in maps] + [painted(scene, baked, body, p) for some in mapped.values() for p in some]
        drawn = {"body": plain, **{f"mappedbody:{key}": [levels(p, 0, p["pictured"]) for p in some] for key, some in mapped.items()}, "glass": panes}
        drawn = {name: [p for p in some if any(p["ranges"][1::2])] for name, some in drawn.items()}
        shapes = [shape(scene, baked, body, material, some, layouts, order) for material, some in drawn.items() if some]
        ground = shade({**body, "net": (scene.array(body["shade"]["data"]).astype("f4"), body["shade"]["size"][0])}, layouts["shade"], order)
        if ground:
            shapes.append([ground._replace(levels=ground.levels * len(body["levels"]))] * poses)
        low, high = np.array(body["box"][:3]), np.array(body["box"][3:])
        for pose, meshes in enumerate(zip(*shapes)):
            out.append(Model(f"{number}.{pose}", (low + high) / 2, float(np.linalg.norm(high - low) / 2), body["levels"], list(meshes)))
    return [*out, rain(layouts["rain"], order)] if rains(baked.app) else out


def shape(scene, baked, body, material, parts, layouts, order):
    """What of a body has one material: a mesh for each pose."""
    poses, layout = body["poses"], layouts[material.partition(":")[0]]
    firsts = np.cumsum([0] + [p["vertices"] for p in parts]).tolist()
    if firsts[-1] > 65535:
        raise SystemExit(f"{body['name']}: {firsts[-1]} corners, and an index has 16 bits: a larger `radians` leaves out its finest level")
    own, sends, shine, uv = (np.concatenate(c) for c in zip(*[look(scene, baked, p) for p in parts]))
    # The same indices for all poses, and one step for a place in any of them.
    place = np.concatenate([scene.array(p["position"], 3).reshape(poses, -1, 3) for p in parts], 1).astype("f8")
    normal = np.concatenate([share.directions(scene.array(p["normal"], 2)).reshape(poses, -1, 3) for p in parts], 1)
    q, unit, origin = share.places(place.reshape(-1, 3))
    levels = []
    for l in range(len(body["levels"])):
        t = np.concatenate([scene.array(p["index"])[p["ranges"][2 * l]:][: p["ranges"][2 * l + 1]].astype("i8") + first for p, first in zip(parts, firsts)]).reshape(-1, 3)
        levels.append(share.order(firsts[-1], t).astype("u4"))
    # Vertices in the order in which they are used.
    used, seen = np.unique(np.concatenate(levels), return_index=True)
    keep = used[np.argsort(seen)]
    new = np.zeros(firsts[-1], "u4")
    new[keep] = np.arange(len(keep))
    levels, out = [new[l] for l in levels], []
    for pose in range(poses):
        facing = np.column_stack([normal[pose][keep] * 0.5 + 0.5, shine[keep]])
        raw = pack.vertices(layout, dict(position=q.reshape(poses, -1, 3)[pose][keep], own=own[keep], facing=facing, sends=sends[keep], uv=uv[keep]), len(keep), order)
        out.append(Mesh(material, unit, origin, raw.tobytes(), raw.shape[1], len(keep), levels))
    return out


def write(path, models):
    """bodies.bin: what there is, then all vertices and 16-bit indices as a GPU takes them."""
    text = lambda s: struct.pack("<I", len(s.encode())) + s.encode() + bytes(-len(s.encode()) % 4)
    data, known, head = bytearray(), {}, bytearray(b"BOD1" + struct.pack("<I", len(models)))

    def put(raw):
        """Where it is: the indices of all poses are one array."""
        if raw not in known:
            known[raw] = len(data)
            data.extend(raw + bytes(-len(raw) % 16))
        return known[raw]

    for m in models:
        head += text(m.name) + struct.pack("<4fI", *m.middle, m.radius, len(m.errors)) + struct.pack(f"<{len(m.errors)}f", *m.errors) + struct.pack("<I", len(m.meshes))
        for mesh in m.meshes:
            head += text(mesh.material) + struct.pack("<4f3I", *mesh.origin, mesh.unit, mesh.stride, put(mesh.vertices), mesh.count)
            for level in mesh.levels:
                head += struct.pack("<2I", put(level.astype("<u2").tobytes()), len(level))
    path.write_bytes(bytes(head) + struct.pack("<I", len(data)) + bytes(data))
    print(f"{len(models)} models that move, {len(data) >> 10} KiB")


def light(scene, baked):
    """What a white surface over each square of the ground sends back at each moment, facing +x, -x, +y, -y, +z and -z in the
    world, how much of the sun is seen from there and how open the sky is over it [squares, moments, 20]. The first 18 may be
    more than one."""
    air, plan = scene.plan["air"], scene.plan
    if not air.get("suns", 0) and plan["suns"]:
        raise SystemExit("the light in the air is of an earlier tool: prepare the scene again")
    (wide, deep), kinds, lamps, suns = air["size"], air["channels"], np.array(plan["lamps"], "f8").reshape(-1, 6), len(plan["suns"])
    data = scene.array(air["data"], FACES * len(kinds) + len(lamps) + suns)
    got = (data[:, : FACES * len(kinds)] / 255.0).reshape(-1, FACES, len(kinds)) ** 2 * [c["full"] for c in kinds]
    moments, out = baked.app["moments"], np.zeros((wide * deep, len(baked.app["moments"]), 20))
    # The middle of each square, at breast height.
    x, z = air["from"][0] + (np.arange(wide) + 0.5) * air["square"], air["from"][1] + (np.arange(deep) + 0.5) * air["square"]
    ground = floor(scene, x, z)
    places = np.column_stack([np.tile(x, deep), ground + air["height"], np.repeat(z, wide)])
    straight = np.zeros((wide * deep, FACES, len(plan["groups"])))
    for n, (lx, ly, lz, power, reach, group) in enumerate(lamps):
        way = np.array([lx, ly, lz]) - places
        far = np.linalg.norm(way, axis=1)
        window = np.clip(1 - (far / reach) ** 4, 0, None) ** 2 if reach else 1
        sent = data[:, FACES * len(kinds) + n] / 255 * power / np.pi / np.maximum(far**2, 0.01) * window
        way = way / np.maximum(far, 1e-6)[:, None]
        for face in range(FACES):
            straight[:, face, int(group)] += sent * np.maximum(0, way[:, face // 2] * (-1 if face % 2 else 1))
    hours = [s["at"] for s in plan["suns"]]
    for k, now in enumerate(moments):
        around = baked.lit(k, got.reshape(-1, len(kinds)), kinds).reshape(-1, FACES, 3)
        for g, name in enumerate(plan["groups"]):
            around = around + straight[:, :, g, None] * np.array(now["lamps"][name])
        out[:, k, :18] = (around * now["exposure"]).reshape(-1, 18)
        out[:, k, 19] = got[:, 2, [c["kind"] == "sky" for c in kinds]].sum(1).clip(0, 1)
        if hours:
            path = np.interp(now["at"], hours, np.arange(suns))
            seen = data[:, FACES * len(kinds) + len(lamps):] / 255
            low = int(path)
            out[:, k, 18] = seen[:, low] * (1 - path + low) + seen[:, min(low + 1, suns - 1)] * (path - low)
    # Where nobody can stand there is no light: the nearest square that has some.
    known = np.isfinite(ground) & (data.any(1))
    return spread(out.reshape(deep, wide, -1), known.reshape(deep, wide)).reshape(wide * deep, len(moments), 20)


def floor(scene, x, z):
    """How high the ground is, and nan where nobody stands [z, x], in a row."""
    sight = scene.plan["sight"]
    table, high = scene.array(sight["table"]).astype("i8").reshape(sight["size"][::-1]), scene.array(sight["ground"])
    i, j = (np.floor((a - b) / sight["square"]).astype("i8") for a, b in zip((x, z), sight["from"]))
    inside = (j[:, None] >= 0) & (j[:, None] < table.shape[0]) & (i >= 0) & (i < table.shape[1])
    rows = table[j.clip(0, table.shape[0] - 1)[:, None], i.clip(0, table.shape[1] - 1)]
    return np.where(inside & (rows > 0), high[rows - 1], np.nan).ravel()


def spread(values, known):
    """Fills what is not known from its neighbours, step by step."""
    values, known = np.where(known[..., None], values, 0), known.copy()
    while not known.all() and known.any():
        sum_, count = np.zeros_like(values), np.zeros(known.shape)
        for axis, by in ((0, 1), (0, -1), (1, 1), (1, -1)):
            v, k = np.roll(values * known[..., None], by, axis), np.roll(known, by, axis).astype("f8")
            edge = [slice(None)] * 2
            edge[axis] = 0 if by > 0 else -1
            k[tuple(edge)] = 0
            sum_, count = sum_ + v * k[..., None], count + k
        new = ~known & (count > 0)
        values[new] = sum_[new] / count[new][:, None]
        known |= new
    return values


def script(out, scene, baked, models, order="<"):
    """models.bin: the names, as a renderer takes them. movers.bin: numbers of walk.ts, in the machine's order. air.bin: the
    light over the ground, bytes that are the roots of shares of `most`. They are there for a scene in which nothing moves too:
    a console may still have those of another."""
    app, plan, names = baked.app, scene.plan, [m.name for m in models]
    air, moments = plan.get("air"), app["moments"]
    if not names or not (app.get("movers") or rains(app)):
        (out / "movers.bin").write_bytes(bytes(48))
        return
    most, squares = 0, [1, 0, 0, 0, 0]
    # Where a scene knows nothing of the air there is sky over everything, and only rain could move in that.
    if air:
        got, squares = light(scene, baked), [air["square"], *air["from"], *air["size"]]
        most = max(float(got[..., :18].max()), 1e-6)
        share_ = np.concatenate([got[..., :18] / most, got[..., 18:]], -1)
        (out / "air.bin").write_bytes(np.rint(np.sqrt(share_.clip(0, 1)) * 255).astype("u1").tobytes())
    (out / "models.bin").write_bytes(b"\0".join(n.encode() for n in names) + b"\0\0")
    records, lines = [], []
    of = {b["name"]: (n, b) for n, b in enumerate(plan.get("bodies", []))}
    for m in app["movers"]:
        if m["body"] not in of:
            raise SystemExit(f"no body {m['body']} in the scene: {', '.join(of) or 'it has none'}")
        number, body = of[m["body"]]
        first = names.index(f"{number}.0")
        records += [first, body["poses"], body["seconds"], m["count"], m["speed"], m["step"], len(m["route"]), m["open"]]
        lines += m["route"]
    # Rain is a node like others, but the script says where: around the eye, where the sky is open.
    head = [len(app["movers"]), *squares, len(moments), most, names.index("rain") if rains(app) else -1, CELL, HIGH, FAST]
    suns = [[*(np.array(now["sun"]) * now["exposure"]), *towards(plan["suns"], now["at"])] for now in moments]
    parts = [head, suns, records, lines]
    (out / "movers.bin").write_bytes(np.concatenate([np.asarray(p, "f4").ravel() for p in parts]).astype(order + "f4").tobytes())


def towards(suns, at):
    if not suns:
        return [0, 1, 0]
    way = [np.interp(at, [s["at"] for s in suns], [s["towards"][a] for s in suns]) for a in range(3)]
    return np.array(way) / max(np.linalg.norm(way), 1e-6)
