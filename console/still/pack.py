"""A prepared scene for renderers that draw ranges of an index buffer: src/lib.rs reads it and chooses among the runs.

`<name>.bin` says what there is, `<name>0.bin` and so on hold vertices and 16-bit indices, a block after the other, so
that they can go to a GPU as they are. `<name>-lists0.bin` and so on say which triangles show from each place, if look/ was
asked.
All of it is little-endian.

A device without room for all of it reads portions as the camera moves: `portion` is how large one may be. They are all in
`<name>0.bin` then, each from a multiple of 4096 on, with the vertices of all its blocks before the indices, and hold what is
near to each other and about as fine.

A vertex is written after its layout: `{"words": 5, "attributes": {"position": {"word": 0, "format": "i16", "size": 3},
...}}`, as the materials of threert-vc4 have it (compiler/src/tsl.ts). What an attribute means is between the material and
the app's `Dress`, that gives it a column of numbers. So a new material changes nothing here. If the materials have vertices
of different sizes, there is a layout for each, by name: "mapped:wall" is of the program `mapped`.
"""
import multiprocessing as mp
import struct
from pathlib import Path

import numpy as np

import share

PART = 16 * 1024 * 1024 - 65536     # bytes of a file: some loaders take no more at once
FORMATS = {"f32": ("<f4", None), "f16": ("<f2", None), "i16": ("<i2", (1, -32768, 32767)), "i16n": ("<i2", (32767, -32767, 32767)),
           "u8": ("u1", (1, 0, 255)), "u8n": ("u1", (255, 0, 255))}
NONE = 0xFFFFFFFF
BEHIND = 1 << 31                   # with the number of a run in a list
WORTH = 0.04                       # of what one sees a metre away, in square metres: so much must be behind others for a draw more


def vertices(layout, columns, count, order="<"):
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
        out[:, at: at + a["size"] * size] = v.astype(kind.replace("<", order)).view("u1").reshape(count, -1)
    return out


def own(layout, material):
    """Its own, where each has one."""
    return layout if "words" in layout else layout[material.split(":")[0]]


state = {}


def shape(job):
    """The blocks of a job: one, or more if a run alone has too many vertices for a block."""
    surface, lamps, members = job
    g = state["surfaces"][surface]
    members = sorted(members, key=lambda r: (-state["error"][g["into"][r]] if g["into"][r] >= 0 else -np.inf, r))
    blocks, have = [[]], np.zeros(0, "i8")
    for r in members:
        for rows in share.split(g["runs"][r], g["v"]["position"], state["limits"]):
            more = np.union1d(have, g["runs"][r][rows])
            if blocks[-1] and len(more) > state["limits"].vertices:
                blocks.append([])
                more = np.unique(g["runs"][r][rows])
            blocks[-1].append((r, rows))
            have = more
    return [b for parts in blocks if (b := block(surface, lamps, parts))]


def block(surface, lamps, parts):
    """Its vertices in the order they are used, and its runs, those of one level next to each other. The triangles that
    show from somewhere are first in each."""
    g = state["surfaces"][surface]
    v, dress, layout, shown = g["v"], state["dress"], own(state["layout"], g["material"]), state["shown"]
    ids, back = np.unique(np.concatenate([g["runs"][r][rows].ravel() for r, rows in parts]), return_inverse=True)
    made = min(state["error"][g["made"][r]] if g["made"][r] >= 0 else 0 for r, _ in parts)
    q, unit, origin = share.places(v["position"][ids], made)
    columns = dress.columns(g["record"], {k: a[ids] for k, a in v.items()}, lamps)
    raw = vertices(layout, {**columns, "position": q}, len(ids))
    # Corners that look alike are one.
    _, first, same = np.unique(raw.view(f"V{raw.shape[1]}").ravel(), return_index=True, return_inverse=True)
    raw, q, back = raw[first], q[first], same[back].reshape(-1, 3)
    lists, at = [], 0
    for r, rows in parts:
        t, at = back[at: at + len(rows)], at + len(rows)
        keep = share.solid(q, t)
        t, rows = t[keep], rows[keep]
        show = state["used"][shown.first[g["first"] + r] + rows] if shown else np.zeros(len(t), bool)
        halves = []
        for half in (show, ~show & state["whole"]):
            if half.any():
                some, new = np.unique(t[half], return_inverse=True)
                halves.append(np.flatnonzero(half)[share.ordered(len(some), new.reshape(-1, 3))])
        if halves:
            order = np.concatenate(halves)
            lists.append((r, t[order].ravel(), rows[order[: show.sum()]]))
    if not lists:
        return None
    used, seen = np.unique(np.concatenate([i for _, i, _ in lists]), return_index=True)
    keep = used[np.argsort(seen)]
    place = np.zeros(len(raw), "u4")
    place[keep] = np.arange(len(keep))
    p = q * unit + origin
    runs, at = [], 0
    for r, i, rows in lists:
        low, high = p[i].min(0), p[i].max(0)
        runs.append((surface, r, at, len(i), (low + high) / 2, (high - low) / 2, rows.astype("u4")))
        at += len(i)
    return g["material"], unit, origin, len(keep), raw[keep].tobytes(), place[np.concatenate([i for _, i, _ in lists])].astype("<u2").tobytes(), runs


def joined(made, layout, limits):
    """What blocks become if those of one material that are close to each other are one: each takes a draw, and a GPU spends as
    long on that as on many pixels. The steps of the finest of them do for all, and nothing moves."""
    groups = []
    for one in made:
        material, unit, _, count, _, _, runs = one
        low, high = (np.array([r[4] + way * r[5] for r in runs]) for way in (-1, 1))
        low, high, best = low.min(0), high.max(0), None
        for g in groups:
            if g["material"] == material and g["count"] + count <= min(limits.vertices, 65535):
                wide = (np.maximum(g["high"], high) - np.minimum(g["low"], low)).max()
                if wide <= share.REACH * min(g["unit"], unit) and (best is None or wide < best[0]):
                    best = wide, g
        if best is None:
            groups.append(dict(material=material, unit=unit, low=low, high=high, count=count, all=[one]))
            continue
        g = best[1]
        g.update(unit=min(g["unit"], unit), low=np.minimum(g["low"], low), high=np.maximum(g["high"], high), count=g["count"] + count)
        g["all"].append(one)
    return [g["all"][0] if len(g["all"]) == 1 else one_of(g, own(layout, g["material"])["attributes"]["position"]["word"] * 4) for g in groups]


def one_of(group, at):
    """The block that they are together. `at`: the byte of a vertex where its place begins."""
    unit = group["unit"]
    origin = share.middle(group["low"], group["high"], unit)
    raws, corners, runs, count, many = [], [], [], 0, 0
    for _, step, before, own_count, raw, indices, own_runs in group["all"]:
        rows = np.frombuffer(raw, "u1").reshape(own_count, -1).copy()
        place = np.ascontiguousarray(rows[:, at: at + 6]).view("<i2").astype("i4") * round(step / unit) + np.rint((before - origin) / unit).astype("i4")
        assert abs(place).max() < 32768
        rows[:, at: at + 6] = place.astype("<i2").view("u1").reshape(-1, 6)
        raws.append(rows.tobytes())
        corners.append((np.frombuffer(indices, "<u2") + count).astype("<u2").tobytes())
        runs += [(surface, r, first + many, *rest) for surface, r, first, *rest in own_runs]
        count, many = count + own_count, many + len(indices) // 2
    return group["material"], unit, origin, count, b"".join(raws), b"".join(corners), runs


def listed(n):
    """The list of one place and view: numbers of runs, and a bit for each of their triangles that can show. What is mostly
    behind others comes in runs of its own after all that is not, whose numbers have BEHIND, if that is worth a draw."""
    shown, runs, block, first, many, order = (state[k] for k in ("shown", "of", "block", "first", "many", "order"))
    some, bits, into = shown.list(n)
    if not len(some):
        return b"", 0, 0
    row = np.full(len(shown.count), -1)
    row[some] = np.arange(len(some))
    mine = np.flatnonzero((row[runs] >= 0) & (many > 0))
    row, size, wide = row[runs[mine]], many[mine], (many[mine] + 7) // 8 * 8
    start, step = np.cumsum(wide) - wide, np.arange(size.sum()) - np.repeat(np.cumsum(size) - size, size)
    item, to = np.repeat(shown.first[runs[mine]], size) + order[np.repeat(first[mine], size) + step], np.repeat(start, size) + step

    def marked(bits):
        now, out = np.zeros(len(state["used"]) // 8, "u1"), np.zeros(wide.sum(), "u1")
        now[into] = bits
        out[to] = now[item >> 3] >> (item & 7) & 1
        return out

    halves = [marked(bits)]
    if shown.behind is not None:
        behind, saves = shown.hidden(n)
        later = marked(bits & behind)
        all, much = (np.add.reduceat(half, start, dtype="i8") for half in (halves[0], later))
        # What a run saves, by its pieces, and what that comes to for a block.
        saves = saves[row] * much / np.bincount(row, much)[row].clip(1)
        total = lambda of: np.bincount(block[mine], of)[block[mine]]
        later &= np.repeat((total(saves) >= WORTH) | (total(all - much) == 0), wide)
        halves = [halves[0] ^ later, later]
    numbers, masks, count = [], [], 0
    for half, mark in zip(halves, (0, BEHIND)):
        # Pieces of a run may have nothing to show.
        alive = np.add.reduceat(half, start, dtype="i8") > 0
        numbers.append(mine[alive].astype("<u4") | np.uint32(mark))
        masks.append(np.packbits(half, bitorder="little")[np.repeat(alive, wide // 8)].tobytes())
        count += int(half.sum())
    return b"".join(a.tobytes() for a in numbers) + b"".join(masks), sum(map(len, numbers)), count


def around(surfaces, job, error):
    """Where a block comes among others: with those as fine, and beside its neighbours."""
    surface, _, members = job
    g = surfaces[surface]
    middle = np.mean([g["v"]["position"][g["runs"][r]].mean((0, 1)) for r in members], axis=0)
    into = max(error[g["into"][r]] if g["into"][r] >= 0 else np.inf for r in members)
    return min(int(np.floor(np.log2(max(into, 1e-3)))) if np.isfinite(into) else 99, 99), middle


def write(name, scene, dress, layout, limits=share.Limits(vertices=32768), shown=None, whole=True, portion=None, memory=None, workers=10, log=print):
    """Writes the files next to each other. Returns what they hold. `shown` says which triangles show from each place
    (share.Shown): there is a list for each then. Without `whole`, what shows from none is left out: only
    for devices whose cameras never leave the places. `portion`: bytes to read at once, and `memory`: bytes of vertices that
    the device keeps, which have to do for every place."""
    surfaces, jobs, groups, links = share.gather(scene, dress, limits)
    state.update(surfaces=surfaces, dress=dress, layout=layout, limits=limits, error=groups[:, 6], shown=shown, used=shown and shown.used(), whole=whole)
    materials = sorted({g["material"] for g in surfaces})
    # By material, so that a renderer that goes through the runs in order changes them least.
    jobs.sort(key=lambda j: materials.index(surfaces[j[0]]["material"]))
    if portion:
        places = [around(surfaces, j, groups[:, 6]) for j in jobs]
        middle = np.array([m for _, m in places])
        near = share.morton(((middle - middle.min(0)) / share.CELL).astype("i8").clip(0, 4095))
        jobs = [jobs[n] for n in np.lexsort((near, [level for level, _ in places]))]
    files, blocks, runs, of, orders, slot = [], [], bytearray(), [], [], 0
    room, held, full = min(portion or PART, PART), [], 0
    total = dict(vertices=0, triangles=0, blocks=0, runs=0)
    size = lambda one: sum(len(b) + -len(b) % 16 for b in one[4:6])

    def close():
        """Writes a file or portion: its vertices, and its indices with their blocks or, in a portion, after them all."""
        nonlocal slot
        now, after = bytearray(), bytearray()
        begins = []
        for material, unit, origin, count, raw, indices, lists in joined(held, layout, limits):
            raw, indices = (b + bytes(-len(b) % 16) for b in (raw, indices))
            begins.append((len(now), len(after) if portion else len(now) + len(raw)))
            now += raw if portion else raw + indices
            after += indices if portion else b""
            blocks.append([*origin, unit, materials.index(material), len(files), *begins[-1], count])
            for surface, r, first, many, center, half, rows in lists:
                g = surfaces[surface]
                group = lambda k: g[k][r] if g[k][r] >= 0 else NONE
                runs.extend(struct.pack("<5I6fI", group("made"), group("into"), total["blocks"], first, many, *center, *half, len(rows)))
                of.append(g["first"] + r)
                orders.append(rows)
                total["triangles"] += many // 3
            total["vertices"] += count
            total["blocks"] += 1
        for b in blocks[len(blocks) - len(begins):] if portion else []:
            b[-2] += len(now)
        slot = max(slot, len(now) + 4095 & ~4095)
        files.append(bytes(now + after))
        held.clear()

    with mp.get_context("fork").Pool(workers) as pool:
        for one in (block for blocks in pool.imap(shape, jobs, chunksize=4) for block in blocks):
            assert size(one) <= PART
            if held and full + size(one) > room:
                close()
                full = 0
            held.append(one)
            full += size(one)
    close()
    total["runs"] = len(of)
    of = np.array(of, "i8")
    # What shows from each place. A renderer reads the list of the one it is at.
    lists, views, told = [], shown.views if shown else [], [bytearray()]
    if shown:
        many = np.array([len(o) for o in orders], "i8")
        state.update(of=of, block=np.frombuffer(bytes(runs), "<u4").reshape(len(of), -1)[:, 2].astype("i8"), many=many, first=np.cumsum(many) - many, order=np.concatenate(orders).astype("i8"))
        with mp.get_context("fork").Pool(workers) as pool:
            for data, count, triangles in pool.imap(listed, range(len(shown)), chunksize=8):
                if len(told[-1]) + len(data) > PART:
                    told.append(bytearray())
                lists.append((len(told) - 1, len(told[-1]), count, len(data), triangles))
                told[-1] += data
        total.update(lists=len(lists), listed=sum(map(len, told)))
    text = lambda s: struct.pack("<I", len(s.encode())) + s.encode() + bytes(-len(s.encode()) % 4)
    seen, known = share.squares(scene)
    rows, bits = np.flatnonzero(known), seen[known][:, of]
    bits = np.packbits(np.pad(bits, ((0, 0), (0, -len(of) % 32))), axis=1, bitorder="little")
    table = np.zeros(known.size, "<u4")
    table[rows] = np.arange(len(rows)) + 1
    m, sight = np.array(scene.plan["world"]).reshape(4, 4).T, scene.plan["sight"]
    with open(f"{name}.bin", "wb") as f:
        f.write(struct.pack("<4sfI", b"STL5", scene.plan.get("radians", share.PIXEL), len(materials)))
        f.write(b"".join(text(m) + struct.pack("<I", own(layout, m)["words"] * 4) for m in materials))
        f.write(struct.pack(f"<{len(files) + 2}I", int(portion is not None), len(files), *map(len, files)))
        f.write(struct.pack("<I", len(blocks)) + b"".join(struct.pack("<4f5I", *b) for b in blocks) + struct.pack("<I", len(of)) + runs)
        f.write(struct.pack("<I", len(groups)) + groups.astype("<f4").tobytes() + struct.pack("<I", len(links)) + links.astype("<u4").tobytes())
        f.write(m[[0, 2]].astype("<f4").tobytes() + struct.pack("<3f2I", sight["square"], *sight["from"], *sight["size"]))
        f.write(struct.pack("<I", table.size) + table.tobytes() + struct.pack("<I", bits.size // 4) + bits.tobytes())
        f.write(struct.pack("<I", len(views)) + b"".join(map(text, views)) + struct.pack("<I", len(lists)) + np.array(lists, "<u4").tobytes())
    total.update(files=len(files), bytes=sum(map(len, files)))
    if portion:
        # What each list needs of them.
        block, size = np.frombuffer(bytes(runs), "<u4").reshape(len(of), -1)[:, 2], np.array([len(f) for f in files])
        part = np.array([b[5] for b in blocks])[block]
        read = [np.frombuffer(told[file], "<u4", count, at) & ~np.uint32(BEHIND) for file, at, count, _, _ in lists]
        # A device keeps the vertices of each in a slot, all as large as the largest.
        slots = max((len(np.unique(part[np.concatenate(read[n: n + len(views)])])) for n in range(0, len(read), len(views))), default=0)
        if memory and slots * slot > memory:
            raise ValueError(f"one place needs {slots} portions of up to {slot} bytes, and the device keeps {memory} bytes")
        total.update(portions=int(size.max()), slot=slot, slots=slots, needs=[int(max((size[np.unique(part[r])].sum() for r in read[k:: len(views)]), default=0)) for k in range(len(views))])
        files = [b"".join(f + bytes(-len(f) % 4096) for f in files)]
    for between, some in (("", files), ("-lists", told if shown else [])):
        for k, data in enumerate(some):
            Path(f"{name}{between}{k}.bin").write_bytes(data)
    total.update(groups=len(groups), squares=len(rows), materials=materials)
    log(total)
    return total
