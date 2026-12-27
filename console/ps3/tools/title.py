#!/usr/bin/env python3
"""A prepared scene as a title: scene.pak, walk.bin and shaders for native/, from what the app declared of itself.

    title.py SHARE APP.json OUT

SHARE is the scene fitted to the console (packages/three/src/prepare/fit-file.ts), without its ending. APP.json comes from
console/still/app/declare.ts, and OUT/cg has the materials from console/still/app/programs.ts. native.py makes the program
of console/still/app/walk.ts. Nothing here knows which scene it is.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

import prepared
import scenepack as sp

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE.parent / "still/app"))
import dress  # noqa: E402

KINDS = {"i16": "s16", "i16n": "s16n", "u8n": "u8n", "u8": "u8", "f16": "f16", "f32": "f32"}


def picture(pack, app, key):
    levels = [l for l in sp.mips(dress.picture(app, key, dress.MAP).astype("f4")) if min(l.shape[:2]) >= 4]
    pack.texture(key, b"".join(dress.dxt1(np.rint(l).astype("u1")) for l in levels), dress.MAP, dress.MAP, sp.DXT1, len(levels), aniso=4)


def main():
    share, declared, out = sys.argv[1:]
    out, began = Path(out), time.monotonic()
    scene, app = prepared.Scene(share), json.loads(Path(declared).read_text())
    programs = {p["name"]: p for p in json.loads((out / "cg/programs.json").read_text())}
    layouts = json.loads((out / "cg/layouts.json").read_text())
    shaders = subprocess.Popen([sys.executable, HERE / "tools/shaders.py", out / "app/shaders", HERE / "native/shaders", out / "cg"])
    pack = sp.Pack()
    for name, p in programs.items():
        # The place is a row of four for every program of the renderer's own.
        pack.layout(name, p["stride"], [(a["register"], a["offset"], 4 if a["name"] == "position" else a["size"], KINDS[a["format"]]) for a in p["attributes"]])
    baked, materials = dress.Baked(scene.plan, app), {}
    for name in sorted({baked.material(s) for s in scene.plan["surfaces"]} - {None}):
        program, _, key = name.partition(":")
        if key:
            picture(pack, app, key)
        materials[name] = pack.material(name[-23:], program, {"forward": (program, program), "depth": ("depth_part", "depth")}, {0: key} if key else {}, ["no_shadow"])
    runs = prepared.build(pack, scene, prepared.Columns(baked, layouts, materials))
    places, colours, triangles = dress.dome(app)
    columns = {f"moment{k}": np.column_stack([colours[:, k], np.zeros(len(places))]) for k in range(colours.shape[1])}
    raw = prepared.still.vertices(layouts["plain"], {**columns, "position": places}, len(places), ">")
    sky = pack.material("sky", "sky", {"forward": ("sky", "sky")}, flags=["two_sided", "no_depth_write", "sky", "no_shadow", "no_prepass"])
    dome = pack.part((0, 0, 0), 1 / 32000, (1e6, 1e6, 1e6), sky, pack.add_vertices(raw.tobytes()), [(pack.add_indices(triangles), triangles.size)])
    prepared.visibility(pack, scene, runs, always=[dome])
    pack.model("world", 0, len(pack.parts), 1e6)
    sizes = pack.write(out / "app/scene.pak")
    (out / "app/walk.bin").write_bytes(dress.walk(app, scene, ">"))
    if shaders.wait():
        sys.exit("the shaders do not compile")
    print({k: round(v / 1048576, 2) for k, v in sizes.items()}, "MiB in", round(time.monotonic() - began), "s")


if __name__ == "__main__":
    main()
