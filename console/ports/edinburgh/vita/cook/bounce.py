"""edrt-light.bin: the light that people and cars get, on a grid over the ground. The street has its own, from the
prepared scene.

`radiance.py` samples what arrives directly. This adds the first diffuse bounce of the two sun directions and of the two
light circuits: at the first hit of a ray, the side that faces the grid, with its ray-tested direct light. The four stay
apart, so a source that changes takes its bounce with it on the same frame.
"""

import struct

import numpy as np
from city import OUT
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


def integrate(scene, emitters, p, rays):
    """What arrives at points in the air, from all around."""
    faces, radiance = emitters
    energy = np.zeros((len(p), 4), "f4")
    for j in range(rays):
        d = direction(j, rays)
        axis = np.broadcast_to(d * (1 if j % 2 == 0 else -1), p.shape).copy()
        hit = scene.run(p, axis)
        valid = np.flatnonzero(hit >= 0)
        k = hit[valid]
        back = np.einsum("ij,ij->i", faces[k], axis[valid]) > 0
        energy[valid] += radiance[k * 2 + back]
    return energy / rays


def field(city):
    direct, base = coefficients(city)
    visible = ~city.mask("lamp", "fabric")
    magic, w, h, x, y, step, count = struct.unpack_from("<4sII3fI", base)
    assert magic == b"ELT1" and len(base) == 28 + 20 * count + w * h * 8
    z = np.frombuffer(base, "<u2", offset=len(base) - w * h * 2)
    rows, cols = np.indices((h, w), dtype="f4").reshape(2, -1)
    p = np.stack(
        [x + step * cols, y + step * rows, 71.33 + z.astype("f4") * 0.001], axis=1
    )
    indirect = integrate(
        city.scene(visible), sources(city, direct, visible), p, 96
    ).reshape(h, w, 4)
    indirect = gaussian_filter(indirect, sigma=(1.2, 1.2, 0), mode="nearest")
    print("Probe bounce", indirect.mean((0, 1)), indirect.max((0, 1)), flush=True)
    extra = np.rint(indirect.clip(0, 0.5) * 510).astype("u1")
    (OUT / "edrt-light.bin").write_bytes(b"ELT2" + base[4:] + extra.tobytes())
