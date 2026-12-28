# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "Pillow==13.0.0", "embreex==4.4.0.post1", "scipy==1.18.1"]
# ///
"""Cook the unarmed traveller and the four crowd models from the original GLBs."""

import json
import struct
import subprocess
from io import BytesIO

import numpy as np
from albedo import transfer
from assets import write_texture
from charts import pack
from city import OUT, ROOT
from distant import paint as paint_distant
from PIL import Image
from precision import stabilize

scratch = OUT / "cook"


def texture(name, hero, size=2048):
    glb = (ROOT / "walk/scene" / (name + ".bin")).read_bytes()
    length = struct.unpack_from("<I", glb, 12)[0]
    doc = json.loads(glb[20 : 20 + length])
    mat = doc["materials"][0]

    def image(index):
        t = doc["textures"][index]["source"]
        info = doc["bufferViews"][doc["images"][t]["bufferView"]]
        start = 28 + length + info.get("byteOffset", 0)
        with Image.open(BytesIO(glb[start : start + info["byteLength"]])) as im:
            im = im.convert("RGB").resize((size, size), Image.Resampling.LANCZOS)
            return np.asarray(im, "f4") / 255.0

    pbr = mat["pbrMetallicRoughness"]
    base = image(pbr["baseColorTexture"]["index"])
    normal = image(mat["normalTexture"]["index"]) * 2 - 1
    mr = image(pbr["metallicRoughnessTexture"]["index"])
    # Carry small-scale grooves across mip levels. The changing light lobes
    # still use the live interpolated normal and the viewer in the GXM pass.
    detail = np.clip(
        0.997
        + 0.167 * normal[:, :, 0]
        - 0.225 * normal[:, :, 1]
        + 0.48 * (normal[:, :, 2] - 1),
        0.57,
        1.30,
    )
    gloss = 0.13 + 0.63 * (1 - mr[:, :, 1]) ** 2 + mr[:, :, 2] * 0.29
    if hero:
        coat = mat["extensions"]["KHR_materials_clearcoat"]
        visor = image(coat["clearcoatTexture"]["index"])[:, :, 0]
        gloss = np.maximum(gloss, visor)
    color = np.dstack((base * detail[:, :, None], gloss))
    return Image.fromarray(np.rint(255 * np.clip(color, 0, 1)).astype("u1"))


def cook():
    subprocess.run(["node", "vita/cook/survey.mjs"], cwd=ROOT, check=True)
    roles = ["space-marine", "business-woman", "teacher", "man-in-t-shirt", "fisherman"]
    paint = [texture(name, i == 0) for i, name in enumerate(roles)]
    for name, image in zip(roles, paint):
        guide = image.convert("RGB").resize((1024, 1024), Image.Resampling.LANCZOS)
        (scratch / (name + ".rgba")).write_bytes(guide.convert("RGBA").tobytes())
    subprocess.run(["node", "vita/cook/actors.mjs"], cwd=ROOT, check=True)
    names = json.loads((scratch / "actors.json").read_text())
    cast = json.loads((scratch / "world.json").read_text())["cast"]
    assert len(cast) == 16 and names == roles
    with (
        (OUT / "edrt-actors.bin").open("wb") as f,
        (OUT / "edrt-cloth.bin").open("wb") as t,
    ):
        f.write(b"EAC5")
        t.write(b"EAT1")
        for person in cast:
            f.write(
                struct.pack(
                    "<II", names.index(person["model"]), person.get("canopy", 0)
                )
            )
        for i, name in enumerate(names):
            mesh = (scratch / (name + ".mesh")).read_bytes()
            im = paint[i]
            if i:
                path = scratch / (name + ".charts")
                mesh, atlas = pack(path, mesh, im)
                im = transfer(path, mesh, im, atlas)
                paint_distant(mesh, im)
                stabilize(mesh, scratch / (name + ".positions"))
                (OUT / f"edrt-rig{i}.bin").write_bytes(mesh)
            else:
                f.write(mesh)
            write_texture(t, im, gloss=i == 0, smallest=8 if i == 0 else 256)
            if i == 0:
                im.convert("RGB").resize((512, 512)).save(
                    scratch / "suit.jpg", quality=92
                )
        print(
            "Pose streams",
            f.tell()
            + sum((OUT / f"edrt-rig{i}.bin").stat().st_size for i in range(1, 5)),
            "bytes, textures",
            t.tell(),
            "bytes",
        )


if __name__ == "__main__":
    cook()
