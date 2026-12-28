"""Surface maps for the RSX: DXT1 albedo, DXT5 normals with roughness, both with mips."""
from io import BytesIO

import numpy as np
from city import OUT, SRC, street
from PIL import Image

import scenepack as sp

WALLS = ("stone", "kirk", "blocks", "roof", "rubble", "plaster")
FLOORS = ("road", "flags", "paving")


def linear(name):
    s = np.asarray(Image.open(SRC / f"{name}.jpg").convert("RGB"), "f4") / 255
    return np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4)


def dds(image, codec):
    f = BytesIO()
    Image.fromarray(image).save(f, format="DDS", pixel_format=codec)
    raw = f.getvalue()
    assert raw[84:88] == codec.encode()
    return raw[128:]


def bytes_of(a):
    return np.rint(a.clip(0, 1) * 255).astype("u1")


def albedo(pack, label, image, aniso=4, repeat=True):
    """Square roots of linear light. The shader squares them again."""
    h, w = image.shape[:2]
    levels = [l for l in sp.mips(image) if min(l.shape[:2]) >= 4]
    pack.texture(label, b"".join(dds(bytes_of(np.sqrt(l)), "DXT1") for l in levels), w, h, sp.DXT1 | sp.LINEAR * 0, len(levels),
                 aniso=aniso, repeat=repeat)


def normals(pack, label, name, rough=None, aniso=4):
    """x in alpha and y in green, the two best channels; roughness in red."""
    n = np.asarray(Image.open(SRC / f"{name}-n.jpg").convert("RGB"), "f4") / 127.5 - 1
    r = np.zeros(n.shape[:2], "f4") if rough is None else np.asarray(Image.open(SRC / f"{rough}-r.jpg").convert("L"), "f4") / 255
    image = np.dstack([r, n[..., 1] * 0.5 + 0.5, np.zeros_like(r), n[..., 0] * 0.5 + 0.5])
    h, w = image.shape[:2]
    levels = [l for l in sp.mips(image) if min(l.shape[:2]) >= 4]
    pack.texture(label, b"".join(dds(bytes_of(l), "DXT5") for l in levels), w, h, sp.DXT45, len(levels), aniso=aniso)


def surfaces(pack):
    for name in WALLS + FLOORS:
        albedo(pack, name, linear(name), aniso=8 if name in FLOORS else 4)
        normals(pack, name + "-n", name, name if name in FLOORS else None, aniso=4)
    albedo(pack, "fronts", linear("fronts"))
    w, h = street()["cloth"]
    cloth = np.fromfile(OUT / "cook/fabric.rgba", "u1").reshape(h, w, 4)[:, :, :3]
    # Drawn without a flip, unlike the photographs.
    cloth = np.asarray(Image.fromarray(cloth).resize((512, 1024), Image.Resampling.LANCZOS), "f4") / 255
    albedo(pack, "fabric", cloth.astype("f4") ** 2.2, aniso=2)
    print("textures", len(pack.texels) >> 20, "MiB", flush=True)


GREY = 0.103                        # what walk/start.ts meters for
WEIGHTS = np.array([0.2126, 0.7152, 0.0722])


def regional(v):
    """The local exposure of walk/start.ts for a picture metered to GREY.

    There a blurred copy of the picture decides. Here a pixel answers for its
    surroundings, so it gets a little less of it.
    """
    stops = np.log2(GREY) - np.log2((v @ WEIGHTS / 1.065).clip(1 / 4096, 256))
    t = ((abs(stops) - 0.28) / 1.39).clip(0, 1)
    return v * np.exp2((t * t * (3 - 2 * t) * stops * 0.21).clip(-1.55, 1.29))[..., None]


def tone(light):
    """AgX as three.js draws it: exposed linear light to display values."""
    low, high = -12.47393, 4.026069
    inset = np.array([[0.856627153315983, 0.137318972929847, 0.11189821299995], [0.0951212405381588, 0.761241990602591, 0.0767994186031903],
                      [0.0482516061458583, 0.101439036467562, 0.811302368396859]]).T
    outset = np.array([[1.1271005818144368, -0.1413297634984383, -0.14132976349843826], [-0.11060664309660323, 1.157823702216272, -0.11060664309660294],
                       [-0.016493938717834573, -0.016493938717834257, 1.2519364065950405]]).T
    to_2020 = np.array([[0.6274, 0.0691, 0.0164], [0.3293, 0.9195, 0.0880], [0.0433, 0.0113, 0.8956]]).T
    from_2020 = np.array([[1.6605, -0.1246, -0.0182], [-0.5876, 1.1329, -0.1006], [-0.0728, -0.0083, 1.1187]]).T
    v = regional(light) @ to_2020.T @ inset.T
    v = ((np.log2(np.maximum(v, 1e-10)) - low) / (high - low)).clip(0, 1)
    x2 = v * v
    x4 = x2 * x2
    v = 15.5 * x4 * x2 - 40.14 * x4 * v + 31.96 * x4 - 6.868 * x2 * v + 0.4298 * x2 + 0.1191 * v - 0.00232
    v = np.maximum(v @ outset.T, 0) ** 2.2
    v = (v @ from_2020.T).clip(0, 1)
    return np.where(v <= 0.0031308, v * 12.92, 1.055 * v ** (1 / 2.4) - 0.055)


def curve(pack, out, label="@11 tone", size=32):
    """The curve over log2 of the light, and its inverse for greys: meter.bin."""
    low, high = -12.47393, 4.026069
    axis = np.arange(size) / (size - 1)
    b, g, r = np.meshgrid(axis, axis, axis, indexing="ij")
    v = tone(np.exp2(np.stack([r, g, b], -1) * (high - low) + low))
    stops = np.linspace(low, high, 4096)
    shown = np.maximum.accumulate(tone(np.repeat(np.exp2(stops)[:, None], 3, 1))[:, 1]) + np.arange(4096) * 1e-9
    np.interp(np.arange(256) / 255, shown, stops).astype(">f4").tofile(out / "meter.bin")
    image = np.concatenate([np.full(v.shape[:3] + (1,), 255, "u1"), bytes_of(v)], -1)
    pack.texture(label, sp.swizzle3(image).tobytes(), size, size, sp.ARGB8, repeat=False, dimension=3, depth=size)


def gloss(pack, n=64):
    """Mean reflectance of a dielectric: the cosine across, the roughness down."""
    c, r = np.meshgrid((np.arange(n) + 0.5) / n, (np.arange(n) + 0.5) / n)
    k = r[..., None] * [-1, -0.0275, -0.572, 0.022] + [1, 0.0425, 1.04, -0.04]
    a = np.minimum(k[..., 0] ** 2, np.exp2(-9.28 * c)) * k[..., 0] + k[..., 1]
    v = bytes_of((a * -1.04 + k[..., 2]) * 0.04 + a * 1.04 + k[..., 3])
    pack.texture("@14 gloss", sp.swizzle(np.repeat(v[..., None], 4, 2)).tobytes(), n, n, sp.ARGB8, repeat=False)


def weather(pack):
    """Puddles and shelter over the square, and one tile of rings from falling drops."""
    w, h = 1280, 832
    raw = (OUT / "cook/basin.bin").read_bytes()
    basin = np.frombuffer(raw, "u1", w * h).reshape(h, w) / 255
    shelter = np.frombuffer(raw, "u1", w * h, w * h).reshape(h, w) / 255
    # The two octaves of grain walk/pavement.ts adds to the level, in its frame.
    grain = np.asarray(Image.open(SRC / "road-n.jpg").convert("RGB"), "f4")[::-1, :, 0] / 255
    y, x = np.mgrid[:h, :w] / 8
    x, z = x - 80 + 14, -(y + 278 - 320)
    u, v = (0.8 * x + 0.6 * z) * 0.696, (-0.6 * x + 0.8 * z) * 0.696
    small = np.asarray(Image.fromarray(grain).resize((128, 128), Image.Resampling.BOX))
    at = lambda k: small[np.floor(v * k * 128).astype(int) % 128, np.floor(u * k * 128).astype(int) % 128]
    level = (basin + (at(0.154) - 0.5) * 2.7 + (at(1) * 2 - 1) * 0.387).clip(0, 1)
    grow = lambda a: np.asarray(Image.fromarray(a.astype("f4")).resize((2048, 1024), Image.Resampling.BICUBIC))
    image = np.dstack([np.zeros((1024, 2048)), grow(shelter), np.zeros((1024, 2048)), grow(level)])
    levels = [l for l in sp.mips(image) if min(l.shape[:2]) >= 4]
    pack.texture("@12 basin", b"".join(dds(bytes_of(l), "DXT5") for l in levels), 2048, 1024, sp.DXT45, len(levels), repeat=False, aniso=4)
    n = 256
    rng = np.random.default_rng(11)
    ring = np.zeros((n, n, 4))
    ring[..., 2:] = 0.5
    yy, xx = np.mgrid[:n, :n] + 0.5
    for _ in range(90):
        cx, cy, r = rng.uniform(0, n), rng.uniform(0, n), rng.uniform(14, 26)
        dx, dy = (xx - cx + n / 2) % n - n / 2, (yy - cy + n / 2) % n - n / 2
        d = np.hypot(dx, dy)
        inside = d < r
        # Rings never overlap, or two clocks would share a texel.
        if (ring[inside, 1] > 0).any():
            continue
        ring[inside, 0] = rng.uniform()
        ring[inside, 1] = (1 - d / r)[inside]
        ring[inside, 2] = (dx / np.maximum(d, 1e-3) * 0.5 + 0.5)[inside]
        ring[inside, 3] = (dy / np.maximum(d, 1e-3) * 0.5 + 0.5)[inside]
    levels = sp.mips(ring)[:6]
    pack.texture("@13 ripple", b"".join(sp.swizzle(bytes_of(l)).tobytes() for l in levels), n, n, sp.ARGB8, len(levels))


def sky(pack):
    """The upper half of the clouds, square roots of a sixth, in sixteen bits.
    Noise of half a step hides the steps."""
    env = np.fromfile(SRC / "sky.bin", "<f2").reshape(1024, 2048, 4)[512:, :, :3].astype("f4")
    rng = np.random.default_rng(3)
    out = []
    for level in sp.mips(np.sqrt(env.clip(0, 6) / 6))[:4]:
        most = np.array([31, 63, 31])
        v = (level * most + rng.uniform(0, 1, level.shape)).clip(0, most).astype("u2")
        out.append(sp.swizzle(v[..., :1] << 11 | v[..., 1:2] << 5 | v[..., 2:]).astype(">u2").tobytes())
    pack.texture("clouds", b"".join(out), 2048, 512, sp.RGB565, len(out), repeat=True)
