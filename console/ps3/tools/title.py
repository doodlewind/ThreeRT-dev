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
import bodies  # noqa: E402
import dress  # noqa: E402

MODELS, NODES = 64, 96              # native/scene.h
MOST = 90000                        # indices of a draw that no SPU has had: the room for its commands in scene.c
KINDS = {"i16": "s16", "i16n": "s16n", "u8n": "u8n", "u8": "u8", "f16": "f16", "f32": "f32"}


def picture(pack, app, key):
    levels = [l for l in sp.mips(dress.picture(app, key, dress.MAP).astype("f4")) if min(l.shape[:2]) >= 4]
    pack.texture(key, b"".join(dress.dxt1(np.rint(l).astype("u1")) for l in levels), dress.MAP, dress.MAP, sp.DXT1, len(levels), aniso=4)


def moving(pack, app, models, radians):
    """What moves (console/still/app/bodies.py), for nodes of the script's."""
    def levels(mesh, errors, radius):
        # A level is for what begins at 0, 4, 8, 16 metres from the origin: the coarsest that is good enough for the nearest of it.
        for n in range(sp.LEVELS):
            near = max(0, 2 ** (n + 1) - radius) if n else 0
            some = mesh.levels[max(l for l, error in enumerate(errors) if error <= radians * near or not l)]
            if len(some) > MOST:
                sys.exit(f"{len(some) // 3} triangles of a body in one draw: there is room for {MOST // 3}")
            if id(some) not in known:
                known[id(some)] = (pack.add_indices(some), len(some))
            yield known[id(some)]

    known = {}
    materials = {}
    for name in sorted({mesh.material for m in models for mesh in m.meshes}):
        program, _, key = name.partition(":")
        if key and key not in pack.texture_ids:
            picture(pack, app, key)
        # What blends comes last and leaves the depth as it is. A shade lies on the ground.
        how = [{}, ["blend", "no_depth_write", "no_shadow", "no_prepass", *(["offset"] if program == "shade" else [])]] if bodies.blends(program) else [{"depth": ("depth_node", "depth")}, ["no_shadow"]]
        materials[name] = pack.material(name[-23:], program, {"forward": (program, program), **how[0]}, {0: key} if key else {}, how[1])
    for m in models:
        radius, at = float(np.linalg.norm(m.middle) + m.radius), len(pack.parts)
        for mesh in m.meshes:
            pack.part(m.middle, mesh.unit, (m.radius,) * 3, materials[mesh.material], pack.add_vertices(mesh.vertices), list(levels(mesh, m.errors, radius)), origin=mesh.origin)
        pack.model(m.name, at, len(m.meshes), radius)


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
    models = bodies.bodies(scene, baked, layouts, ">")
    moving(pack, app, models, scene.plan.get("radians", prepared.PIXEL))
    if len(pack.models) > MODELS or sum(m["count"] for m in app["movers"]) > NODES:
        sys.exit(f"{len(models)} models and {sum(m['count'] for m in app['movers'])} nodes: there is room for {MODELS - 1} and {NODES}")
    sizes = pack.write(out / "app/scene.pak")
    (out / "app/walk.bin").write_bytes(dress.walk(app, scene, ">"))
    bodies.script(out / "app", scene, baked, models, ">")
    if shaders.wait():
        sys.exit("the shaders do not compile")
    print({k: round(v / 1048576, 2) for k, v in sizes.items()}, "MiB in", round(time.monotonic() - began), "s")


if __name__ == "__main__":
    main()
