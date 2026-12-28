"""EdinburghRT binary scene and offline ray queries. All coordinates are Z-up metres."""

import hashlib
import json
import os
from pathlib import Path

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "walk" / "scene"
OUT = Path(os.environ.get("EDINBURGH_VITA_OUT", ROOT / "out" / "vita")).resolve()
MANIFEST = ROOT / "geometry" / "manifest.json"


EXTRAS = ROOT / "walk" / "geometry" / "manifest.json"


def street():
    return json.loads((OUT / "cook/street.json").read_text())


def cache_key():
    # Lighting and probes depend on the input triangles, not on LOD packing.
    signature = hashlib.sha256(MANIFEST.read_bytes())
    signature.update(EXTRAS.read_bytes())
    for name in ["city.py", "light.py", "visibility.py", "streets.mjs"]:
        # Changes in packing and runtime colour grading reuse this survey.
        signature.update(Path(__file__).with_name(name).read_bytes())
    for source in sorted((ROOT / "walk").glob("*.ts")):
        signature.update(source.read_bytes())
    return signature.hexdigest()[:16]


CACHE = OUT / "cache" / cache_key()
CACHE.mkdir(exist_ok=True, parents=True)


def grid(name):
    info = json.loads((SRC / (name + ".json")).read_text())
    dtype = "<f4" if name == "ground" else "<u2"
    heights = np.fromfile(SRC / (name + ".bin"), dtype).reshape(
        info["height"], info["width"]
    )
    return info, heights


class City:
    def __init__(self):
        self.tags = []
        materials, arrays, glow = [], [], []
        self.survey = street()
        data = np.memmap(OUT / "cook/street.bin", dtype="<f4", mode="c")
        offset = 0
        for part in self.survey["groups"]:
            tag, size = part["tag"], part["n"]
            if tag not in self.tags:
                self.tags.append(tag)
            attributes = []
            for components in (3, 3, 3, 2):
                end = offset + size * components
                attributes.append(data[offset:end].reshape(-1, 3, components))
                offset = end
            if "tint" in part:
                attributes[2] *= np.array(part["tint"], dtype="f4")
            arrays.append(attributes)
            materials.append(np.full(size // 3, self.tags.index(tag), np.uint8))
            glow.append(np.full(size // 3, part["emission"], "f4"))
        assert offset == data.size
        self.emission = np.concatenate(glow)
        self.pos, self.norm, self.rgb, self.uv = (
            np.concatenate(column) for column in zip(*arrays)
        )
        self.tag = np.concatenate(materials)
        self.center = self.pos.mean(axis=1)
        cross = np.cross(
            self.pos[:, 1] - self.pos[:, 0], self.pos[:, 2] - self.pos[:, 0]
        )
        length = np.linalg.norm(cross, axis=1)
        self.area = 0.5 * length
        self.face = cross / np.maximum(length[:, None], 1e-10)

    def mask(self, *tags):
        return np.isin(self.tag, [self.tags.index(t) for t in tags if t in self.tags])

    def scene(self, mask=None):
        scene = EmbreeScene()
        TriangleMesh(scene, self.pos if mask is None else self.pos[mask])
        return scene
