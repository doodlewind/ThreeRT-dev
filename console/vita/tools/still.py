#!/usr/bin/env python3
"""The files of a prepared scene for the player in console/vita/still, from what the app declared of itself.

    still.py SHARE SHOWN APP.json LAYOUTS.json OUT

SHARE is the scene fitted to the console (packages/three/src/prepare/fit-file.ts), without its ending, and SHOWN what
console/still/look found of it. APP.json comes from console/still/app/declare.ts, LAYOUTS.json from its programs.ts.
still.ts makes OUT/programs.bin and sends all of OUT. Nothing here knows which scene it is.
"""
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "still/app"))
import dress  # noqa: E402
import words  # noqa: E402

# What the buttons of a standard pad are called here, for those that there are.
BUTTONS = {"A": "Cross", "B": "Circle", "X": "Square", "Y": "Triangle", "LT": "L", "RT": "R", "LS": "Left stick", "RS": "Right stick", "Start": "Start", "Select": "Select", **words.ARROWS}
DISPLAY = 960, 544

if __name__ == "__main__":
    name, shown, declared, layouts, out = sys.argv[1:]
    scene, app, out = dress.share.Scene(name), json.loads(Path(declared).read_text()), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    # What an earlier scene left would go to the console too.
    for old in [*out.glob("scene*.bin"), *out.glob("*.map")]:
        old.unlink()
    dress.cook(out / "scene", scene, dress.Baked(scene.plan, app), json.loads(Path(layouts).read_text()),
               shown=dress.share.Shown(shown, scene), squeeze=dress.dxt1, ending="map")
    ink = words.cook(out / "words.bin", app, BUTTONS, DISPLAY, dress.ground(scene))
    if ink is not None:
        dress.plain(out / "letters.map", np.repeat(ink[..., None], 3, 2))
    files = [*out.glob("*.bin"), *out.glob("*.map")]
    print(len(files), "files,", sum(f.stat().st_size for f in files) >> 20, "MiB")
