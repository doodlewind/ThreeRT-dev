"""What moves about in a prepared scene (packages/three/src/prepare/body.ts), for every console: its vertices with a look that
still needs a light, and the light over the ground for the script.

A model is one body, by its number. Its meshes are itself, drawn by the program `body` of materials.ts, or by
`mappedbody:<name>` with the map of that, its panes, drawn by `glass`, and what it keeps from the ground, drawn by `shade`. The
last two blend, and come when everything else is there. What goes through poses is drawn by `bent` or `mappedbent:<name>`: it has
a row of places and of where they face for each, and a node says between which of them it is. A renderer needs nothing more:
`bodies` for one with vertex and index buffers of its own (console/ps3/tools/title.py), and `write` for those that read a
file (console/still/src/bodies.rs). `script` has the files of player.ts.
"""
import struct
from typing import NamedTuple

import numpy as np

import lights
import pack
import share

GLOW, TURN = 16, 4096               # materials.ts
MIRROR = 0.6                        # a surface this rough shows nothing of the sky
LIFT = 0.02                         # metres that the shade lies over the ground
ROW = 12                            # bytes of a vertex in one pose: materials.ts
FACES = 6                           # packages/three/src/prepare/file.ts
FALL = (0.09, -1, 0.05)             # materials.ts: which way rain falls
CELL, HIGH = 5, 8                   # metres of a block of it: from side to side, and from one repeat to the next
BLOCKS = 4                          # each way around the eye: player.ts
DROPS, STREAK, FAST = 150, 0.4, 9  # how many in that, how long one is, and metres a second


class Mesh(NamedTuple):
    material: str
    unit: float
    origin: np.ndarray
    vertices: bytes
    stride: int
    count: int
    levels: list                    # indices of each
    rows: list = []                 # what bends: ROW bytes a vertex for each pose, and `vertices` has the rest


class Model(NamedTuple):
    name: str
    middle: np.ndarray
    radius: float
    errors: list                    # of the levels, in metres
    meshes: list


def look(scene, baked, part):
    """The columns `own`, `sends`, how much of a mirror it is, and `uv`."""
    of, metal = part["look"], part["look"]["metalness"]
    colour, open_ = (scene.array(part["color"], 4)[:, :3] / 65535).astype("f4"), scene.array(part["open"]).astype("f4")
    # With a map it has the mean of that, and the map the rest.
    own = colour * of["color"] * (part["painted"] if "painted" in part else baked.mean(part["key"]))
    own = own * (1 - metal + 0.42 * metal)
    # A map repeats, so it may count from any of its corners.
    uv = scene.array(part["uv"], 2)
    uv = uv - np.rint((uv.min(0) + uv.max(0)) / 2)
    count, sent = len(own), baked.sent(part, colour)
    # A pane sends nothing out, and has how much it hides there.
    if of["opacity"] < 1:
        sends = [of["opacity"] * GLOW]
    else:
        bright = sent.max(1, keepdims=True)
        if bright.max() > 0:
            # What it sends out is so many times its own colour: one that shines has the colour of that, and is pale enough.
            own = sent / bright.clip(1e-6) * np.maximum(own.max(1, keepdims=True), bright / GLOW).clip(1e-6, 1)
            bright = bright / own.max(1, keepdims=True)
        if baked.lights:
            sends = [bright * (name == part.get("lamps", "")) for name in baked.app["switches"]]
        else:
            sends = [bright * now["glow"].get(part["key"], 1) * now["exposure"] for now in baked.moments]
    sends = np.column_stack([np.broadcast_to(s, (count, 1)) for s in [*sends, *[0] * (4 - len(sends))]])
    shine = np.clip(1 - of["roughness"] / MIRROR, 0, 1)
    return (np.column_stack([np.sqrt(own.clip(0, 1)), open_ / 255]), np.sqrt((sends / GLOW).clip(0, 1)), np.full(count, shine),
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
    """All models: the bodies, and rain if there is any."""
    out = []
    for number, body in enumerate(scene.plan.get("bodies", [])):
        kind, panes = "bent" if body["poses"] > 1 else "body", [p for p in body["parts"] if p["look"]["opacity"] < 1]
        if panes and body["poses"] > 1:
            raise SystemExit(f"{body['name']}: panes that bend are more than the consoles can draw")
        parts = [p for p in body["parts"] if p["look"]["opacity"] >= 1]
        name = lambda p: baked.app["maps"].get(p["key"], {}).get("name")
        mapped = {of: [p for p in parts if name(p) == of] for of in sorted({name(p) for p in parts} - {None})}
        # Where a level does not keep to the seams of a map, its corners have the colours of that.
        plain = [p for p in parts if not name(p)] + [painted(scene, baked, body, p) for some in mapped.values() for p in some]
        drawn = {kind: plain, **{f"mapped{kind}:{of}": [levels(p, 0, p["pictured"]) for p in some] for of, some in mapped.items()}, "glass": panes}
        drawn = {name: [p for p in some if any(p["ranges"][1::2])] for name, some in drawn.items()}
        shapes = [shape(scene, baked, body, material, some, layouts, order) for material, some in drawn.items() if some]
        ground = shade({**body, "net": (scene.array(body["shade"]["data"]).astype("f4"), body["shade"]["size"][0])}, layouts["shade"], order)
        if ground:
            shapes.append(ground._replace(levels=ground.levels * len(body["levels"])))
        low, high = np.array(body["box"][:3]), np.array(body["box"][3:])
        out.append(Model(str(number), (low + high) / 2, float(np.linalg.norm(high - low) / 2), body["levels"], shapes))
    return [*out, rain(layouts["rain"], order)] if baked.app["rains"] else out


def shape(scene, baked, body, material, parts, layouts, order):
    """What of a body has one material."""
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
    columns = dict(own=own[keep], sends=sends[keep], uv=uv[keep])
    rows = [dict(position=q.reshape(poses, -1, 3)[pose][keep], facing=np.column_stack([normal[pose][keep] * 0.5 + 0.5, shine[keep]])) for pose in range(poses)]
    write = lambda layout, columns: pack.vertices(layout, columns, len(keep), order)
    raw = write(stream(layout, -1), columns) if poses > 1 else write(layout, {**columns, **rows[0]})
    return Mesh(material, unit, origin, raw.tobytes(), raw.shape[1], len(keep), [new[l] for l in levels], [write(stream(layout, 0), row).tobytes() for row in rows] if poses > 1 else [])


def stream(layout, n):
    """One of the buffers that its words come from, as a layout of its own."""
    ends = [*layout["streams"], layout["words"]]
    first, end = ends[:-1][n], ends[1:][n]
    return {"words": end - first, "attributes": {name: {**a, "word": a["word"] - first} for name, a in layout["attributes"].items() if first <= a["word"] < end}}


def write(path, models):
    """bodies.bin: what there is, then all vertices and 16-bit indices as a GPU takes them."""
    text = lambda s: struct.pack("<I", len(s.encode())) + s.encode() + bytes(-len(s.encode()) % 4)
    data, known, head = bytearray(), {}, bytearray(b"BOD2" + struct.pack("<I", len(models)))

    def put(raw):
        """Where it is: the same bytes are there once."""
        if raw not in known:
            known[raw] = len(data)
            data.extend(raw + bytes(-len(raw) % 16))
        return known[raw]

    for m in models:
        head += text(m.name) + struct.pack("<4fI", *m.middle, m.radius, len(m.errors)) + struct.pack(f"<{len(m.errors)}f", *m.errors) + struct.pack("<I", len(m.meshes))
        for mesh in m.meshes:
            assert all(len(row) == ROW * mesh.count for row in mesh.rows)
            head += text(mesh.material) + struct.pack("<4f5I", *mesh.origin, mesh.unit, mesh.stride, put(mesh.vertices), mesh.count, len(mesh.rows), put(b"".join(mesh.rows)))
            for level in mesh.levels:
                head += struct.pack("<2I", put(level.astype("<u2").tobytes()), len(level))
    path.write_bytes(bytes(head) + struct.pack("<I", len(data)) + bytes(data))
    print(f"{len(models)} models that move, {len(data) >> 10} KiB")


def light(scene, baked):
    """What a white surface over each square of the ground gets, facing +x, -x, +y, -y, +z and -z in the world, of each of
    `lights.airs`; how much of the sun is seen from there at each of its places; and how open the sky is over it. One after the
    other for each square."""
    air, plan, some = scene.plan["air"], scene.plan, lights.airs(scene.plan, baked.app)
    if not air.get("suns", 0) and plan["suns"]:
        raise SystemExit("the light in the air is of an earlier tool: prepare the scene again")
    (wide, deep), kinds, lamps, suns = air["size"], air["channels"], np.array(plan["lamps"], "f8").reshape(-1, 6), len(plan["suns"])
    data = scene.array(air["data"], FACES * len(kinds) + len(lamps) + suns)
    got = (data[:, : FACES * len(kinds)] / 255.0).reshape(-1, FACES, len(kinds)) ** 2 * [c["full"] for c in kinds]
    out, sky, sent = np.zeros((wide * deep, FACES, len(some))), [c["kind"] == "sky" for c in kinds], plan.get("sent")
    # What of the sky's light has been sent on: `coloured` of packages/three/src/prepare/still-light.ts.
    by = np.clip(sent["sky"][0] - got[..., sky].sum(-1) * sent["sky"][1], 0, 1) if sent else 0
    white, hue = (1.0, 1.0, 1.0), tuple(sent["colour"]) if sent else (1.0, 1.0, 1.0)
    for i, c in enumerate(kinds):
        of = lights.value(plan, baked.app, c), lights.sun(c)
        if c["kind"] == "sky":
            out[..., some.index((*of, white))] += got[..., i] * (1 - by)
        out[..., some.index((*of, hue))] += got[..., i] * (by if c["kind"] == "sky" else 1)
    # The middle of each square, at breast height.
    x, z = air["from"][0] + (np.arange(wide) + 0.5) * air["square"], air["from"][1] + (np.arange(deep) + 0.5) * air["square"]
    ground = floor(scene, x, z)
    places = np.column_stack([np.tile(x, deep), ground + air["height"], np.repeat(z, wide)])
    for n, (lx, ly, lz, power, reach, group) in enumerate(lamps):
        way = np.array([lx, ly, lz]) - places
        far = np.linalg.norm(way, axis=1)
        window = np.clip(1 - (far / reach) ** 4, 0, None) ** 2 if reach else 1
        lit = data[:, FACES * len(kinds) + n] / 255 * power / np.pi / np.maximum(far**2, 0.01) * window
        way, of = way / np.maximum(far, 1e-6)[:, None], some.index((lights.group(baked.app, plan["groups"][int(group)]), None, white))
        for face in range(FACES):
            out[:, face, of] += np.nan_to_num(lit * np.maximum(0, way[:, face // 2] * (-1 if face % 2 else 1)))
    seen, open_ = data[:, FACES * len(kinds) + len(lamps):] / 255, got[:, 2, sky].sum(1).clip(0, 1)
    # Where nobody can stand there is no light: the nearest square that has some.
    known = np.isfinite(ground) & (data.any(1))
    return spread(np.column_stack([out.reshape(wide * deep, -1), seen, open_]).reshape(deep, wide, -1), known.reshape(deep, wide)).reshape(wide * deep, -1)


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


def numbers(order, *parts):
    return np.concatenate([np.asarray(p, "f4").ravel() for p in parts]).astype(order + "f4").tobytes()


def script(out, scene, baked, models, order):
    """models.bin: the names, as a renderer takes them. cast.bin: numbers of player.ts, in the machine's order. air.bin: the
    light over the ground, bytes that are the roots of shares of the most of each. cast.bin is there for a scene in which nothing
    moves too: a console may still have that of another."""
    app, plan, names, some = baked.app, scene.plan, [m.name for m in models], lights.airs(scene.plan, baked.app)
    air, squares, most = plan.get("air"), [1, 0, 0, 0, 0], np.ones(len(some))
    if not names:
        (out / "cast.bin").write_bytes(numbers(order, [0, *squares, -1, 1, 1, 0], most))
        return
    # Where a scene knows nothing of the air there is sky over everything, and only rain could move in that.
    if air:
        got, squares = light(scene, baked), [air["square"], *air["from"], *air["size"]]
        n = FACES * len(some)
        most = got[:, :n].reshape(-1, len(some)).max(0).clip(1e-6)
        share_ = np.column_stack([(got[:, :n].reshape(-1, FACES, len(some)) / most).reshape(len(got), -1), got[:, n:]])
        (out / "air.bin").write_bytes(np.rint(np.sqrt(share_.clip(0, 1)) * 255).astype("u1").tobytes())
    (out / "models.bin").write_bytes(b"\0".join(n.encode() for n in names) + b"\0\0")
    bodies_ = {b["name"]: (names.index(str(n)), b) for n, b in enumerate(plan.get("bodies", []))}
    cast, clips, joints = [], [], []
    for name in app["cast"]:
        model, body = bodies_[name]
        own, first = body.get("clips") or [dict(count=body["poses"])], 0
        cast += [model, body["poses"], len(own), len(body["joints"]["names"]) if "joints" in body else 0]
        for clip in own:
            clips += [first, clip["count"], clip.get("once", False)]
            first += clip["count"]
        joints += scene.array(body["joints"]["data"]).tolist() if "joints" in body else []
    # Rain is a node like others, but the player says where: around the eye, where the sky is open.
    head = [len(app["cast"]), *squares, names.index("rain") if app["rains"] else -1, CELL, HIGH, FAST]
    (out / "cast.bin").write_bytes(numbers(order, head, most, cast, clips, joints))
