# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "meshoptimizer==0.2.30a0"]
# ///
"""What only Edinburgh knows of its prepared street, for materials that take their light from the vertices: which material
draws which surface, and the attributes of `street` in threert-vc4's scenes/edinburgh/materials.ts. The PlayStation Vita
and the CardputerZero read the same ones.

    uv run --script still/street.py views <share of the prepared street> <views.json> ...
    uv run --script still/street.py pack <share of the prepared street> <layout.json> <out> ...

All names of prepared files are without their endings.
"""
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "still"))
import pack  # noqa: E402
import share  # noqa: E402

SUN, LAMP, GLOW = 4, 16, 8          # full scales. The first is the program's: it sends that much more sun
WARM = np.array([1, 0.691, 0.417]) / np.pi      # the lamps' colour, for an irradiance of one
# The materials know one light of the sky, that on open ground. A band along the horizon sends 1.9 times as much as what is
# above it, at all hours: walls see more of it.
SKY, BAND = 0.96, 1.9
SEEN = 2                            # what shines brighter than this is white on any display
STONES = ("blocks", "roof", "rubble", "plaster", "stone", "kirk")
GROUND = ("road", "flags", "paving", "water")
SLANT = 3.4


def root(x):
    return np.sqrt(np.clip(x, 0, 1))


class Street(share.Dress):
    def __init__(self, plan):
        kinds = [c["kind"] for c in plan["channels"]]
        of = lambda kind, which: [i for i, c in enumerate(plan["channels"]) if c["kind"] == kind and which(c["of"])]
        _, dry, after, _ = hours = [s["at"] for s in plan["suns"]]     # the materials blend between those of the walk
        self.sky = [of("sky", lambda i, n=n: i == n)[0] for n in (0, 1)]
        self.suns = [of("sun", lambda i, h=h: hours[i] == h) + of("sun-sent", lambda i, h=h: hours[i] == h) for h in (dry, after)]
        arcade = plan["groups"].index("arcade")
        # Of the street's circuit, and of the lamps in the arcade that a hand switches.
        self.circuits = [of("lamps", lambda g: g != arcade), of("lamps", lambda g: g == arcade)]
        lamps = np.array(plan["lamps"])
        away = np.linalg.inv(np.array(plan["world"]).reshape(4, 4).T)
        self.at = lamps[:, :3] @ away[:3, :3].T + away[:3, 3]
        self.candela, self.by_hand = lamps[:, 3], lamps[:, 5].astype(int) == arcade
        self.shown = [kinds.index("lamp") + i for i in range(len(lamps))]
        assert [plan["channels"][i]["of"] for i in self.shown] == list(range(len(lamps)))

    def tag(self, surface):
        key, look = surface["key"], surface["look"]
        if not key.startswith(("built ", "extra ")):
            return key.split("/")[0]
        return look.get("map") or "plain"

    def material(self, surface):
        # The panes of shops and lanterns are as good as clear.
        if surface["look"]["opacity"] < 0.5:
            return None
        tag = self.tag(surface)
        return tag if tag in (*STONES, *GROUND, "fronts", "fabric") else "plain"

    def light(self, surface):
        """What it sends out by itself while the lamps are lit."""
        key, look = surface["key"].split("/"), surface["look"]
        # strength and colour of the survey's own lamps
        light = np.array([float(v) for v in key[4].split(",")]) * float(key[3]) if key[0] == "lamp" else np.array(look["emissive"]) * look["intensity"]
        return (light * min(1, SEEN / max(light.max(), 1e-9))).astype("f4")

    def corners(self, surface, v, t):
        """Texture coordinates stay small, for their half floats, and the ground's run the same way everywhere."""
        name, look = self.material(surface), surface["look"]
        v["shine"] = v["color"] * self.light(surface)
        # A map with a colour above one is grey, and the colour its mean's.
        if not (look.get("map") and look["color"][0] > 1):
            v["color"] = v["color"] * np.array(look["color"], "f4")
        if name == "plain":
            v["uv"] = v["uv"] * 0
            v["side"] = np.zeros(len(v["uv"]), bool)
            return v, t
        uv = v["uv"] = v["uv"] * ([1, 1] if name == "fabric" else [1, -1])
        p, n = v["position"], v["normal"][t].sum(1)
        e, d = p[t[:, 1:]] - p[t[:, :1]], uv[t[:, 1:]] - uv[t[:, :1]]
        # Which way u grows, against the axis the lamps' directions count along.
        u = (e[:, 0] * d[:, 1, 1:] - e[:, 1] * d[:, 0, 1:]) * np.sign(d[:, 0, 0] * d[:, 1, 1] - d[:, 0, 1] * d[:, 1, 0])[:, None]
        wall = abs(n[:, 2]) < 0.7 * np.linalg.norm(n, axis=1)
        side = np.where(wall, u[:, 1] * n[:, 0] - u[:, 0] * n[:, 1], u[:, 0]) < 0
        shift = np.rint(uv[t].mean(1) / 2).astype("i8") * 2
        # A corner is another one for each of these.
        code = ((shift[:, 0] + (1 << 15)) << 17 | (shift[:, 1] + (1 << 15)) << 1 | side)[:, None].repeat(3, 1)
        key = t.astype("i8") * (1 << 34) + code
        some, first, new = np.unique(key, return_index=True, return_inverse=True)
        old = t.ravel()[first]
        v = {k: a[old] for k, a in v.items()}
        v["uv"] = v["uv"] - shift.repeat(3, 0)[first]
        v["side"] = side.repeat(3)[first]
        if name in GROUND:
            v["uv"][v["side"], 0] *= -1
        return v, new.reshape(-1, 3)

    def columns(self, surface, v, lamps):
        name, light, n = self.material(surface), v["light"], v["normal"]
        sky, suns = light[:, self.sky] @ [SKY, SKY * BAND], [light[:, s].sum(1) for s in self.suns]
        # A white wall's radiance, times pi: what falls on it.
        street, arcade = (light[:, c].sum(1) * np.pi for c in self.circuits)
        lit = np.maximum(street, arcade)
        color = v["color"]
        if v["shine"].any():
            # Its own light is switched like that of the lamps, and joins what they send it. A little of the surface must be
            # left for that by day: as much as it takes at full scale.
            by_hand = np.linalg.norm(self.at[self.by_hand][:, None] - v["position"], axis=2).min(0) < 0.8
            full = LAMP * WARM + np.where(by_hand, 0, GLOW)[:, None]
            day, most = (color * sky[:, None]).max(1), (v["shine"] / full).max(1)
            # By day it has its own colour, or the light's if that asks for more.
            share = np.clip(most / np.maximum(day, 1e-6), 0, 1)[:, None]
            tint = np.where(share < 1, color * sky[:, None], v["shine"] / full)
            fill = np.clip((v["shine"] / full).max(1) / np.maximum(tint.max(1), 1e-6), 0, 1)
            return dict(uv=v["uv"], tint=root(tint), flux=root(np.stack(suns, 1) / SUN / np.maximum(sky, 0.05)[:, None] * (share < 1)),
                        lamp=(128 + np.where(by_hand, -1, 1) * root(fill) * 127) / 255, slant=np.full((len(n), 2), 0.5), rise=np.ones(len(n)),
                        extra=root(fill) * ~by_hand)
        # All other light counts in shares of the sky's.
        whole = np.maximum.reduce([sky, *(s / SUN for s in suns), lit / LAMP, np.full(len(sky), 0.01)])
        out = dict(uv=v["uv"], tint=root(color * whole[:, None]), flux=root(np.stack(suns, 1) / SUN / whole[:, None]),
                   lamp=(128 + np.where(street >= arcade, 1, -1) * root(lit / LAMP / whole) * 127) / 255,
                   slant=np.full((len(n), 2), 0.5), rise=np.ones(len(n)), extra=np.zeros(len(n)))
        if name in STONES + GROUND:
            d = self.at[None] - v["position"][:, None]
            far = (d * d).sum(2)
            power = self.candela / (0.05 + far) ** 1.5 * (np.einsum("akj,aj->ak", d, n) > 0) * light[:, self.shown]
            power = power * (self.by_hand[None] == (arcade > street)[:, None])
            to = (d * power[:, :, None]).sum(1) + n * (0.3 * power.sum(1) + 1e-4)[:, None]
            to /= np.linalg.norm(to, axis=1, keepdims=True)
            wall = abs(n[:, 2]) < 0.7
            along = np.where(wall[:, None], np.stack([-n[:, 1], n[:, 0], 0 * n[:, 0]], 1), [1.0, 0, 0])
            along /= np.linalg.norm(along, axis=1, keepdims=True)
            x, y, z = (to * along).sum(1), (to * np.cross(n, along)).sum(1), (to * n).sum(1)
            if name in STONES:
                x = np.where(v["side"], -x, x)
            out["slant"] = 0.5 + np.stack([x, y], 1) / np.maximum(z, 0.3)[:, None] / SLANT / 2
            out["rise"] = z / np.maximum(z, 0.3)
        if name in GROUND:
            # Sides of slabs mirror nothing.
            up = ((abs(n[:, 2]) - 0.77) / 0.195).clip(0, 1)
            out["extra"] = up * up * (3 - 2 * up)
        return out


def views(scene, dress, out, radians, tan, budgets):
    """For ThreeRT's console/still/look: what pictures a device draws of the street, and the triangles it affords for each.
    There are no puddles on dry ground, and the ground does not mirror itself."""
    of = [dress.material(s) for s in scene.plan["surfaces"]]
    without = lambda some: [i for i, name in enumerate(of) if name is None or name in some]
    dry, wet, mirror = budgets
    Path(out).write_text(json.dumps({"radians": radians, "tan": tan, "views": [
        {"name": "dry", "budget": dry, "without": without(["water"])}, {"name": "wet", "budget": wet, "without": without([])},
        # Its picture has a third of the lines, and ripples.
        {"name": "mirror", "budget": mirror, "without": without(GROUND), "mirror": True, "radians": 3 * radians}]}))


if __name__ == "__main__":
    task, name, *rest = sys.argv[1:]
    scene = share.Scene(name)
    street = Street(scene.plan)
    if task == "views":
        # <views.json> <radians> <half the picture's width at a metre> <height> <triangles: dry, wet, mirror>
        views(scene, street, rest[0], float(rest[1]), [float(v) for v in rest[2:4]], [int(v) for v in rest[4:7]])
    elif task == "pack":
        # <layout.json> <out> <what look found> <vertices of a block> [bytes of a portion, if there is no room for all of it, and of what there is]
        shown, (portion, memory) = share.Shown(rest[2], scene), [*map(int, rest[4:]), None, None][:2]
        limits = share.Limits(vertices=int(rest[3]), levels=portion is not None)
        pack.write(rest[1], scene, street, json.loads(Path(rest[0]).read_text()), limits, shown, whole=portion is None, portion=portion, memory=memory)
