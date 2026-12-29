"""What a prepared scene looks like in the light that its app declared (declare.ts writes app.json): the default for every
console. For an app with moments a vertex has a colour of the display for each, worked out here with what the browser's
`StillMaterial` does for each picture: the surface's own colour, the light of the sky, the sun and the lamps, what it sends
out, and the film. For one whose lights change apart from each other it has its own colour and how much it gets of each, and
the GPU does the rest. materials.ts draws them.

    python console/still/app/dress.py pack <share> <app.json> <layouts.json> <out> [bytes of a portion] [what look found]
        also writes the files of the script (player.ts), sky.bin, and <name>.raw for each map: its size, the count of its levels and
        their texels, four bytes each; and what moves, if there is anything (bodies.py)
    python console/still/app/dress.py views <share> <app.json> <views.json> <radians> <half the width at a metre> <height> <triangles> [in the mirror [and with ground that mirrors]] [behind=share]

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
import lights  # noqa: E402
import pack  # noqa: E402
import share  # noqa: E402

REPEAT, FULL = 512, 0.5             # materials.ts
MAP = 512                           # pixels of a map's side
CLEAR = 0.5                         # a pane that lets more through than this is as good as not there
FLAT = 0.2                          # surfaces less rough than this show the sky
DARKER = 0.5                        # what water takes from the colour of ground: materials.ts
LUMA = np.array([0.2126, 0.7152, 0.0722])
SHINES = 2                          # what sends out light may be so many times as bright as anything that its lamps light
COARSER = 3                         # how many times larger an error may be in a mirror, as src/look.rs has it for what moves


class Baked(share.Dress):
    def __init__(self, plan, app):
        self.plan, self.app, channels = plan, app, plan["channels"]
        self.means = {}
        # Whether the console has programs for the relief of maps, and then what those have to know of a surface.
        self.reliefs, self.lies = False, {}
        # The moments that a vertex knows its look at, or the lights that it has a share of.
        self.moments, self.lights = app.get("moments", []), app.get("lights", [])
        self.worth = self.priced(channels)
        self.up, self.south = np.array(app["inside"]).reshape(4, 4).T[:3, 1:3].T
        self.sky = [i for i, c in enumerate(channels) if c["kind"] == "sky"]
        # Channels by the light they are a share of, straight and sent on by something else, and the most of each that there is.
        self.of = {of: [i for i, c in enumerate(channels) if (lights.value(plan, app, c), lights.sun(c)) == of] for of in ((l["of"], l.get("sun")) for l in self.lights)}
        shine = {l["of"] for l in self.lights for s in plan["surfaces"] if l["of"] == self.shines(s)}
        self.full = np.array([sum(channels[i]["full"] for i in some) * (SHINES if of in shine else 1) or 1 for (of, _), some in self.of.items()])

    def shines(self, surface):
        """The light that what it sends out goes with, if it sends any."""
        look = surface["look"]
        if look["opacity"] < 1 or look["intensity"] * max(look["emissive"]) <= 0:
            return None
        return lights.group(self.app, surface.get("lamps"))

    def sent(self, surface, colour):
        """What it sends out by itself, as three.js has it: `emissive` whatever its `color` is, in the colours of its corners.
        If its picture is one of that, with the mean of it like all that a vertex has."""
        look = surface["look"]
        return np.array(look["emissive"]) * look["intensity"] * (np.broadcast_to(self.mean(surface["key"]), colour.shape) if look.get("sends") else colour)

    def priced(self, channels):
        """What each channel is worth at each moment, in the colours of light: StillLight.set."""
        plan, hours = self.plan, [s["at"] for s in self.plan["suns"]]
        worth = np.zeros((len(self.moments), len(channels), 3))
        for k, now in enumerate(self.moments):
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

    def hue(self, light):
        """What colour each channel's light has at a vertex, [n, channels, 3], or [1, channels, 3]: that of the surfaces it
        came by, once one has sent it on. StillLight and `price` of packages/three/src/prepare/still-light.ts."""
        sent, kinds = self.plan.get("sent"), np.array([c["kind"] for c in self.plan["channels"]])
        if not sent:
            return np.ones((1, len(kinds), 3))
        colour, sky = np.array(sent["colour"]), kinds == "sky"
        by = np.clip(sent["sky"][0] - light[:, sky].sum(1) * sent["sky"][1], 0, 1)[:, None]
        return 1 + (colour - 1) * np.where(sky, by, np.char.endswith(kinds, "-sent"))[..., None]

    def lit(self, k, light):
        """What a white surface sends back at a moment, for its shares of all channels."""
        return (light[..., None] * self.hue(light) * self.worth[k]).sum(1)

    def shared(self, surface, v, own):
        """The root of its own colour, with one of the three as large as it can be; for each light the root of its share of the most
        there is, times how much was taken from that colour; and the root of that alone."""
        light, hue = v["light"], self.hue(v["light"])
        # Light has one share for all colours, so what it takes on of those of others goes to the surface's own.
        part = np.stack([light[:, some].sum(1) for some in self.of.values()], 1)
        own = own * (light[..., None] * hue).sum(1) / light.sum(1, keepdims=True).clip(1e-9) if hue.shape[0] > 1 else own
        shine, grey = self.shines(surface), 1
        if shine is not None:
            # In the light of the lamps it goes with, it has the colour of what it sends out. By day it has some of that too.
            k, full = next(i for i, (of, _) in enumerate(self.of) if of == shine), lights.lamp(self.app, shine)
            sent = self.sent(surface, v["color"]) / full
            whole, bright = own * part[:, k:k + 1] + sent, (sent @ LUMA)[:, None]
            colour = own / (own @ LUMA)[:, None].clip(1e-6)
            colour += (whole / (whole @ LUMA)[:, None].clip(1e-6) - colour) * (bright / (bright + (own @ LUMA)[:, None] + 1e-6))
            grey = (own @ LUMA)[:, None]
            part, own = part * grey, colour
            part[:, k] = whole @ LUMA
        most = own.max(1, keepdims=True).clip(1e-6)
        return np.sqrt(own / most), np.sqrt((part * most / self.full).clip(0, 1)), np.sqrt((most * grey).clip(0, 1))

    def film(self, light):
        # `filmed` in packages/three/src/prepare/film.ts.
        light, film = np.asarray(light), {key: np.array(value) for key, value in self.app["film"].items()}
        x = light + (light @ film["grey"])[..., None]
        y = (x - film["less"]) / np.sqrt(x * (x + film["a"]) + film["b"])
        return (y * film["much"] - (y @ film["off"])[..., None]).clip(0, 1)

    def texels(self, key, size):
        return texels(self.app, key, size)

    def mean(self, key):
        """What a vertex has of the map of its surface: `mean`. 1 for one without a map."""
        if key not in self.means:
            self.means[key] = mean(self.texels(key, MAP)) if key in self.app["maps"] else np.ones(3)
        return self.means[key]

    def solid(self, surface):
        return surface["look"]["opacity"] >= CLEAR

    def wets(self, surface):
        """How much of the moments' wetness it takes."""
        return self.app["wets"].get(surface["key"], 0) if self.lights or any(m["wetness"] for m in self.moments) else 0

    def program(self, surface):
        wet = self.wets(surface) > 0
        if surface["key"] in self.app.get("waters", []):
            return "water"
        if surface["key"] in self.app["maps"]:
            carved = self.reliefs and self.app["maps"][surface["key"]].get("relief")
            return ("carvedwet" if wet else "carved") if carved else "mappedwet" if wet else "mapped"
        if wet:
            return "wet"
        return "gloss" if surface["look"]["roughness"] < FLAT else "plain"

    def material(self, surface):
        if not self.solid(surface):
            return None
        program = self.program(surface)
        return f"{program}:{self.app['maps'][surface['key']]['name']}" if program.startswith(MAPPED) else program

    def corners(self, surface, v, t):
        """Where a map has a relief, each corner is told which way that lies: how far `u` is turned from what is level there, and
        whether `v` goes the other way round. Its ground has that once, from the south, for what soaks has no byte to spare."""
        if not self.program(surface).startswith("carved") or not len(t):
            return v, t
        p, uv, n = v["position"][t], v["uv"][t], v["normal"]
        (a, b), ((c, d), (e, f)) = (p[:, k] - p[:, 0] for k in (1, 2)), ((uv[:, k] - uv[:, 0]).T for k in (1, 2))
        # What is large counts for more, however often it has the map.
        side = np.sign(c * f - d * e)[:, None]
        ways = [np.zeros_like(n) for _ in range(2)]
        for way, own in zip(ways, ((a * f[:, None] - b * d[:, None]) * side, (b * c[:, None] - a * e[:, None]) * side)):
            own = own * (np.linalg.norm(np.cross(a, b), axis=1) / np.linalg.norm(own, axis=1).clip(1e-12))[:, None]
            for k in range(3):
                np.add.at(way, t[:, k], own)
        ground = self.wets(surface) > 0
        level = np.cross(self.south if ground else self.up, n)
        turned = np.arctan2((ways[0] * np.cross(n, level)).sum(1), (ways[0] * level).sum(1))
        other = (np.cross(n, ways[0]) * ways[1]).sum(1) < 0
        depth = self.app["maps"][surface["key"]]["relief"]["depth"]
        if ground:
            much = np.linalg.norm(ways[0], axis=1)
            self.lies[surface["first"]] = depth, np.arctan2(np.sin(turned) @ much, np.cos(turned) @ much), -1 if other @ much > much.sum() / 2 else 1, 0
        else:
            self.lies[surface["first"]] = depth, 0, 0, 0
            v = {**v, "turned": (np.rint(turned / (2 * np.pi) * TURNS).astype(int) % TURNS + TURNS * other) / 255}
        return v, t

    def columns(self, surface, v, lamps=()):
        look, metal = surface["look"], surface["look"]["metalness"]
        own, open_ = v["color"] * look["color"], (v["light"][:, self.sky].sum(1) * 1.7).clip(0, 1)
        out, program, much = {}, self.program(surface), np.zeros((len(own), 1))
        if look.get("sends") != "alone":
            own = own * self.mean(surface["key"])
        # Rain gets to what is open to the sky and faces it.
        soaks = self.wets(surface)
        takes = soaks * smooth(0.25, 0.6, open_) * smooth(0.6, 0.9, v["normal"] @ self.up) if soaks else None
        # Metal has no colour of its own but what it mirrors: less than half of what falls on it.
        dull = 1 - metal + 0.42 * metal
        if self.lights:
            tint, shares, much = self.shared(surface, v, own * dull)
            out = {"tint": np.column_stack([tint, takes if soaks else v.get("turned", open_)]), **split(shares)}
        for k, now in enumerate(self.moments):
            light = self.lit(k, v["light"])
            seen = own * light * dull + self.sent(surface, v["color"]) * now["glow"][surface["key"]]
            wet = open_
            if soaks:
                wet = takes * now["wetness"]
                seen = seen * (1 - DARKER * wet)[:, None]
            out[f"moment{k}"] = np.column_stack([self.film(seen * now["exposure"]), wet])
        # For panes, and for a console that has the sun in every pixel: that needs to know what of a share is the surface's.
        out["facing"] = np.column_stack([v["normal"] * 0.5 + 0.5, much])
        if program.startswith(MAPPED):
            # A map repeats, so a block may count from any of its corners.
            uv = v["uv"] - np.rint((v["uv"].min(0) + v["uv"].max(0)) / 2)
            # One that has it more often than there are steps for is so large that nobody sees more than its mean.
            out["uv"] = np.rint(uv * min(REPEAT, 32000 / max(abs(uv).max(), 1e-6)))
        return out


def split(shares):
    """Those of all lights in the attributes that a vertex has for them: `shared` in materials.ts."""
    n = shares.shape[1]
    words = max(1, -(-(n - 2) // 4))
    ends = [*range(0, 4 * words, 4), *([4 * words] if n > 4 * words else [])]
    size = lambda at: 4 if at < 4 * words else 2
    return {f"share{k}": np.pad(shares[:, at:at + size(at)], ((0, 0), (0, max(0, at + size(at) - n)))) for k, at in enumerate(ends)}


def smooth(low, high, x):
    t = ((x - low) / (high - low)).clip(0, 1)
    return t * t * (3 - 2 * t)


# What goes over a surface many metres wide, or is taken as a slope: the blocks of a compressed picture would show.
SMOOTH = {"pools", "clouds"}
# Programs with a picture on the surface. Those that are `carved` have its relief too.
MAPPED = ("mapped", "carved")
# Steps of a turn, in half a byte's worth: the other half goes round the other way.
TURNS = 128
# With the count of levels in the file of such a picture.
PLAIN = 1 << 16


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


def pictures(app, materials, size=MAP):
    """By name, what the programs of these materials sample: maps, `size` to a side, and the pools where something gets wet. And what
    the sky samples, under `sky`."""
    of, programs = {given["name"]: key for key, given in app["maps"].items()}, {m.partition(":")[0] for m in materials}
    out = {name: picture(app, of[name], size) for name in sorted({m.partition(":")[2] for m in materials} - {""})}
    for key, given in app["maps"].items():
        if any(m.startswith("carved") and m.endswith(":" + given["name"]) for m in materials):
            out["relief:" + given["name"]] = relief(given, size // 2)
    if programs & {"wet", "mappedwet", "carvedwet", "water"}:
        out["pools"] = pools(MAP)
    if "sky" in programs and "clouds" in app:
        out["clouds"] = clouds(app)
    return out


def clouds(app):
    """The picture of the sky as its program takes it: roots of light, as shares of the most there is (`clouded` in declare.ts)."""
    size = app["clouds"]["size"]
    light = np.fromfile(app["clouds"]["file"], "f4").reshape(size, size, 3)
    return np.rint(np.sqrt((light / app["light"]["clouds"]).clip(0, 1)) * 255).astype("u1")


def texels(app, key, size):
    """The map of a surface, [size, size, 3]: what its own colour is multiplied by. The first row is where v is 0."""
    from PIL import Image

    given = app["maps"][key]
    s = np.asarray(Image.open(given["file"]).convert("RGB").resize((size, size), Image.Resampling.LANCZOS), "f4") / 255
    light = np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4) * given["scale"]
    # That is the lowest row of a picture, or with three's `flipY` off the highest.
    return light[:: -1 if given.get("flipY", True) else 1]


def relief(given, size):
    """The normal map of a surface as its program takes it, in bytes. Its rows go as those of `texels`."""
    from PIL import Image

    n = np.asarray(Image.open(given["relief"]["file"]).convert("RGB").resize((size, size), Image.Resampling.LANCZOS), "u1")
    return n[:: -1 if given.get("flipY", True) else 1]


def mean(some):
    """What of a map goes to its surface's own colour: the light of a vertex goes onto the film with that, and film makes less of
    what is bright. All of its mean, or more where a map is mostly dark: the rest has to fit into its bytes."""
    return np.maximum(some.mean((0, 1)), np.percentile(some, 99.9, (0, 1)) * FULL**2.2).clip(1e-3)


def picture(app, key, size):
    """The rest of it as its program takes it, in bytes: how much more or less than a vertex says the display shows."""
    return np.rint(((texels(app, key, size) / mean(texels(app, key, MAP))) ** (1 / 2.2) * FULL).clip(0, 1) * 255).astype("u1")


def dome(app):
    """The sky around the eye as a vertex of `plain` has it, with places over 32000, and triangles seen from inside. In the
    coordinates of the file."""
    rings, spokes = np.deg2rad(app["dome"]["rings"]), app["dome"]["spokes"]
    a = np.arange(spokes) * 2 * np.pi / spokes
    e, a = np.meshgrid(rings, a, indexing="ij")
    p = np.stack([np.cos(a) * np.cos(e), np.sin(e), np.sin(a) * np.cos(e)], -1).reshape(-1, 3)
    inside = np.array(app["inside"]).reshape(4, 4).T[:3, :3]
    i, j = np.mgrid[: len(rings) - 1, :spokes].reshape(2, -1)
    at, on = i * spokes + j, i * spokes + (j + 1) % spokes
    t = np.stack([at, at + spokes, on, on, at + spokes, on + spokes], 1)
    # What is close together comes one after the other: a renderer has another program for where the sun is (../src/dome.rs).
    t = t[np.lexsort([j, i, j // 6, i // 3])].reshape(-1, 3)
    seen = np.array(app["dome"]["colours"]).reshape(len(p), len(app["dome"]["colours"][0][0]), -1)
    if "lights" in app:
        # Its own parts in the place of the first lights, as shares of the most that each has anywhere.
        parts = np.sqrt(seen[..., 0] / bright(app))
        look = {**split(np.zeros((len(p), len(app["lights"])))), "tint": np.ones((len(p), 4)), "share0": np.pad(parts, ((0, 0), (0, 4 - parts.shape[1])))}
    else:
        look = {f"moment{k}": np.column_stack([seen[:, k], np.zeros(len(p))]) for k in range(seen.shape[1])}
    if "clouds" in app:
        # `heavenly` in declare.ts.
        look["uv"] = np.rint((0.5 + (0.5 - 1 / app["clouds"]["size"]) * p[:, ::2] / (1 + abs(p[:, 1:2]))) * 32000)
    return {**look, "position": np.rint(p @ inside.T * 32000)}, t


def bright(app):
    """The most that each part of the sky has in any direction."""
    colours = np.array(app["dome"]["colours"])
    return colours.reshape(-1, colours.shape[-1]).max(0).clip(1e-6)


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
    """The ground that somebody can stand on, as `ground` of packages/three/src/prepare/file.ts, and its array [deep, wide]. If
    the app has not said how finely it wants that, a place in the middle of each square that a camera can be in."""
    if "ground" in scene.plan:
        given = scene.plan["ground"]
        return given, scene.array(given["data"]).reshape(given["size"][::-1])
    sight = scene.plan["sight"]
    table, high = scene.array(sight["table"]).astype("i8"), scene.array(sight["ground"]).astype("f8")
    low, square = high.min(), sight["square"]
    unit = max(1e-4, (high.max() - low) / 32766)
    data = np.where(table > 0, 1 + 2 * (1 + np.rint((high[table - 1] - low) / unit)), 0).astype("<u2").reshape(sight["size"][::-1])
    return dict(step=square, size=sight["size"], low=float(low), unit=float(unit), **{"from": [v + square / 2 for v in sight["from"]]}), data


def place(app, of, order):
    """place.bin, for player.ts: numbers in the machine's order."""
    return bodies.numbers(order, [of["step"], *of["from"], *of["size"], of["low"], of["unit"]], np.array(app["inside"]).reshape(4, 4)[:, :3])


def light(baked, scene, order):
    """light.bin, for player.ts: what it takes to work out what everything is worth in a picture. `values` are the parts of the
    sky, the groups of lamps and the sun."""
    app, plan, now, air = baked.app, scene.plan, baked.moments, lights.airs(scene.plan, baked.app)
    sky, lamps, inverse = app["values"]["sky"], app["values"]["lamps"], lambda of: 1 / lights.lamp(app, of).max()
    switches = [(of, inverse(of)) for of in (lights.group(app, name) for name in app.get("switches", []))]
    head = [len(now), len(sky), len(lamps), len(plan["suns"]), len(baked.lights), len(air), len(switches), app["band"], app["light"].get("squared", False), np.log2(np.e) / app.get("reach", 1), app["light"].get("sun", {}).get("glare", 1)]
    known, glow = lambda of, sun, colour: [of, -1 if sun is None else sun, *colour], app.get("glows", {})
    if now:
        # What it is worth has the opening of the eye in it already.
        values = [[*(np.array([*(m["sky"][s] for s in sky), *(m["lamps"][l] for l in lamps), m["sun"]]) * m["exposure"]).ravel(), *(v for name in ("haze", "zenith", "horizon") for v in m[name]), m["wetness"], m["rain"]] for m in now]
        more = [[m["at"] for m in now], values]
    else:
        like = app.get("adapts")
        more = [[known(of, sun, [full] * 3) for (of, sun), full in zip(baked.of, baked.full)], np.column_stack([bright(app), app["ends"]]),
                [*np.log2([like["middleGrey"], like["minimum"], like["maximum"]]), like["brighten"], like["dim"]] if like else [0] * 5]
    return bodies.numbers(order, head, [[s["at"], *s["towards"]] for s in plan["suns"]], [known(*a) for a in air], switches, [glow.get(name, 0) for name in ("strength", "radius", "threshold")], *more)


def route(app, scene, order):
    """route.bin, for route.ts: what the app declared of the walk that it has if it brings no script."""
    walk, of, records, lines = app["walk"], {b["name"]: (n, b) for n, b in enumerate(scene.plan.get("bodies", []))}, [], []
    for m in walk["movers"]:
        if m["body"] not in of:
            raise SystemExit(f"no body {m['body']} in the scene: {', '.join(of) or 'it has none'}")
        number, body = of[m["body"]]
        records += [number, body["seconds"] if body["poses"] > 1 else 0, m["count"], m["speed"], m["step"], len(m["route"]), m["open"]]
        lines += m["route"]
    now = app["moments"]
    head = [len(walk["route"]), *(walk[name] for name in ("step", "speed", "ahead", "lift", "fov")), *walk["hours"], now[0]["at"], now[-1]["at"], len(walk["movers"])]
    return bodies.numbers(order, head, walk["route"], records, lines)


def script(out, scene, baked, models, order="<"):
    """All files of player.ts, for a machine with its numbers in this order."""
    of, data = ground(scene)
    (out / "place.bin").write_bytes(place(baked.app, of, order))
    (out / "ground.bin").write_bytes(data.astype(order + "u2").tobytes())
    (out / "light.bin").write_bytes(light(baked, scene, order))
    if "walk" in baked.app:
        (out / "route.bin").write_bytes(route(baked.app, scene, order))
    if "quality" in baked.app:
        (out / "quality.json").write_text(json.dumps(baked.app["quality"]))
    bodies.script(out, scene, baked, models, order)


def around(app, layout):
    """sky.bin: how many vertices there are, the bytes of one, how many indices; then both, as pack.py writes them."""
    columns, triangles = dome(app)
    raw = pack.vertices(layout, columns, len(columns["position"]))
    return struct.pack("<3I", len(raw), raw.shape[1], triangles.size) + raw.tobytes() + triangles.astype("<u2").tobytes()


def cook(out, scene, baked, layout, portion=None, shown=None, squeeze=lambda level: level.tobytes(), ending="raw"):
    """All files of a scene for console/still. `squeeze` turns a level of a map into what the console samples; those of SMOOTH stay
    bytes of red, green, blue and one more."""
    # A portion has room for a block and its triangles.
    limits = share.Limits(vertices=min(32768, (portion or 1 << 20) // 32), levels=portion is not None)
    told = pack.write(out, scene, baked, layout, limits, shown, whole=portion is None, portion=portion)
    beside = Path(out).parent
    (beside / "sky.bin").write_bytes(around(baked.app, layout["sky"]))
    models = bodies.bodies(scene, baked, layout)
    bodies.write(beside / "bodies.bin", models)
    script(beside, scene, baked, models)
    for key, image in pictures(baked.app, [*told["materials"], "sky", *(mesh.material for m in models for mesh in m.meshes)]).items():
        plain(beside / f"{key}.{ending}", image, *([] if key in SMOOTH else [squeeze, 0]))
    return told


def plain(path, image, how=np.ndarray.tobytes, kind=PLAIN):
    """A picture and its halves as a file: width, height, how many levels, and then those."""
    made = levels(image)
    Path(path).write_bytes(struct.pack("<3I", len(image), len(image), len(made) | kind) + b"".join(how(l) for l in made))


if __name__ == "__main__":
    task, name, declared, *rest = sys.argv[1:]
    scene, app = share.Scene(name), json.loads(Path(declared).read_text())
    baked = Baked(scene.plan, app)
    if task == "views":
        # For a GPU that shades what turns out to be behind something: which triangles show less than that share (look/).
        behind = [float(a.partition("=")[2]) for a in rest if a.startswith("behind=")]
        out, radians, *numbers = (a for a in rest if "=" not in a)
        without = [i for i, s in enumerate(scene.plan["surfaces"]) if baked.material(s) is None]
        dry = {i for i, s in enumerate(scene.plan["surfaces"]) if baked.program(s) == "water"}
        views = [{"name": "all", "budget": int(numbers[2]), "without": sorted({*without, *dry})}]
        wet = [i for i, s in enumerate(scene.plan["surfaces"]) if baked.wets(s)]
        if wet:
            # What wet ground mirrors, for a smaller picture that nobody sees clearly. It does not mirror itself. All of a frame
            # has one budget: with that picture, and with ground whose pixels cost more, less is left for the view.
            most, mirror, view = map(int, [*numbers[2:], *[int(numbers[2]) // 6, int(numbers[2]) * 2 // 3][len(numbers) - 3:]])
            views += [{"name": "wet", "budget": view, "without": without},
                      {"name": "mirror", "budget": mirror, "without": sorted({*without, *wet}), "mirror": True, "radians": COARSER * float(radians)}]
        Path(out).write_text(json.dumps({"radians": float(radians), "tan": [float(v) for v in numbers[:2]], **({"behind": behind[0]} if behind else {}), "views": views}))
    elif task == "pack":
        layout, out, *more = rest
        portion, shown = int(more[0]) if more else None, share.Shown(more[1], scene) if more[1:] else None
        cook(out, scene, baked, json.loads(Path(layout).read_text()), portion, shown)
