"""What the light of a prepared scene is made of, as player.ts counts it: `values` are what a picture's script says, or a moment of
the app's: parts of the sky, groups of lamps, the sun, and at last what always is worth 1."""
import numpy as np


def value(plan, app, channel):
    """Where what a channel is a share of is among the values of player.ts: parts of the sky, groups of lamps, the sun."""
    sky, lamps = app["values"]["sky"], app["values"]["lamps"]
    kind, of = channel["kind"].removesuffix("-sent"), channel["of"]
    return sky.index(plan["sky"][of]) if kind == "sky" else len(sky) + (lamps.index(plan["groups"][of]) if kind == "lamps" else len(lamps))


def sun(channel):
    """Its place on the path, for light of the sun."""
    return channel["of"] if channel["kind"].startswith("sun") else None


def group(app, name):
    """The same for a group of lamps by its name. After the sun there is what always is worth 1."""
    sky, lamps = app["values"]["sky"], app["values"]["lamps"]
    return len(sky) + (lamps.index(name) if name else len(lamps) + 1)


def lamp(app, of):
    """What such a light is worth when it has all its power."""
    name = [*app["values"]["sky"], *app["values"]["lamps"], None, None][of]
    return np.array(app["lamps"][name]).clip(1e-6) if name else np.ones(3)


def airs(plan, app):
    """The lights in the air: where what each is worth is among the values of player.ts, its place on the path if it is the
    sun's, and its colour, which is that of what sent it on, if something did. Of the sky some is, and some is not."""
    if "air" not in plan:
        return []
    white, sent, out = (1.0, 1.0, 1.0), tuple(plan["sent"]["colour"]) if plan.get("sent") else (1.0, 1.0, 1.0), []
    for c in plan["air"]["channels"]:
        on = [white, sent] if c["kind"] == "sky" else [sent]
        out += [(value(plan, app, c), sun(c), colour) for colour in on]
    # Lamps are in there without what comes from them straight.
    return list(dict.fromkeys([*out, *((group(app, name), None, white) for name in plan["groups"])]))
