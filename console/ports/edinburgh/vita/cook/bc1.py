"""Refine opaque BC1 colours while keeping the original format and size.

The default encoder can lose small, high-contrast features such as a
spectacle rim. For each 4x4 block, try a few endpoint pairs and refit them
to the 16 selected palette entries. Accept a replacement only if it reduces
total squared RGB error without increasing the worst texel error.
"""

from io import BytesIO

import numpy as np
from PIL import Image

SHIFT = np.array([11, 5, 0], "i4")
LIMIT = np.array([31, 63, 31], "i4")
BITS = np.arange(16, dtype="i4") * 2
WEIGHTS = np.array([0, 3, 1, 2], "i4")


def blocks(image):
    w, h = image.size
    pixels = np.asarray(image)
    return (
        pixels.reshape(h // 4, 4, w // 4, 4, 3)
        .transpose(0, 2, 1, 3, 4)
        .reshape(-1, 16, 3)
    )


def expand(word):
    # Replicate the most significant bits when expanding RGB565 to bytes.
    c = (word[:, None] >> SHIFT) & LIMIT
    return (c << [3, 2, 3] | c >> [2, 4, 2]).astype("i4")


def pack(code):
    return (code.clip(0, LIMIT) << SHIFT).sum(-1, dtype="i4")


def quantize(rgb):
    return pack((rgb * LIMIT + 127) // 255)


def error(a, b):
    diff = a - b
    return (diff * diff).sum(-1, dtype="i4")


def refine(pixels, reference, data):
    words = np.frombuffer(data, "<u4").reshape(-1, 2).copy()
    prior = error(pixels, reference)
    best = prior.sum(1, dtype="i4")
    peak = prior.max(1)
    total = pixels.sum(1, dtype="i4")

    def fit(a, b):
        for step in range(3):
            left = np.maximum(a, b)
            right = np.minimum(a, b)
            u, v = expand(left), expand(right)
            palette = (u, v, (2 * u + v) // 3, (u + 2 * v) // 3)
            index = np.zeros(prior.shape, "i4")
            score = error(pixels, u[:, None])
            for i in range(1, 4):
                d = error(pixels, palette[i][:, None])
                index[d < score] = i
                np.minimum(score, d, out=score)
            cost = score.sum(1, dtype="i4")
            # Strict ordering selects the four-colour opaque mode. Ties
            # leave the original encoding or an earlier improvement alone.
            keep = (left > right) & (cost < best) & (score.max(1) <= peak)
            words[keep, 0] = left[keep] | (right[keep] << 16)
            words[keep, 1] = (index[keep] << BITS).sum(1, dtype="u4")
            best[keep] = cost[keep]
            if step == 2:
                break
            # Solve 3*pixel = (3-w)*a + w*b for both RGB endpoints.
            # With 16 pixels, the normal equations fit into signed i32.
            # A constant assignment has zero determinant and produces
            # two equal codes, which the above test ignores.
            w = WEIGHTS[index]
            s = w.sum(1, dtype="i4")[:, None]
            t = (w * w).sum(1, dtype="i4")[:, None]
            den = (16 * t - s * s).clip(1)
            dot = (pixels * w[..., None]).sum(1, dtype="i4")
            first = t * total - s * dot
            last = first + 3 * (16 * dot - s * total)
            a = quantize((first + den // 2) // den)
            b = quantize((last + den // 2) // den)

    endpoints = words[:, 0].astype("i4")
    fit(endpoints & 65535, (endpoints >> 16) & 65535)
    row = np.arange(len(pixels))
    far = pixels[row, error(16 * pixels, total[:, None]).argmax(1)]
    other = pixels[row, error(pixels, far[:, None]).argmax(1)]
    fit(quantize(far), quantize(other))
    # On skin and plain fabrics an interpolated palette entry can match
    # the mean more closely than any one RGB565 colour.
    mean = (total * LIMIT + 16 * 127) // (16 * 255)
    second = (3 * total * LIMIT + 16 * 127) // (16 * 255) - 2 * mean
    fit(pack(mean), pack(second))
    inset = (far - other + 8) // 16
    fit(quantize(far - inset), quantize(other + inset))
    return words.tobytes()


def encode(image):
    if image.mode != "RGB" or image.width % 4 or image.height % 4:
        raise ValueError("Expected RGB data in whole BC1 blocks")
    stream = BytesIO()
    image.save(stream, format="DDS", pixel_format="DXT1")
    dds = stream.getvalue()
    if dds[84:88] != b"DXT1" or len(dds) != 128 + image.width * image.height // 2:
        raise ValueError("Unexpected BC1 layout")
    stream.seek(0)
    source = blocks(image)
    with Image.open(stream) as baseline:
        reference = blocks(baseline.convert("RGB"))
    parts = [dds[:128]]
    step = 32768
    for start in range(0, len(source), step):
        stop = start + step
        parts.append(
            refine(
                source[start:stop].astype("i4"),
                reference[start:stop].astype("i4"),
                dds[128 + 8 * start : 128 + 8 * stop],
            )
        )
    return b"".join(parts)
