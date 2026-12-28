"""Check install metadata, the standalone SELF and the exact contents of a Vita VPK."""

import hashlib
import json
import struct
import sys
from collections import Counter
from pathlib import Path
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent


def require(condition, message):
    if not condition:
        raise ValueError(message)


def metadata(blob):
    magic, _, names, values, count = struct.unpack_from("<4s4I", blob)
    require(magic == b"\x00PSF" and count < 256, "invalid SFO")
    fields = {}
    for i in range(count):
        off, fmt, size, _, pos = struct.unpack_from("<HHIII", blob, 20 + 16 * i)
        key = blob[names + off :].split(b"\0", 1)[0].decode()
        raw = blob[values + pos : values + pos + size]
        if fmt == 0x204:
            fields[key] = raw.rstrip(b"\0").decode()
        elif fmt == 0x404:
            fields[key] = int.from_bytes(raw, "little")
    return fields


def check_self(data):
    require(data.startswith(b"SCE\0"), "no SELF header")
    appinfo = struct.unpack_from("<Q", data, 0x38)[0]
    require(
        struct.unpack_from("<Q", data, appinfo)[0] == 0x2F00000000000002,
        "expected vita-make-fself -s",
    )
    require(b"app0:/assets" in data, "scene is not app-local")
    for symbol in (
        b"edrt-test.json",
        b"pocketUsb",
        b"PocketVitaUsb",
        b"ux0:/data/pocket-runtime",
        b"libshacccg.suprx",
    ):
        require(
            symbol not in data,
            "development reference in standalone SELF " + repr(symbol),
        )


def check_programs(blob):
    """Count the materials. Every program in the bundle is a whole GXP file."""
    magic, version, count = struct.unpack_from("<4s2I", blob)
    require((magic, version) == (b"GXM1", 1), "unknown materials")
    programs = 0
    at = blob.find(b"GXP\0")
    while at >= 0:
        size = struct.unpack_from("<I", blob, at + 8)[0]
        require(64 <= size <= len(blob) - at, "cut-off GXP program")
        programs += 1
        at = blob.find(b"GXP\0", at + size)
    require(programs == 2 * count > 0, "a material without its two programs")
    return programs


def check_surfaces(blob):
    require(blob[:4] == b"EGR3", "missing interior mesh")
    offset = 4
    for name in ("land", "interior"):
        vertices, count = struct.unpack_from("<II", blob, offset)
        require(
            0 < vertices <= 65535 and 3 <= count <= 65535 * 6 and not count % 3,
            name + " mesh dimensions",
        )
        offset += 8 + 20 * vertices
        faces = struct.unpack_from(f"<{count}H", blob, offset)
        require(max(faces) < vertices, name + " index out of bounds")
        if name == "interior":
            require(
                vertices % 4 == 0 and vertices * 3 == count * 2, "bad interior panels"
            )
        offset += count * 2
    require(len(blob) == offset, "unexpected data after the interior")


def check_uv_edges(indices, uv, blob, poses, label):
    """Detect stretched texture wedges even when the geometric seam is closed.

    The cook compares source island IDs. The package only has the remapped
    UVs, so look for a jump over a quarter of the atlas across an edge no
    longer than 10 cm at any key. Both coordinate systems use a scale of 8192.
    The two textured levels use independent indices into the same streams.
    """
    vertices = iter(indices)
    for a, b, c in zip(vertices, vertices, vertices):
        for i, j in ((a, b), (b, c), (c, a)):
            u, v = uv[i]
            x, y = uv[j]
            if (u - x) ** 2 + (v - y) ** 2 <= 2048**2:
                continue
            for base in poses:
                p = struct.unpack_from("<3h", blob, base + 12 * i)
                q = struct.unpack_from("<3h", blob, base + 12 * j)
                distance2 = sum((s - t) ** 2 for s, t in zip(p, q))
                require(
                    100 * distance2 > 8192**2,
                    f"{label} UV jump at vertices {i} and {j}",
                )


def face_motion(blob):
    """Bound the oriented area of every textured head triangle through the gait.

    For each triangle use the sum of its 28 area vectors as a fixed reference.
    Both edge vectors are linear combinations of four input keys. Expanding
    their cross product and pairing ij with ji gives a convex combination of
    symmetric coefficients. Compute the sign using only packed integers.
    A nonpositive bound means the triangle needs inspection.
    """

    def sub(a, b):
        return a[0] - b[0], a[1] - b[1], a[2] - b[2]

    def cross(a, b):
        return (
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        )

    def dot(a, b):
        return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

    n, near, idle, dry, wet, mid, street, mirror, shadow = struct.unpack_from(
        "<9I", blob
    )
    require((idle, dry, wet) == (0, 14, 14), "unexpected pedestrian cycle")
    attr = 36 + 2 * (near + mid + street + mirror + shadow)
    frames = range(attr + n * 8, len(blob), n * 12 + 36)
    require(len(frames) == 28, "incorrect key count")
    stream = struct.unpack_from(f"<{near + mid}H", blob, 36)
    head = {
        i: [struct.unpack_from("<3h", blob, start + 12 * i) for start in frames]
        for i in set(stream)
        if blob[attr + i * 8 + 7] >= 179
    }
    # The last phase blends back into the first in both weather tracks.
    pairs = set()
    for k in range(dry):
        h = (k + 1) % dry
        group = (k, h, k + dry, h + dry)
        pairs.update((i, j) for i in group for j in group if i < j)
    result = []
    for off, count, layer in ((0, near, "near"), (near, mid, "medium")):
        flat = uncertain = faces = 0
        minimum = 1.0
        for p in range(off, off + count, 3):
            i, j, k = stream[p : p + 3]
            if i not in head or j not in head or k not in head:
                continue
            faces += 1
            a = list(map(sub, head[j], head[i]))
            b = list(map(sub, head[k], head[i]))
            area = list(map(cross, a, b))
            flat += area.count((0, 0, 0))
            axis = tuple(map(sum, zip(*area)))
            den = dot(axis, axis)
            low = min(dot(v, axis) for v in area) * 2
            for s, t in pairs:
                bound = dot(cross(a[s], b[t]), axis) + dot(cross(a[t], b[s]), axis)
                low = min(low, bound)
            uncertain += low <= 0
            minimum = min(minimum, 14 * low / den if den else 0.0)
        require(faces > 0, "missing " + layer + " head")
        result.append(
            {
                "level": layer,
                "faces": faces,
                "blends": faces * dry,
                "flatKeys": flat,
                "uncertified": uncertain,
                "minAreaFraction": minimum,
            }
        )
    return result


def check_rig(blob, name):
    """Check every crowd level after packing and pose quantization.

    Two sides of a UV seam can have different indices and normals. Their
    positions must match at all 28 keys and have equal head-turn weights.
    Then any blend of four poses also keeps the seam closed.
    """
    n, near, idle, walk, rain, mid, street, mirror, shade = struct.unpack_from(
        "<9I", blob
    )
    require(0 < n <= 65535 and (idle, walk, rain) == (0, 14, 14), name + " rig")
    counts = (near, mid, street, mirror, shade)
    require(
        all(3 <= count <= 65535 and count % 3 == 0 for count in counts),
        name + " index counts",
    )
    attr = 36 + 2 * sum(counts)
    first = attr + n * 8
    step = n * 12 + 36
    require(first + (walk + rain) * step == len(blob), name + " pose layout")
    poses = range(first, len(blob), step)
    groups = {}
    point = []
    uv = []
    for i in range(n):
        base = attr + 8 * i
        u, v = struct.unpack_from("<hh", blob, base)
        require(0 <= u <= 8192 and 0 <= v <= 8192, name + " UV range")
        uv.append((u, v))
        offset = i * 12
        track = bytes([blob[base + 7]]) + b"".join(
            blob[t + offset : t + offset + 6] for t in poses
        )
        point.append(groups.setdefault(track, len(groups)))
    start = 36
    for layer, size in zip(("near", "medium", "street", "mirror", "shadow"), counts):
        indices = struct.unpack_from(f"<{size}H", blob, start)
        require(max(indices) < n, name + " invalid " + layer + " index")
        start += 2 * size
        if layer in ("near", "medium"):
            check_uv_edges(indices, uv, blob, poses, f"{name} {layer}")
        # Skin folds and attached parts can share an edge. Compare directed
        # multiplicities so a second sheet cannot conceal a missing triangle.
        edges = Counter()
        pts = iter(point[i] for i in indices)
        for a, b, c in zip(pts, pts, pts):
            require(a != b and b != c and a != c, name + " collapsed triangle")
            edges[a, b] += 1
            edges[b, c] += 1
            edges[c, a] += 1
        require(
            all(count == edges[b, a] for (a, b), count in edges.items()),
            name + " open seam in " + layer,
        )
    return near // 3, mid // 3


def verify(path, expected=None):
    inventory = json.loads((path.parent / "assets.json").read_text())
    require(
        inventory["scene"]
        == hashlib.sha256(
            (HERE.parent / "geometry/manifest.json").read_bytes()
        ).hexdigest(),
        "wrong source scene",
    )
    require(
        inventory["version"] == 2
        and inventory["walk"]
        == hashlib.sha256(
            (HERE.parent / "walk/geometry/manifest.json").read_bytes()
        ).hexdigest(),
        "wrong walk scene",
    )
    for key in [
        "materials",
        "maps0",
        "land",
        "actors",
        "district",
        "cars",
        "light",
        "rig1",
        "rig2",
        "rig3",
        "rig4",
    ]:
        require(
            "edrt-" + key + ".bin" in inventory["files"], "missing walk data " + key
        )
    with ZipFile(path) as archive:
        all_names = [item.filename for item in archive.infolist() if not item.is_dir()]
        names = set(all_names)
        allowed = {"eboot.bin", "sce_sys/param.sfo"}
        require(len(names) == len(all_names), "duplicate package entry")
        require(
            not any(
                name.startswith("/")
                or any(c in name for c in ("\\", ":"))
                or any(part in ("", ".", "..") for part in name.split("/"))
                for name in names
            ),
            "invalid entry path",
        )
        require(archive.testzip() is None, "bad ZIP CRC")
        for item, size in {
            "icon0.png": (128, 128),
            "livearea/contents/bg.png": (840, 500),
            "livearea/contents/startup.png": (280, 158),
        }.items():
            pic = archive.read("sce_sys/" + item)
            require(
                pic[:8] == b"\x89PNG\r\n\x1a\n"
                and struct.unpack_from(">IIBB", pic, 16) == (*size, 8, 3),
                "Invalid paletted LiveArea image " + item,
            )
        sfo = metadata(archive.read("sce_sys/param.sfo"))
        require(
            sfo["TITLE"] == "EdinburghRT"
            and sfo["STITLE"] == "EdinburghRT"
            and sfo["TITLE_ID"] == "EDINRT001"
            and sfo["ATTRIBUTE2"] == 12
            and sfo["APP_VER"] == "02.10"
            and sfo["VERSION"] == "02.10",
            "unexpected app metadata " + str(sfo),
        )
        data = archive.read("eboot.bin")
        if expected:
            require(data == expected.read_bytes(), "eboot differs from built file")
        check_self(data)
        require(
            {name for name in names if name.startswith("assets/")}
            == {"assets/" + name for name in inventory["files"]},
            "unexpected packaged assets",
        )
        verified = []
        for name, info in inventory["files"].items():
            allowed.add("assets/" + name)
            raw = archive.read("assets/" + name)
            require(
                len(raw) == info["bytes"]
                and hashlib.sha256(raw).hexdigest() == info["sha256"],
                "asset mismatch " + name,
            )
            if name == "edrt-land.bin":
                check_surfaces(raw)
            if name == "edrt-materials.bin":
                programs = check_programs(raw)
            if name in {f"edrt-rig{i}.bin" for i in range(1, 5)}:
                verified.append(check_rig(raw, name))
                for study in face_motion(raw):
                    require(
                        not study["uncertified"],
                        f"{name} {study['level']} unstable head triangle",
                    )
        triangles = sum(near + medium for near, medium in verified)
        print(
            f"Closed seams at all 5 levels and 28 poses, checked {triangles:,} textured crowd triangles for UV jumps and continuous head motion"
        )
        require(
            archive.read("notices/Vita.txt") == (HERE / "NOTICE.txt").read_bytes(),
            "Vita credits changed",
        )
        for directory in (HERE / "sce_sys", HERE.parent / "notices"):
            for source in directory.rglob("*"):
                if source.is_file() and not source.name.startswith("."):
                    dst = source.relative_to(directory.parent).as_posix()
                    allowed.add(dst)
                    require(
                        source.read_bytes() == archive.read(dst),
                        "notice or LiveArea mismatch " + dst,
                    )
        allowed.update({"notices/Vita.txt", "notices/PocketJS.txt"})
        for name, ref in {
            "tsn-LICENSE-APACHE": "LICENSE-APACHE",
            "tsn-LICENSE-MIT": "LICENSE-MIT",
            "tsn-THIRD_PARTY_NOTICES.md": "THIRD_PARTY_NOTICES.md",
            "tsn-libregexp.txt": "vita/rt/third_party/libregexp/LICENSE",
            "tsn-llhttp.txt": "vita/rt/third_party/llhttp/LICENSE-MIT",
        }.items():
            allowed.add("notices/" + name)
            require(
                archive.read("notices/" + name)
                == (path.parent / "aot" / ref).read_bytes(),
                "stale license " + name,
            )
        require(allowed == names, f"package entries differ: {sorted(names ^ allowed)}")
        require(
            not any(
                name.endswith((".skprx", ".suprx", ".self", ".vpk"))
                or "edrt-test" in name
                for name in names
            ),
            "development payload in package",
        )
        print(
            f"Verified {sfo['TITLE_ID']} {sfo['APP_VER']}, {len(data):,} SELF bytes, {programs} programs, {len(inventory['files'])} scene files, {path.stat().st_size:,} VPK bytes"
        )


if __name__ == "__main__":
    verify(*(Path(arg) for arg in sys.argv[1:]))
