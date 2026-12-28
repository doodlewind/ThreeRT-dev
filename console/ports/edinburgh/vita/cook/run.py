# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "numpy==2.5.5",
#   "Pillow==13.0.0",
#   "embreex==4.4.0.post1",
#   "scipy==1.18.1",
# ]
# ///
"""What the Vita needs of EdinburghRT beside the street, its materials and its textures: people, cars, umbrellas, their
light, and the grids they walk on.

    uv run --script vita/cook/run.py               all of it
    uv run --script vita/cook/run.py --inventory   lists what is there in assets.json, which the program is built with

The street comes from the prepared scene (../../README.md), materials and textures from threert-vc4.
"""

import argparse
import hashlib
import json
import struct
import subprocess
import time

import assets
import bounce
from city import CACHE, EXTRAS, MANIFEST, OUT, ROOT, City


def manifest():
    files = [
        "edrt-" + name + ".bin"
        for name in (
            "materials",
            "paths",
            "actors",
            "district",
            "light",
            "cars",
            "rig1",
            "rig2",
            "rig3",
            "rig4",
        )
    ]
    version, parts = struct.unpack_from("<4sI", (OUT / "edrt-maps0.bin").read_bytes())
    if version != b"EMP2" or not 0 < parts <= 8:
        raise ValueError("Bad header in edrt-maps0.bin")
    files.extend(f"edrt-maps{i}.bin" for i in range(parts))
    # The street, from still/street.py.
    data = (OUT / "edrt-still.bin").read_bytes()
    version, _, names = struct.unpack_from("<4sfI", data)
    at = 12
    for _ in range(names):
        # A material: its name, then the bytes of its vertices.
        at += 8 + (struct.unpack_from("<I", data, at)[0] + 3 & ~3)
    # All of it is in memory here, not portions of it.
    portions, parts = struct.unpack_from("<2I", data, at)
    if version != b"STL4" or portions or not 0 < parts <= 16:
        raise ValueError("Bad header in edrt-still.bin")
    files.append("edrt-still.bin")
    files.extend(f"edrt-still{i}.bin" for i in range(parts))
    files.extend(sorted(p.name for p in OUT.glob("edrt-still-lists*.bin")))
    inventory = {}
    for name in files:
        data = (OUT / name).read_bytes()
        inventory[name] = {
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    content = {
        "version": 2,
        "walk": hashlib.sha256(EXTRAS.read_bytes()).hexdigest(),
        "scene": hashlib.sha256(MANIFEST.read_bytes()).hexdigest(),
        "files": inventory,
    }
    (OUT / "assets.json").write_text(json.dumps(content, indent=2) + "\n")
    print(
        f"Wrote {len(files)} assets, {sum(row['bytes'] for row in inventory.values()) / 1048576:.2f} MiB to {OUT}"
    )


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--inventory",
        action="store_true",
        help="List the current files in assets.json after a partial cook.",
    )
    args = parser.parse_args()
    if args.inventory:
        return manifest()
    started = time.monotonic()
    subprocess.run(["npm", "run", "walk:scene"], cwd=ROOT, check=True)
    subprocess.run(["node", "vita/cook/streets.mjs"], cwd=ROOT, check=True)
    print("Using cache", CACHE, flush=True)
    bounce.field(City())
    import characters

    characters.cook()
    subprocess.run(["node", "vita/cook/rigid.mjs"], cwd=ROOT, check=True)
    assets.nav()
    print("Elapsed", round(time.monotonic() - started, 1), "seconds")


if __name__ == "__main__":
    main()
