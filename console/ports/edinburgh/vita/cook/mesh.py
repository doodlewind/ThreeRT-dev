"""Convert the original triangle streams to GXM draw ranges and a street visibility table."""

import struct

import numpy as np
from assets import MATERIALS
from city import CACHE, OUT, City
from surfaces import corners

LEVELS = 16
CHUNK = 16 * 1024 * 1024
SITES = CACHE / "visibility"


def group_by(key):
    order = np.argsort(key, kind="stable")
    return np.split(order, np.flatnonzero(np.diff(key[order])) + 1)


def coverage(city):
    seen = np.zeros(len(city.pos), "<u2")
    sites = np.load(SITES / "eyes.npy")
    for i in range(len(sites)):
        seen[np.fromfile(SITES / f"{i}.bin", "<i4")] += 1
    return seen


def partition(city, seen, light):
    # Always include the surfaces sampled from the street. Also keep the large
    # shells and exposed faces that become visible during flight.
    outdoor = light[:, :2].max(1)
    keep = (
        (seen > 0)
        | (city.area > 0.058)
        | city.mask("lamp", "pane", "water", "fabric", "fronts")
    )
    keep |= (city.area > 0.001) & (outdoor > 0.43)
    keep |= (city.area > 0.012) & (outdoor > 0.19)
    keep |= city.mask("kirk") & (outdoor > 0.07) & (city.area > 0.0005)
    # The dense street and aerial surveys can see thin spires that fell
    # between the rays in the conservative low-resolution grid.
    for folder, threshold in [("detail", 2), ("air", 4)]:
        for path in (CACHE / folder).glob("*.bin"):
            samples = np.fromfile(path, "<u4").reshape(-1, 2)
            keep[samples[samples[:, 1] >= threshold, 0]] = True
    indices = np.flatnonzero(keep & (city.area > 1e-8))
    # Smaller cells in the pedestrian district, coarser in the skyline.
    c = city.center[indices]
    near = (abs(c[:, 0]) < 82) & (abs(c[:, 1] - 326) < 54)
    scale = np.where(near, 12, 64)
    key = np.floor(c / scale[:, None]).astype("i4") + 128
    material = np.array(
        [MATERIALS.index(t) if t in MATERIALS else 0 for t in city.tags]
    )[city.tag]
    tile = (
        ((material[indices] * 2 + near) * 256 + key[:, 0]) * 256 + key[:, 1]
    ) * 256 + key[:, 2]
    for ids in group_by(tile):
        ids = indices[ids]
        if len(ids) > 2400:
            # Split dense ornament by its longest axis, with bounded index ranges.
            yield from bisect(city, ids, material[ids[0]])
        else:
            yield ids, material[ids[0]]


def bisect(city, ids, material):
    if len(ids) <= 2400:
        yield ids, material
        return
    p = city.center[ids]
    axis = np.ptp(p, axis=0).argmax()
    for half in np.array_split(ids[np.argsort(p[:, axis], kind="stable")], 2):
        yield from bisect(city, half, material)


def shade(city, ids, mat, light):
    dep = light[ids]
    hemi = dep[:, :2].max(1)
    # Compress the lighting range into display-referred vertex colour.
    base = city.rgb[ids]
    gain = (0.17 + 1.07 * hemi)[:, None] * np.array([1.13, 1.13, 1.14])
    if mat == MATERIALS.index("kirk"):
        # Keep pale stonework below the shoulder of the display curve.
        gain = (0.145 + 0.92 * hemi)[:, None] * np.array([1.09, 1.10, 1.13])
    rgb = base * gain[:, None, :]
    if mat == 0:
        lamp = city.tag[ids] == city.tags.index("lamp")
        rgb[lamp] = base[lamp] * 0.34
    if mat == MATERIALS.index("fabric"):
        rgb = base * 0.54
    if mat == MATERIALS.index("fronts"):
        rgb = np.maximum(rgb, 0.47)
    rgb = np.clip(1.38 * rgb**0.59 / (1 + 0.69 * rgb**0.65), 0, 1)
    if mat:
        rgb *= 1.44
    return np.rint(rgb.clip(0, 1) * 255).astype("u1")


def batch(city, ids, mat, light, reach, direct):
    # Each level is a prefix of the same index buffer. No vertex copies or
    # per-frame buffer edits are needed to change projected detail.
    level = np.searchsorted(2 ** (np.arange(LEVELS) * 0.5 + 1), reach[ids])
    counts = np.array(
        [len(ids)] + [np.count_nonzero(level >= i) for i in range(1, LEVELS)], "<u2"
    )
    ids = ids[np.argsort(-level, kind="stable")]
    pos = city.pos[ids]
    low, high = pos.min((0, 1)), pos.max((0, 1))
    center, half = (high + low) * 0.5, (high - low) * 0.5
    origin = np.round(center)
    unit = 0.001
    while np.max(abs(pos - origin)) > 32760 * unit:
        unit *= 2
    packed = np.zeros((len(ids), 3, 8), "<i2")
    packed[:, :, :3] = np.rint((pos - origin) / unit)
    if mat:
        uv = city.uv[ids].copy()
        if mat != MATERIALS.index("fabric"):
            uv[:, :, 1] *= -1
        uv -= np.rint((uv.min(1, keepdims=True) + uv.max(1, keepdims=True)) * 0.5)
        # New facades span more than a hundred texture repeats in one face.
        # Half floats retain subtexel UVs nearby and cover the full skyline.
        assert np.isfinite(uv).all() and np.max(abs(uv)) < 65504
        packed[:, :, 4:6] = uv.astype("<f2").view("<i2")
    col = shade(city, ids, mat, light)
    # Merge coincident corners within a normal cone and a small colour range,
    # leaving sharp edges, material boundaries and UV discontinuities intact.
    view = packed.view("u1")
    view[:, :, 12:15] = col >> 5
    direction = np.rint(1.35 * city.norm[ids]).astype("i2")
    view[:, :, 15] = (
        13 + direction[:, :, 0] * 9 + direction[:, :, 1] * 3 + direction[:, :, 2]
    )
    _, first, inv = np.unique(
        packed.reshape(-1, 8).view("V16").ravel(),
        return_index=True,
        return_inverse=True,
    )
    order = np.argsort(first)
    v = packed.reshape(-1, 8)[first[order]].copy()
    remap = np.empty(len(order), "<u2")
    remap[order] = np.arange(len(order))
    idx = remap[inv]
    n = np.bincount(idx)
    transfer, gain = direct
    # Keep the topology and ordering independent of light transport.
    col = (col.astype("f4") * gain[ids, :, None]).clip(0, 255).reshape(-1, 3)
    for i in range(3):
        v.view("u1")[:, 12 + i] = np.rint(np.bincount(idx, weights=col[:, i]) / n)
    # Two samples of directional transfer and one signed artificial-light
    # response fit into the original 16-byte stride. Interpolate smoothly over
    # coplanar faces while retaining creases and UV seams.
    for channel, offset in enumerate((6, 7, 15)):
        value = transfer[ids, :, channel].reshape(-1)
        v.view("u1")[:, offset] = np.rint(np.bincount(idx, weights=value) / n)
    ib = idx.tobytes()
    raw = v.tobytes() + ib + bytes(-len(ib) % 16)
    return struct.pack("<10f", *center, *half, *origin, unit), counts, len(v), raw, ids


def pvs(labels, size):
    sites = np.load(SITES / "eyes.npy")
    lo = sites[:, :2].min(0)
    w, h = np.rint((sites[:, :2].max(0) - lo) / 3).astype(int) + 1
    hits = np.zeros((h, w, size + 1), bool)
    z = np.zeros((h, w), "<f4")
    for i, eye in enumerate(sites):
        x, y = np.rint((eye[:2] - lo) / 3).astype(int)
        z[y, x] = eye[2]
        hits[y, x, labels[np.fromfile(SITES / f"{i}.bin", "<i4")]] = True
    # A union of neighbouring panoramic projections keeps turns at corners
    # conservative. Missing cells and high flight fall back to frustum tests.
    bits = np.zeros_like(hits)
    for y in range(h):
        for x in range(w):
            bits[y, x] = hits[max(0, y - 1) : y + 2, max(0, x - 1) : x + 2].any((0, 1))
    return (
        struct.pack("<II3f", w, h, *lo, 3.0)
        + z.tobytes()
        + np.packbits(bits[:, :, :size], axis=2, bitorder="little").tobytes()
    )


def build(city):
    light = np.load(CACHE / "light.npy")
    direct = corners(city, light)
    seen = coverage(city)
    reach = np.sqrt(city.area) * 350
    reach *= np.where(seen > 0, 1.1, 0.76)
    reach = np.maximum(reach, np.minimum(48, np.sqrt(seen.astype("f4")) * 4))
    reach[city.mask("paving", "flags")] *= 0.62
    reach[city.mask("water")] = 65
    reach[city.mask("fronts", "lamp", "fabric")] *= 1.6
    labels = np.full(len(city.tag), -1, "i4")
    rows, files, blob = [], [], bytearray()
    deck = []
    stats = np.zeros((len(MATERIALS), 4), "i8")
    for i, (ids, mat) in enumerate(partition(city, seen, light)):
        bounds, counts, nverts, raw, ordered = batch(
            city, ids, mat, light, reach, direct
        )
        if len(blob) + len(raw) > CHUNK:
            files.append(blob)
            blob = bytearray()
        deck.append(ordered.astype("<i4"))
        labels[ids] = i
        rows.append(
            bounds
            + struct.pack("<4I", mat, len(files), len(blob), nverts)
            + counts.tobytes()
        )
        blob.extend(raw)
        stats[mat] += (1, len(ids), nverts, len(raw))
    files.append(blob)
    print("material, draws, triangles, vertices, bytes")
    for tag, row in zip(MATERIALS, stats):
        print(tag, *row)
    print("total", *stats.sum(0), "parts", len(files))
    with open(OUT / "edrt-city.bin", "wb") as file:
        file.write(struct.pack("<4sII", b"ECT2", len(rows), len(files)))
        file.write(b"".join(rows))
        file.write(pvs(labels, len(rows)))
    target = np.concatenate(deck)
    offsets = np.cumsum([0] + [len(ids) for ids in deck], dtype="<i4")
    np.savez(
        CACHE / "source.npz",
        target=target,
        offsets=offsets,
        tags=city.tag[target],
        tag_names=city.tags,
    )
    for i, data in enumerate(files):
        (OUT / f"edrt-mesh{i}.bin").write_bytes(data)


if __name__ == "__main__":
    build(City())
