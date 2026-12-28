"""The street from the file that every device shares (tools/prepare.ts of the walk).

ThreeRT's tool turns its runs into parts and lets the renderer choose among them.
Here is what only Edinburgh knows: which programs draw which of its surfaces, and
how their vertices are written (world.py says what is in one).
"""
import numpy as np
from scipy.spatial import KDTree

import prepared
import scenepack as sp
import world

SUNS = (13.24, 16.51)               # the hours look.ts blends the bounce between
MASONRY = ("stone", "kirk", "blocks", "rubble", "roof", "plaster")


class Street(prepared.Dress):
    stride = world.STRIDE

    def __init__(self, scene, materials, lights):
        self.materials, self.lights, plan = materials, lights, scene.plan
        self.sky = [i for i, _ in scene.channels("sky")]
        # What the sun sends on, between the hours it was worked out for.
        hours = [s["at"] for s in plan["suns"]]
        sent = [i for i, _ in scene.channels("sun-sent")]
        self.suns = [[(sent[k], w) for k, w in enumerate(np.interp(h, hours, np.eye(len(hours))[k]) for k in range(len(hours))) if w > 0] for h in SUNS]
        manual = [plan["groups"].index("arcade")]
        self.circuit = [i for i, g in scene.channels("lamps-sent") if g not in manual]
        self.manual = [i for i, g in scene.channels("lamps-sent") if g in manual]
        # The lamps of the file by the numbers they have in the pack: they hang at the same places.
        at = np.array(plan["lamps"])[:, :3] @ np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]]) + [-14, 320, 87]
        away, number = KDTree([l["at"] for l in lights]).query(at)
        assert away.max() < 0.05 and len(set(number)) == len(lights), "the lamps are not where the survey has them"
        self.lamps_at = np.empty(len(lights), int)
        for i, of in scene.channels("lamp"):
            self.lamps_at[number[of]] = i

    def tag(self, surface):
        key, look = surface["key"], surface["look"]
        if not key.startswith(("built ", "extra ")):
            return key.split("/")[0]
        return look.get("map") or ("lamp" if any(look["emissive"]) else "plain")

    def material(self, surface):
        tag = self.tag(surface)
        # The panes of shops and lanterns are as good as clear, as in the first cook.
        return None if surface["look"]["opacity"] < 0.5 else self.materials[tag]

    def corners(self, surface, v, t):
        tag, look = self.tag(surface), surface["look"]
        v["uv"] = v["uv"] * ([1, 1] if tag == "fabric" else [1, -1])
        if not (look.get("map") and look["color"][0] > 1):
            v["color"] = v["color"] * np.array(look["color"], "f4")
        if tag not in MASONRY:
            v["lies"] = np.zeros(len(v["uv"]), "i4")
            return v, t
        p, uv, n = v["position"], v["uv"], v["normal"]
        # Which of the world's axes the map lies along, from the triangle that is most at ease with a corner.
        axis = np.where(n[:, 2] > 0.5, 2, abs(n).argmax(1))
        lies = np.array([-1, 0, 1])[axis]
        t, old, way = world.straighten(t, p, uv, lies)
        v = {k: np.concatenate([a, a[old]]) for k, a in v.items()}
        v["lies"] = np.concatenate([lies, way])
        return v, t

    def lamps(self, surface, v, runs):
        """The three it sees best. The others join the bounce, as those of a part do in world.py."""
        power = np.concatenate([self.near({k: a[i: i + 65536] for k, a in v.items() if k in ("position", "normal", "light")})
                                for i in range(0, len(v["normal"]), 65536)])
        most = np.maximum.reduceat(power[np.concatenate([t.ravel() for t in runs])], np.cumsum([0] + [t.size for t in runs[:-1]]))
        return [tuple(sorted(int(i) for i in np.argsort(-m)[:3] if m[i] > 0.05)) for m in most]

    def write(self, surface, v, best):
        tag, look = self.tag(surface), surface["look"]
        light, normal = v["light"], v["normal"]
        emission = float(surface["key"].split("/")[3]) if tag == "lamp" and "/" in surface["key"] else look["intensity"] if any(look["emissive"]) else 0
        direct = self.near(v)
        rest = [i for i in range(len(self.lights)) if i not in best]
        by_hand = [i for i in rest if self.lights[i]["bank"] < 0]
        others = [i for i in rest if self.lights[i]["bank"] >= 0]
        sun = [sum(light[:, c] * w for c, w in one) for one in self.suns]
        raw = np.zeros(len(normal), [("p", ">i2", 4), ("n", ">u4"), ("uv", ">i2", 2), ("rgb", "u1", 3), ("glow", "u1"), ("a", "u1", 4), ("b", "u1", 4)])
        raw["n"] = sp.cmp_normals(normal)
        shift = np.rint((v["uv"].min(0) + v["uv"].max(0)) / 2)
        uv = v["uv"] - shift
        unit = max(float(abs(uv).max()), 1e-6) / 32000
        raw["uv"] = np.rint(uv / unit)
        raw["rgb"] = world.root(v["color"], 1)
        raw["glow"] = world.root(np.float64(emission), world.GLOW)
        raw["a"] = np.column_stack([world.root(light[:, self.sky].sum(1), 1), world.root(sun[0], world.SUN), world.root(sun[1], world.SUN),
                                    world.root(light[:, self.circuit].sum(1) + direct[:, others].sum(1), world.LAMP)])
        for k, i in enumerate(best):
            raw["b"][:, k] = np.rint(light[:, self.lamps_at[i]] * 255)
        raw["b"][:, 3] = world.root(light[:, self.manual].sum(1) + direct[:, by_hand].sum(1), world.LAMP)
        # Lamp glass belongs to the lamp it surrounds: the first is worked by hand.
        by = tag == "lamp" and np.linalg.norm(v["position"].mean(0) - self.lights[0]["at"]) < 0.8
        value = (0 if by else world.GLOW, world.GLOW if by else 0, 0.5 / world.MEAN.get(tag, 1) ** 0.5, unit)
        return value, v["lies"], raw.view("u1").reshape(-1, self.stride)

    def near(self, v):
        """What each lamp gives each corner."""
        import bake

        d = np.array([l["at"] for l in self.lights], "f4")[None] - v["position"][:, None].astype("f4")
        d2 = (d * d).sum(2)
        c = np.einsum("akj,aj->ak", d, v["normal"]) / np.sqrt(np.maximum(d2, 1e-4))
        reach = np.stack([bake.fall(l, d2[:, i]) for i, l in enumerate(self.lights)], 1)
        return reach * c.clip(0, 1) * v["light"][:, self.lamps_at] / np.pi


def build(pack, materials, name, workers=10):
    """In place of world.build. What throws the shadows still is the choice of shade.py."""
    import bake
    import shade
    import survey

    city = bake.City()
    bake.WORK.mkdir(exist_ok=True)
    scene = prepared.Scene(name)
    street = Street(scene, materials, city.survey["lights"])
    runs = prepared.build(pack, scene, street, workers)
    where = survey.survey(workers)
    front, back, _ = bake.slips(where, city, *bake.sides(where, city))
    world.casting(pack, city, shade.casters(front + back > 0, world.solar_hours(), workers)[0], materials["cast"])
    # The ground of the world to that of the survey.
    prepared.visibility(pack, scene, runs, [[1, 0, -14], [0, -1, 320]])
    pack.model("world", 0, len(pack.parts), 1000)
