"""First diffuse bounce for the two sun directions and two light circuits.

Trace the receiver-to-reflector segment on the build host. At the first hit
evaluate the side facing the receiver, using its ray-tested direct lighting.
Keeping the four coefficients separate makes a changed source affect the
indirect term on exactly the same frame as the direct one.
"""

import hashlib
import struct
from pathlib import Path

import numpy as np
from city import CACHE, OUT
from radiance import coefficients
from scipy.ndimage import gaussian_filter


def sources(city, direct, visible):
    # Use the linear material tint in display space to match the baked
    # per-vertex base colour. Window signs use a texture over a white tint.
    tint = city.rgb.mean(axis=1)
    luminance = np.einsum("ij,j->i", tint, np.asarray([0.213, 0.715, 0.072], "f4"))
    rho = np.sqrt(luminance.clip(0.0, 0.49))
    rho[city.mask("fronts")] = 0.237
    rho[city.mask("pane", "water")] *= 0.25
    count = int(visible.sum())
    # Two radiances per double-sided surface. Index zero uses the front.
    radiance = np.zeros((count * 2, 4), "f4")
    d = direct[visible]
    reflectance = rho[visible, None]
    for side, sign in enumerate((1.0, -1.0)):
        side_flux = radiance[side::2]
        side_flux[:, :2] = (d[:, :2] * sign).clip(0, 1)
        side_flux[:, 2] = d[:, 2 + side].clip(0, 1)
        side_flux[:, 3] = (-d[:, 2 + side]).clip(0, 1)
        side_flux *= reflectance
    return np.ascontiguousarray(city.face[visible]), radiance


def direction(i, n):
    up = (i + 0.5) / n
    radius = np.sqrt(1.0 - up * up)
    angle = i * 2.399963229728653
    return np.asarray([radius * np.cos(angle), radius * np.sin(angle), up], "f4")


def integrate(scene, emitters, p, normals=None, rays=64):
    faces, radiance = emitters
    energy = np.zeros((len(p), 4), "f4")
    for j in range(rays):
        d = direction(j, rays)
        if normals is None:
            # Isotropic character fill samples both hemispheres.
            axis = np.broadcast_to(d * (1 if j % 2 == 0 else -1), p.shape).copy()
            origin = p
        else:
            # Fold antipodal pairs onto the receiving hemisphere. The
            # cosine / pi measure gives each direction weight 2 cos / N.
            cosine = np.einsum("ij,j->i", normals, d)
            axis = np.copysign(np.ones_like(cosine), cosine)[:, None] * d
            origin = p + axis * 0.002
        hit = scene.run(origin, axis)
        valid = np.flatnonzero(hit >= 0)
        k = hit[valid]
        back = np.einsum("ij,ij->i", faces[k], axis[valid]) > 0
        incoming = radiance[k * 2 + back]
        if normals is not None:
            incoming *= (2.0 * abs(cosine[valid]))[:, None]
        energy[valid] += incoming
    return energy / rays


def solve(city, light):
    direct, base = coefficients(city)
    signature = hashlib.sha256(Path(__file__).read_bytes())
    signature.update(Path(__file__).with_name("radiance.py").read_bytes())
    folder = CACHE / ("bounce-" + signature.hexdigest()[:16])
    folder.mkdir(exist_ok=True)
    path = folder / "energy.npy"
    target = OUT / "edrt-light.bin"
    if path.exists():
        target.write_bytes((folder / "field.bin").read_bytes())
        return direct, np.load(path)
    visible = ~city.mask("lamp", "fabric")
    scene = city.scene(visible)
    emitters = sources(city, direct, visible)
    magic, w, h, x, y, step, count = struct.unpack_from("<4sII3fI", base)
    assert magic == b"ELT1" and len(base) == 28 + 20 * count + w * h * 8
    z = np.frombuffer(base, "<u2", offset=len(base) - w * h * 2)
    rows, cols = np.indices((h, w), dtype="f4").reshape(2, -1)
    p = np.stack(
        [x + step * cols, y + step * rows, 71.33 + z.astype("f4") * 0.001], axis=1
    )
    indirect = integrate(scene, emitters, p, rays=96).reshape(h, w, 4)
    indirect = gaussian_filter(indirect, sigma=(1.2, 1.2, 0), mode="nearest")
    print("Probe bounce", indirect.mean((0, 1)), indirect.max((0, 1)), flush=True)
    extra = np.rint(indirect.clip(0, 0.5) * 510).astype("u1")
    field = b"ELT2" + base[4:] + extra.tobytes()
    (folder / "field.bin").write_bytes(field)
    target.write_bytes(field)
    result = np.zeros((len(city.pos), 4), "f4")
    active = np.flatnonzero(visible & (city.area > 0.00005) & (city.emission == 0))
    for start in range(0, len(active), 140000):
        ids = active[start : start + 140000]
        chunk = folder / f"bounce-{start}.npy"
        if not chunk.exists():
            n = city.face[ids].copy()
            n[light[ids, 0] < light[ids, 1]] *= -1
            values = integrate(scene, emitters, city.center[ids] + n * 0.001, n)
            assert (
                np.isfinite(values).all() and values.min() >= 0 and values.max() < 1.0
            )
            np.save(chunk.with_suffix(".part.npy"), values)
            chunk.with_suffix(".part.npy").replace(chunk)
        result[ids] = np.load(chunk)
        print(
            "Reflected flux",
            start + len(ids),
            "/",
            len(active),
            result[ids].mean(0),
            flush=True,
        )
    np.save(path.with_suffix(".part.npy"), result)
    path.with_suffix(".part.npy").replace(path)
    return direct, result
