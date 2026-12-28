# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "Pillow==13.0.0", "embreex==4.4.0.post1", "scipy==1.18.1", "meshoptimizer==0.2.30a0"]
# ///
"""scene.pak for the PS3: cook.py OUT [--workers 10]

Starts from the desktop scene and the first steps of the Vita's cook, which it
runs when their results are missing.
"""
import argparse
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
CONSOLES = ROOT.parents[1]
sys.path[:0] = [str(CONSOLES / "ps3/tools"), str(ROOT / "vita/cook"), str(Path(__file__).parent)]

import scenepack as sp  # noqa: E402


def street(pack):
    """Material of every survey tag."""
    import world

    pack.layout("street", world.STRIDE, world.LAYOUT)
    pack.layout("cast", 8, [(0, 0, 4, "s16")])
    # A chosen few triangles throw the shadows of all.
    depth, still = {"depth": ("depth_part", "depth")}, ["no_shadow"]
    ids = {}
    for tag in ("stone", "kirk", "blocks", "roof", "rubble", "plaster"):
        ids[tag] = pack.material(tag, "street", {"forward": ("wall", "wall"), "forward1": ("walll", "wall1"), "forward3": ("walll", "wall3"),
                                                 "far": ("far", "far"), "farlit": ("farl", "far"),
                                                 "mirror": ("wallm", "wallm"), "mirrorlit": ("wallml", "wallm"), **depth}, {0: tag, 1: tag + "-n"}, still)
    plain = {"forward": ("glow", "plain"), "forward1": ("glowl", "plain1"), "forward3": ("glowl", "plain3"), "mirror": ("wallm", "plainm"), "mirrorlit": ("wallml", "plainm"),
             "far": ("farg", "farp"), "farlit": ("fargl", "farp"), **depth}
    ids["plain"] = ids["lamp"] = pack.material("plain", "street", plain, flags=still)
    for tag in ("fronts", "fabric"):
        ids[tag] = pack.material(tag, "street", {"forward": ("glow", "cloth"), "mirror": ("wallm", "wallm"), "mirrorlit": ("wallml", "wallm"),
                                                 "far": ("farg", "far"), "farlit": ("fargl", "far"), **depth}, {0: tag}, still)
    ids["pane"] = pack.material("pane", "street", {"forward": ("glass", "glass"), "mirror": ("glassm", "glassm"), **depth}, flags=still)
    for tag in ("road", "flags", "paving"):
        ids[tag] = pack.material(tag, "street", {"forward": ("floor", "floor"), "forward1": ("floorl", "floor1"), "forward3": ("floorl", "floor3"),
                                                 "matte": ("floor", "stone"), "matte1": ("floorl", "stone1"), "matte3": ("floorl", "stone3"),
                                                 "far": ("farf", "farf"), "farlit": ("farfl", "farf"),
                                                 **depth}, {0: tag, 1: tag + "-n"}, still)
    ids["water"] = pack.material("water", "street", {"forward": ("floor", "water")}, flags=["blend", "no_depth_write", "no_shadow", "offset"])
    ids["bed"] = pack.material("bed", "cast", {"forward": ("cast", "bed")}, flags=["no_shadow"])
    ids["cast"] = pack.material("cast", "cast", depth, flags=["no_prepass", "two_sided"])
    return ids


def moving(pack, out):
    """The player, the crowd, their umbrellas and the traffic."""
    import actors
    import cars
    import rigid

    pack.layout("actor", actors.STRIDE, actors.LAYOUT)
    pack.layout("rigid", rigid.STRIDE, rigid.LAYOUT)
    pack.layout("car", cars.STRIDE, cars.LAYOUT)
    actors.maps(pack)
    skins = {name: pack.material(name, "actor", {"forward": ("skin", "suit" if i == 0 else "skin"), "mirror": ("skinm", "skinm"),
                                                         **({"far": ("skin", "skinp")} if i else {})},
                                 {0: name}, ["no_shadow"]) for i, name in enumerate(actors.NAMES)}
    skins["shade"] = pack.material("body shade", "actor", {"depth": ("depth_bones", "depth")})
    places = actors.build(pack, skins)
    paint = pack.material("car", "car", {"forward": ("car", "car"), "mirror": ("carm", "carm")}, flags=["no_shadow"])
    window = pack.material("window", "car", {"forward": ("car", "window")}, flags=["no_shadow", "blend", "no_depth_write"])
    shade = pack.material("car shade", "car", {"depth": ("depth_node", "depth")})
    pack.layout("disc", 8, [(0, 0, 4, "s16")])
    contact = pack.material("contact", "disc", {"forward": ("contact", "contact")}, flags=["blend", "no_depth_write", "no_shadow", "offset", "two_sided"])
    cars.build(pack, (paint, shade), window, contact)
    canopy = pack.material("canopy", "rigid", {"forward": ("canopy", "canopy"), "mirror": ("canopym", "canopym")}, flags=["no_shadow", "two_sided"])
    rigid.build(pack, canopy, pack.material("canopy shade", "rigid", {"depth": ("canopyd", "depth")}, flags=["two_sided"]))
    actors.people(places, out / "actors.bin")
    return contact


def loose(pack, contact):
    """The patch under a foot, and the rain."""
    around = np.linspace(0, 2 * np.pi, 21)[:-1]
    raw = np.zeros((41, 4), ">i2")
    raw[0, 3] = 32000
    for ring, (r, shade) in enumerate(((0.5, 0.5), (1, 0))):
        raw[1 + ring * 20: 21 + ring * 20] = np.rint(np.column_stack([np.cos(around) * r, np.sin(around) * r, 0 * around, 0 * around + shade]) * 32000)
    idx = []
    for i in range(20):
        a, b = 1 + i, 1 + (i + 1) % 20
        idx += [0, a, b, a, a + 20, b + 20, a, b + 20, b]
    first = pack.part((0, 0, 0), 1 / 32000, (1, 1, 1), contact, pack.add_vertices(raw.tobytes()), [(pack.add_indices(idx), len(idx))])
    pack.model("contact", first, 1, 1)

    count = 6800                                # one a cubic metre, as in the browser
    pack.layout("drop", 12, [(0, 0, 4, "s16n"), (1, 8, 4, "u8n")])
    rain = pack.material("rain", "drop", {"forward": ("rain", "rain")}, flags=["blend", "no_depth_write", "no_shadow", "two_sided"])
    raw = np.zeros((count, 4), [("seed", ">i2", 4), ("corner", "u1", 4)])
    raw["seed"] = np.random.default_rng(317).integers(-32767, 32768, (count, 1, 4))
    raw["corner"][..., :2] = np.array([[0, 0], [1, 0], [1, 1], [0, 1]]) * 255
    idx = (np.arange(count)[:, None] * 4 + [0, 1, 2, 0, 2, 3]).ravel()
    first = pack.part((0, 0, 0), 1, (1, 1, 1), rain, pack.add_vertices(raw.tobytes()), [(pack.add_indices(idx), len(idx))])
    pack.model("rain", first, 1, 1e6)


def dome(pack):
    pack.layout("dome", 16, [(0, 0, 4, "s16"), (8, 8, 2, "f16")])
    material = pack.material("sky", "dome", {"forward": ("sky", "sky"), "mirror": ("sky", "skym")}, {0: "clouds"},
                             flags=["two_sided", "no_depth_write", "sky", "no_shadow", "no_prepass"])
    rows, columns = 24, 64
    raw = np.zeros((rows + 1, columns + 1), [("p", ">i2", 4), ("uv", ">f2", 2), ("pad", "V4")])
    up = (np.linspace(0, 1, rows + 1) ** 1.5 * 0.5 * np.pi)[:, None]
    round_ = np.linspace(0, 2 * np.pi, columns + 1)[None]
    # three.js: u is atan2(z, x) in its frame, where z is the survey's -y.
    raw["p"][..., 0] = np.rint(np.cos(up) * np.cos(round_) * 32000)
    raw["p"][..., 1] = np.rint(-np.cos(up) * np.sin(round_) * 32000)
    raw["p"][..., 2] = np.rint(np.sin(up) * 32000)
    raw["uv"][..., 0] = round_ / (2 * np.pi) + 0.5
    raw["uv"][..., 1] = up / (0.5 * np.pi)
    # A skirt below the horizon hides the seam where the ground ends.
    raw["p"][0, :, 2] = -6000
    j, i = np.mgrid[:rows, :columns].reshape(2, -1)
    a = j * (columns + 1) + i
    idx = np.stack([a, a + 1, a + columns + 1, a + 1, a + columns + 2, a + columns + 1], 1)
    first = pack.part((0, 0, 0), 1 / 32000, (1, 1, 1), material, pack.add_vertices(raw.tobytes()), [(pack.add_indices(idx), idx.size)])
    pack.model("sky", first, 1, 1e6)


def sources():
    from city import OUT

    for made, commands in (
        ("cook/street.bin", (["npm", "run", "walk:scene"], ["node", "vita/cook/streets.mjs"], ["node", "vita/cook/survey.mjs"])),
        ("edrt-rigid.bin", (["node", "vita/cook/rigid.mjs"],)),
        ("cook/cars.bin", (["node", "--no-warnings", "ps3/cook/cars.mjs"],)),
        ("cook/basin.bin", (["node", "--no-warnings", "ps3/cook/basin.mjs"],)),
        ("cook/plate.json", (["node", "--no-warnings", "ps3/cook/plate.mjs"],)),
    ):
        if not (OUT / made).exists():
            for command in commands:
                subprocess.run(command, cwd=ROOT, check=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("out", type=Path)
    p.add_argument("--workers", type=int, default=10)
    p.add_argument("--still", help="the street from this prepared scene, fitted to the console, in place of the cook's own")
    a = p.parse_args()
    import field
    import hud
    import textures
    import tracing
    import world

    began = time.monotonic()
    sources()
    pack = sp.Pack()
    textures.surfaces(pack)
    a.out.mkdir(parents=True, exist_ok=True)
    subprocess.run(["node", "--no-warnings", "ps3/cook/ground.mjs", str(a.out)], cwd=ROOT, check=True)
    textures.curve(pack, a.out)
    textures.gloss(pack)
    textures.weather(pack)
    textures.sky(pack)
    hud.build(pack, a.out)
    materials = street(pack)
    if a.still:
        import still

        still.build(pack, materials, a.still, a.workers)
    else:
        world.build(pack, materials, a.workers)
    loose(pack, moving(pack, a.out))
    dome(pack)
    field.build(a.out, a.workers)
    sizes = pack.write(a.out / "scene.pak")
    # A prepared scene is as rough at twice the distance or more as the cook's own (tracing.py).
    tracing.build(a.out, 7, 280_000) if a.still else tracing.build(a.out)
    print({k: round(v / 1048576, 2) for k, v in sizes.items()}, "MiB in", round(time.monotonic() - began), "s")


if __name__ == "__main__":
    main()
