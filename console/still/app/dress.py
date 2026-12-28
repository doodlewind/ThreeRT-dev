"""What a prepared scene looks like at the moments that its app declared (declare.ts writes app.json): the default for every
console. A vertex has a colour of the display for each moment, worked out here with what the browser's `StillMaterial`
does for each picture: the surface's own colour, the light of the sky, the sun and the lamps, what it sends out, and the
film. materials.ts draws them.

    python console/still/app/dress.py pack <share> <app.json> <layouts.json> <out> [bytes of a portion] [what look found]
        also writes the files of the script (player.ts), sky.bin, and <surface>.raw for each map: its size, the count of its levels and
        their texels, four bytes each; and what moves, if there is anything (bodies.py)
    python console/still/app/dress.py views <share> <app.json> <views.json> <radians> <half the width at a metre> <height> <triangles> [in the mirror]

A console with a packer of its own takes `Baked` from here (console/ps3/tools/title.py), and one with maps of its own `cook`
(console/vita/tools/still.py).
"""
import json
import struct
import sys
from pathlib import Path

import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]
import bodies  # noqa: E402
import pack  # noqa: E402
import share  # noqa: E402

REPEAT, FULL = 512, 0.5             # materials.ts
MAP = 512                           # pixels of a map's side
CLEAR = 0.5                         # a pane that lets more through than this is as good as not there
FLAT = 0.2                          # surfaces less rough than this show the sky
DARKER = 0.5                        # what water takes from the colour of ground
COARSER = 3                         # how many times larger an error may be in a mirror, as src/look.rs has it for what moves


class Baked(share.Dress):
    def __init__(self, plan, app):
        self.plan, self.app, channels = plan, app, plan["channels"]
        self.worth = self.priced(channels)
        self.up = np.array(app["inside"]).reshape(4, 4).T[:3, 1]
        self.sky = [i for i, c in enumerate(channels) if c["kind"] == "sky"]

    def priced(self, channels):
        """What each channel is worth at each moment, in the colours of light: StillLight.set."""
        plan, hours = self.plan, [s["at"] for s in self.plan["suns"]]
        worth = np.zeros((len(self.app["moments"]), len(channels), 3))
        for k, now in enumerate(self.app["moments"]):
            path = np.interp(now["at"], hours, np.arange(len(hours))) if hours else 0
            for c, channel in enumerate(channels):
                kind, of = channel["kind"], channel["of"]
                if kind == "sky":
                    worth[k, c] = now["sky"][plan["sky"][of]]
                elif kind in ("sun", "sun-sent"):
                    worth[k, c] = np.array(now["sun"]) * max(0, 1 - abs(path - of))
                elif kind in ("lamps", "lamps-sent"):
                    worth[k, c] = now["lamps"][plan["groups"][of]]
        return worth

    def lit(self, k, light, channels=None):
        """What a white surface sends back at a moment, for its shares of all channels: StillLight and `price` of
        packages/three/src/prepare/still-light.ts. Light that a surface has sent on has the colour of those."""
        worth, sent = self.worth[k] if channels is None else self.priced(channels)[k], self.plan.get("sent")
        channels = self.plan["channels"] if channels is None else channels
        if not sent:
            return light @ worth
        colour, kinds = np.array(sent["colour"]), np.array([c["kind"] for c in channels])
        sky, on = kinds == "sky", np.char.endswith(kinds, "-sent")
        by = np.clip(sent["sky"][0] - light[:, sky].sum(1) * sent["sky"][1], 0, 1)[:, None]
        return light[:, ~sky] @ (worth * np.where(on[:, None], colour, 1))[~sky] + light[:, sky] @ worth[sky] * (1 + (colour - 1) * by)

    def film(self, light):
        film = self.app["film"]
        a, b, c, d, less = film["curve"]
        x = np.asarray(light) @ np.array(film["into"]).reshape(3, 3).T
        y = np.maximum((x * (a * x + b) - less) / (x * (c * x + d) + 1), 0)
        return (y @ np.array(film["out"]).reshape(3, 3).T).clip(0, 1)

    def texels(self, key, size):
        return texels(self.app, key, size)

    def solid(self, surface):
        return surface["look"]["opacity"] >= CLEAR

    def wets(self, surface):
        """How much of the moments' wetness it takes."""
        return self.app["wets"].get(surface["key"], 0) if any(m["wetness"] for m in self.app["moments"]) else 0

    def program(self, surface):
        wet = self.wets(surface) > 0
        if surface["key"] in self.app["maps"]:
            return "mappedwet" if wet else "mapped"
        if wet:
            return "wet"
        return "gloss" if surface["look"]["roughness"] < FLAT else "plain"

    def material(self, surface):
        if not self.solid(surface):
            return None
        program = self.program(surface)
        return f"{program}:{surface['key']}" if program.startswith("mapped") else program

    def columns(self, surface, v, lamps=()):
        look, metal = surface["look"], surface["look"]["metalness"]
        own, open_ = v["color"] * look["color"], (v["light"][:, self.sky].sum(1) * 1.7).clip(0, 1)
        out, program = {}, self.program(surface)
        # Rain gets to what is open to the sky and faces it.
        soaks = self.wets(surface)
        takes = soaks * smooth(0.25, 0.6, open_) * smooth(0.6, 0.9, v["normal"] @ self.up) if soaks else None
        for k, now in enumerate(self.app["moments"]):
            light = self.lit(k, v["light"])
            # Metal has no colour of its own but what it mirrors: less than half of what falls on it.
            seen = own * light * (1 - metal + 0.42 * metal) + own * look["emissive"] * (look["intensity"] * now["glow"][surface["key"]])
            wet = open_
            if soaks:
                wet = takes * now["wetness"]
                seen = seen * (1 - DARKER * wet)[:, None]
            out[f"moment{k}"] = np.column_stack([self.film(seen * now["exposure"]), wet])
        if program == "gloss":
            out["facing"] = np.column_stack([v["normal"] * 0.5 + 0.5, np.zeros(len(own))])
        if program.startswith("mapped"):
            # A map repeats, so a block may count from any of its corners.
            uv = v["uv"] - np.rint((v["uv"].min(0) + v["uv"].max(0)) / 2)
            # One that has it more often than there are steps for is so large that nobody sees more than its mean.
            out["uv"] = np.rint(uv * min(REPEAT, 32000 / max(abs(uv).max(), 1e-6)))
        return out


def smooth(low, high, x):
    t = ((x - low) / (high - low)).clip(0, 1)
    return t * t * (3 - 2 * t)


def pools(size):
    """Where water stands on ground, for POOL metres of it that repeat (materials.ts): in red how deep, spread evenly from none
    to all, in green and blue the slopes of a film that is not smooth."""
    chance = np.random.default_rng(7)
    way = np.fft.fftfreq(size, 1 / size)
    far = np.hypot(*np.meshgrid(way, way))

    def noise(low, high, fall):
        some = np.fft.fft2(chance.normal(size=(size, size))) * np.where((far >= low) & (far <= high), far.clip(1) ** -fall, 0)
        return np.fft.ifft2(some).real

    deep = np.argsort(np.argsort(noise(2, 40, 1.8).ravel())).reshape(size, size) / size**2
    slopes = [n / n.std() * 0.18 + 0.5 for n in (noise(30, 160, 0.5), noise(30, 160, 0.5))]
    return np.rint(np.dstack([deep, *slopes]).clip(0, 1) * 255).astype("u1")


def pictures(app, materials):
    """By name, what the programs of these materials sample: maps, and the pools where something gets wet."""
    maps = sorted({m.partition(":")[2] for m in materials} - {""})
    out = {key: picture(app, key, MAP) for key in maps}
    return {**out, "pools": pools(MAP)} if any(m.partition(":")[0].endswith("wet") for m in materials) else out


def texels(app, key, size):
    """The map of a surface, [size, size, 3]: what its own colour is multiplied by. The first row is where v is 0."""
    from PIL import Image

    given = app["maps"][key]
    s = np.asarray(Image.open(given["file"]).convert("RGB").resize((size, size), Image.Resampling.LANCZOS), "f4") / 255
    light = np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4) * given["scale"]
    # That is the lowest row of a picture, or with three's `flipY` off the highest.
    return light[:: -1 if given.get("flipY", True) else 1]


def picture(app, key, size):
    """The same as its program takes it, in bytes: how much more or less than the surface's own colour the display shows."""
    return np.rint((texels(app, key, size) ** (1 / 2.2) * FULL).clip(0, 1) * 255).astype("u1")


def dome(app):
    """The sky around the eye: places over 32000, the colours of all moments [n, moments, 3], and triangles seen from inside.
    In the coordinates of the file."""
    rings, spokes = np.deg2rad(app["dome"]["rings"]), app["dome"]["spokes"]
    a = np.arange(spokes) * 2 * np.pi / spokes
    e, a = np.meshgrid(rings, a, indexing="ij")
    p = np.stack([np.cos(a) * np.cos(e), np.sin(e), np.sin(a) * np.cos(e)], -1).reshape(-1, 3)
    inside = np.array(app["inside"]).reshape(4, 4).T[:3, :3]
    i, j = np.mgrid[: len(rings) - 1, :spokes].reshape(2, -1)
    at, on = i * spokes + j, i * spokes + (j + 1) % spokes
    t = np.concatenate([np.stack([at, at + spokes, on], 1), np.stack([on, at + spokes, on + spokes], 1)])
    return np.rint(p @ inside.T * 32000), np.array(app["dome"]["colours"]).reshape(len(p), -1, 3), t


def levels(image):
    """It and its halves, down to 4 pixels."""
    out = [np.dstack([image, np.full(image.shape[:2], 255, "u1")])]
    while len(out[-1]) > 4:
        n = len(out[-1]) // 2
        out.append(np.rint(out[-1].reshape(n, 2, n, 2, 4).mean((1, 3), dtype="f4")).astype("u1"))
    return out


def dxt1(image):
    from io import BytesIO

    from PIL import Image

    f = BytesIO()
    Image.fromarray(image[..., :3]).save(f, format="DDS", pixel_format="DXT1")
    return f.getvalue()[128:]


def ground(scene):
    """How high the ground of each square is in the world [deep, wide], and -1e6 where nobody can stand."""
    sight = scene.plan["sight"]
    table, high = scene.array(sight["table"]).astype("i8"), scene.array(sight["ground"])
    return np.where(table > 0, high[table - 1], np.float32(-1e6)).reshape(sight["size"][::-1])


def place(app, scene, order):
    """place.bin, for player.ts: numbers in the machine's order."""
    sight, now = scene.plan["sight"], app["moments"]
    head = [len(now), np.log2(np.e) / app["reach"], app["band"], sight["square"], *sight["from"], *sight["size"]]
    inside = np.array(app["inside"]).reshape(4, 4)[:, :3]
    return bodies.numbers(order, head, inside, [m["at"] for m in now], *([m[name] for m in now] for name in ("haze", "zenith", "horizon", "wetness", "rain")), ground(scene))


def route(app, scene, order):
    """route.bin, for route.ts: what the app declared of the walk that it has if it brings no script."""
    of, records, lines = {b["name"]: (n, b) for n, b in enumerate(scene.plan.get("bodies", []))}, [], []
    for m in app["movers"]:
        if m["body"] not in of:
            raise SystemExit(f"no body {m['body']} in the scene: {', '.join(of) or 'it has none'}")
        number, body = of[m["body"]]
        records += [number, body["seconds"] if body["poses"] > 1 else 0, m["count"], m["speed"], m["step"], len(m["route"]), m["open"]]
        lines += m["route"]
    now = app["moments"]
    head = [len(app["route"]), app["step"], app["speed"], app["ahead"], app["lift"], app["fov"], *app["hours"], now[0]["at"], now[-1]["at"], len(app["movers"])]
    return bodies.numbers(order, head, app["route"], records, lines)


def script(out, scene, baked, models, order="<"):
    """All files of player.ts, for a machine with its numbers in this order."""
    (out / "place.bin").write_bytes(place(baked.app, scene, order))
    (out / "route.bin").write_bytes(route(baked.app, scene, order))
    bodies.script(out, scene, baked, models, order)


def around(app, layout):
    """sky.bin: how many vertices there are, the bytes of one, how many indices; then both, as pack.py writes them."""
    places, colours, triangles = dome(app)
    columns = {f"moment{k}": np.column_stack([colours[:, k], np.zeros(len(places))]) for k in range(colours.shape[1])}
    raw = pack.vertices(layout, {**columns, "position": places}, len(places))
    return struct.pack("<3I", len(raw), raw.shape[1], triangles.size) + raw.tobytes() + triangles.astype("<u2").tobytes()


def cook(out, scene, baked, layout, portion=None, shown=None, squeeze=lambda level: level.tobytes(), ending="raw"):
    """All files of a scene for console/still. `squeeze` turns a level of a map into what the console samples."""
    # A portion has room for a block and its triangles.
    limits = share.Limits(vertices=min(32768, (portion or 1 << 20) // 32), levels=portion is not None)
    told = pack.write(out, scene, baked, layout, limits, shown, whole=portion is None, portion=portion)
    beside = Path(out).parent
    (beside / "sky.bin").write_bytes(around(baked.app, layout["plain"]))
    models = bodies.bodies(scene, baked, layout)
    bodies.write(beside / "bodies.bin", models)
    script(beside, scene, baked, models)
    for key, image in pictures(baked.app, [*told["materials"], *(mesh.material for m in models for mesh in m.meshes)]).items():
        made = levels(image)
        (beside / f"{key}.{ending}").write_bytes(struct.pack("<3I", MAP, MAP, len(made)) + b"".join(squeeze(l) for l in made))
    return told


if __name__ == "__main__":
    task, name, declared, *rest = sys.argv[1:]
    scene, app = share.Scene(name), json.loads(Path(declared).read_text())
    baked = Baked(scene.plan, app)
    if task == "views":
        out, radians, *numbers = rest
        without = [i for i, s in enumerate(scene.plan["surfaces"]) if baked.material(s) is None]
        views = [{"name": "all", "budget": int(numbers[2]), "without": without}]
        wet = [i for i, s in enumerate(scene.plan["surfaces"]) if baked.wets(s)]
        if wet:
            # What wet ground mirrors, for a smaller picture that nobody sees clearly. It does not mirror itself. All of a frame
            # has one budget: with that picture, and with ground whose pixels cost more, less is left for the view.
            most = int(numbers[2])
            mirror = int(numbers[3]) if numbers[3:] else most // 6
            views += [{"name": "wet", "budget": most - 2 * mirror, "without": without},
                      {"name": "mirror", "budget": mirror, "without": sorted({*without, *wet}), "mirror": True, "radians": COARSER * float(radians)}]
        Path(out).write_text(json.dumps({"radians": float(radians), "tan": [float(v) for v in numbers[:2]], "views": views}))
    elif task == "pack":
        layout, out, *more = rest
        portion, shown = int(more[0]) if more else None, share.Shown(more[1], scene) if more[1:] else None
        cook(out, scene, baked, json.loads(Path(layout).read_text()), portion, shown)
