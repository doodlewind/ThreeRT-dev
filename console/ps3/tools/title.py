#!/usr/bin/env python3
"""A prepared scene as a title: scene.pak, shaders and the script's files for native/, from what the app declared of itself.

    title.py SHARE APP.json OUT

SHARE is the scene fitted to the console (packages/three/src/prepare/fit-file.ts), without its ending. APP.json comes from
console/still/app/declare.ts, and OUT/cg has the materials from console/still/app/programs.ts. Where those have the sun in
every pixel, OUT/casters.bin is what throws its shadows (console/still/look, `cast`). native.py makes the program of
console/still/app/walk.ts. Nothing here knows which scene it is.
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
import words  # noqa: E402

# What the buttons of a standard pad are called here.
BUTTONS = {"A": "Cross", "B": "Circle", "X": "Square", "Y": "Triangle", "LB": "L1", "RB": "R1", "LT": "L2", "RT": "R2", "LS": "Left stick", "RS": "Right stick", "L3": "L3", "R3": "R3", "Start": "Start", "Select": "Select", **words.ARROWS}
DISPLAY = 1280, 720
MAP = 1024                          # pixels of a map's side
MODELS, NODES = 64, 96              # native/scene.h
MOST = 90000                        # indices of a draw that no SPU has had: the room for its commands in scene.c
# How a program's colour goes with what is there.
BLENDS = {"none": [], "premultiplied": ["blend", "premultiplied"], "add": ["add"]}
KINDS = {"i16": "s16", "i16n": "s16n", "u8n": "u8n", "u8": "u8", "f16": "f16", "f32": "f32"}


def pictures(pack, app, names):
    """What the programs of these materials sample, if it is not there yet."""
    for key, image in dress.pictures(app, names, MAP).items():
        if key not in pack.texture_ids:
            picture(pack, key, image)


def picture(pack, key, image):
    levels = [np.rint(l).astype("u1") for l in sp.mips(image.astype("f4")) if min(l.shape[:2]) >= 4]
    how, kind = (lambda l: sp.swizzle(np.insert(l, 0, 255, 2)).tobytes(), sp.ARGB8) if key in dress.SMOOTH or key.startswith("relief:") else (dress.dxt1, sp.DXT1)
    pack.texture(key, b"".join(map(how, levels)), len(image), len(image), kind, len(levels), aniso=4)


def material(pack, name, programs, how, flags):
    """One by its name (console/still/app/dress.py): "mapped:wall" is the program `mapped` with the map of `wall`. While nothing mirrors, wet ground is drawn as if it were dry."""
    program, _, key = name.partition(":")
    passes, dry = {"forward": (program, program), **how}, {"wet": "plain", "mappedwet": "mapped", "carvedwet": "carveddry"}.get(program)
    # Nobody sees the relief of a map in a mirror, or from afar.
    flat, plain = (p and p.replace("carveddry", "mapped").replace("carved", "mapped") for p in (program, dry))
    if dry:
        passes["matte"] = (dry, dry)
    elif f"{flat}.m" in programs:
        passes["mirror"] = (f"{flat}.m", f"{flat}.m")
    # What bodies keep from the ground, ground with that on it, and what is farther than the sun's own picture or a relief goes.
    if program == "shade":
        passes = {"above": (program, program)}
    for kind, of in (("above", f"{program}.s"), ("near", f"{program}.n"), ("neardry", f"{dry or program}.n"), ("beyond", f"{flat}.f"), ("beyonddry", f"{plain or flat}.f"), *((("flat", flat), ("flatdry", plain or flat)) if flat != program else ())):
        if of in programs:
            passes[kind] = (of, of)
    units = {}
    for used in {used for both in passes.values() for used in both if used in programs}:
        for picture, unit in programs[used]["samplers"].items():
            of = {"map": key, "relief": f"relief:{key}"}.get(picture, picture)
            assert units.setdefault(unit, of) == of, f"{used} has the pictures of {name} in other units"
    return pack.material(name[-23:], program, passes, units, flags)


def moving(pack, app, models, programs, radians, sunny):
    """What moves (console/still/app/bodies.py), for nodes of the script's. `sunny`: it is before the sun too."""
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
    materials, names = {}, sorted({mesh.material for m in models for mesh in m.meshes})
    pictures(pack, app, names)
    for name in names:
        program = name.partition(":")[0]
        # What blends comes last and leaves the depth as it is.
        blend = BLENDS[programs[program]["blend"]]
        stays = [] if sunny else ["no_shadow"]
        how = [{}, [*blend, "no_depth_write", "no_shadow", "no_prepass"]] if blend else [{"depth": ("depth_node", "depth")}, stays]
        if programs[program]["posed"]:
            # The first pass knows one place for each corner. What the sun sees has a program of the app's.
            how = [{"depth": (f"{program}.c", "depth")} if sunny else {}, [*stays, "no_prepass"]]
        materials[name] = material(pack, name, programs, *how)
    for m in models:
        radius, at = float(np.linalg.norm(m.middle) + m.radius), len(pack.parts)
        for mesh in m.meshes:
            vertices, poses = pack.add_vertices(mesh.vertices), (0, 0)
            if mesh.rows:
                poses = (pack.add_vertices(b"".join(mesh.rows)) - vertices, len(mesh.rows[0]))
            pack.part(m.middle, mesh.unit, (m.radius,) * 3, materials[mesh.material], vertices, list(levels(mesh, m.errors, radius)), origin=mesh.origin, poses=poses)
        pack.model(m.name, at, len(m.meshes), radius)


def main():
    share, declared, out = sys.argv[1:]
    out, began = Path(out), time.monotonic()
    scene, app = prepared.Scene(share), json.loads(Path(declared).read_text())
    programs = {p["name"]: p for p in json.loads((out / "cg/programs.json").read_text())}
    layouts = json.loads((out / "cg/layouts.json").read_text())
    shaders = subprocess.Popen([sys.executable, HERE / "tools/shaders.py", out / "files/shaders", HERE / "native/shaders", out / "cg"])
    pack = sp.Pack()
    for name, p in programs.items():
        # The place is a row of four for every program of the renderer's own.
        pack.layout(name, p["stride"], [(a["register"], a["offset"], 4 if a["name"].startswith("position") else a["size"], KINDS[a["format"]], a["key"]) for a in p["attributes"]], p["posed"])
    baked = dress.Baked(scene.plan, app)
    baked.reliefs = "carved" in programs
    names = sorted({baked.material(s) for s in scene.plan["surfaces"]} - {None})
    pictures(pack, app, [*names, "sky"])
    materials = {name: material(pack, name, programs, {"depth": ("depth_part", "depth")}, ["no_shadow", *(["wet"] if name == "water" else [])]) for name in names}
    runs = prepared.build(pack, scene, prepared.Columns(baked, layouts, materials))
    columns, triangles = dress.dome(app)
    raw = prepared.still.vertices(layouts["sky"], columns, len(columns["position"]), ">")
    sky = material(pack, "sky", programs, {}, ["two_sided", "no_depth_write", "sky", "no_shadow", "no_prepass"])
    dome = pack.part((0, 0, 0), 1 / 32000, (1e6, 1e6, 1e6), sky, pack.add_vertices(raw.tobytes()), [(pack.add_indices(triangles), triangles.size)])
    sunny = "facing" in layouts["plain"]["attributes"]
    if sunny:
        pack.layout("cast", 8, [(0, 0, 4, "s16")])
        cast = pack.material("cast", "cast", {"depth": ("depth_part", "depth")}, {}, ["two_sided", "no_prepass"])
        prepared.casters(pack, np.fromfile(out / "casters.bin", "<f4").reshape(-1, 3, 3), cast)
    prepared.visibility(pack, scene, runs, always=[dome])
    pack.model("world", 0, len(pack.parts), 1e6)
    models = bodies.bodies(scene, baked, layouts, ">")
    moving(pack, app, models, programs, scene.plan.get("radians", prepared.PIXEL), sunny)
    # Rain takes nodes too, those of player.ts.
    nodes = sum(m["count"] for m in app.get("walk", {}).get("movers", [])) + (bodies.BLOCKS**2 if app["rains"] else 0)
    if len(pack.models) > MODELS or nodes > NODES:
        sys.exit(f"{len(models)} models and {nodes} nodes: there is room for {MODELS - 1} and {NODES}")
    ink = words.cook(out / "files/words.bin", app, BUTTONS, DISPLAY, dress.ground(scene), ">")
    if ink is not None:
        pack.texture("hud", sp.swizzle(np.insert(np.full((*ink.shape, 3), 255, "u1"), 0, ink, 2)).tobytes(), len(ink), len(ink), sp.ARGB8, 1, repeat=False)
    sizes = pack.write(out / "files/scene.pak")
    dress.script(out / "files", scene, baked, models, ">")
    if shaders.wait():
        sys.exit("the shaders do not compile")
    print({k: round(v / 1048576, 2) for k, v in sizes.items()}, "MiB in", round(time.monotonic() - began), "s")


if __name__ == "__main__":
    main()
