# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "Pillow==13.0.0", "scipy==1.18.1", "embreex==4.4.0.post1"]
# ///
"""Synthetic tests of the pedestrian texture cook. No scene files required."""

import struct
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

import albedo
import bc1
import charts
import numpy as np
from PIL import Image


class Compression(unittest.TestCase):
    @staticmethod
    def errors(source, encoded):
        with Image.open(BytesIO(encoded)) as dds:
            rgb = np.asarray(dds.convert("RGB"), dtype="i4")
            alpha = dds.convert("RGBA").getchannel("A").getextrema()
        if alpha != (255, 255):
            raise ValueError("Transparent pixels in an opaque map")
        h, w, _ = rgb.shape
        square = ((source - rgb) ** 2).sum(axis=2)
        blocks = square.reshape(h // 4, 4, w // 4, 4)
        return blocks.sum(axis=(1, 3)), blocks.max(axis=(1, 3))

    def test_round_trip(self):
        # Span two encoder batches. Include noise, hard edges, flat colours,
        # a dark gradient and the equal-endpoint case in the same image.
        rng = np.random.default_rng(613)
        rgb = rng.integers(0, 256, (516, 1024, 3), dtype="u1")
        rgb[:32] = 0
        rgb[32:64] = 255
        rgb[64:128] = np.arange(1024)[None, :, None] // 16
        rgb[128:160, ::2] = [248, 219, 149]
        rgb[128:160, 1::2] = [21, 22, 21]
        rgb[160:256] = np.repeat(rgb[160:256, ::4], 4, axis=1)
        image = Image.fromarray(rgb)
        baseline = BytesIO()
        image.save(baseline, format="DDS", pixel_format="DXT1")
        original = baseline.getvalue()
        cooked = bc1.encode(image)
        self.assertEqual(len(cooked), len(original))
        self.assertEqual(cooked[:128], original[:128])
        before, peak = self.errors(rgb, original)
        after, worst = self.errors(rgb, cooked)
        self.assertTrue(np.all(after <= before))
        self.assertTrue(np.all(worst <= peak))
        self.assertTrue(np.any(after < before))
        # The final row must be independent of the preceding 32,768 blocks.
        row = bc1.encode(image.crop((0, 512, 1024, 516)))[128:]
        self.assertEqual(row, cooked[128 + 32768 * 8 :])

    def test_unsupported(self):
        for mode, extent in [("RGBA", (8, 8)), ("RGB", (5, 4)), ("L", (8, 8))]:
            with self.subTest(mode=mode, extent=extent), self.assertRaises(ValueError):
                bc1.encode(Image.new(mode, extent))


class Transfer(unittest.TestCase):
    def test_occlusion_and_surface(self):
        # The first patch is on the target surface. The second belongs
        # to an occluder in front of it. The third faces away.
        def quad(x, z):
            return [[x, 0, z], [x + 1, 0, z], [x, 1, z]]

        p = np.array(quad(0, 0) + quad(2, 0) + quad(4, 0), "f4")
        changed = p.copy()
        changed[3:6, 2] += 0.07
        tri = np.arange(9).reshape(3, 3)
        source = albedo.surface(changed, tri)
        target = albedo.surface(p, tri)
        rays = np.array([[x, 0.2, 1] for x in (0.3, 2.3, 4.3, 6.3)], "f4")
        eye = np.array([0, 0, 1], "f4")
        attrs = np.ones((9, 5), "f4") * 0.5
        attrs[:, :3] = [0, 0, 1]
        attrs[6:, 2] = -1
        image = np.full((2048, 2048, 3), [20, 38, 212], "u1")
        xy, rgb, confidence = albedo.samples(
            (rays, eye),
            source,
            target,
            attrs,
            image,
            np.arange(9),
            attrs[:, 3:],
            np.ones(9, bool),
        )
        self.assertEqual(len(xy), 1)
        self.assertTrue(np.allclose(rgb, [[20, 38, 212]]))
        self.assertAlmostEqual(confidence[0], 1.0)

    def test_independent_patches(self):
        side = charts.SIDE
        image = Image.new("RGB", (side, side), (45, 45, 45))
        xy = np.array([[10.5, 13.5], [18.5, 13.5]])
        colours = np.array([[215, 78, 42], [10, 12, 230]])
        tri = np.arange(6).reshape(2, 3)
        uv = (
            np.array([[10, 13], [12, 13], [11, 15], [18, 13], [20, 13], [19, 15]])
            / side
        )
        samples = [(xy, colours, np.full(2, 80.0))]
        out = albedo.solve(image, tri, uv, samples)
        for x, rgb in zip((10, 18), colours):
            for i in (x, x + 1):
                for y in (13, 14):
                    self.assertLessEqual(
                        np.max(abs(np.array(out.getpixel((i, y))) - rgb)), 3
                    )
        self.assertEqual(out.getpixel((14, 13)), (45, 45, 45))
        self.assertEqual(out.getpixel((10, 12)), (45, 45, 45))


class Islands(unittest.TestCase):
    def test_packing(self):
        rng = np.random.default_rng(208)
        sizes = rng.integers(4, 148, (396, 2)).tolist()
        entries = [(i, 0, 0, w, h, False, []) for i, (w, h) in enumerate(sizes)]
        heads = set(range(0, len(sizes), 5))
        first, scale = charts.arrange(entries, heads)
        self.assertEqual((first, scale), charts.arrange(entries, heads))
        charts.check_tiles(entries, heads, first)
        self.assertTrue(any(v[-1] for v in first))
        for i in heads:
            x, y, w, h, u, v, _ = first[i]
            self.assertEqual((x | y | w | h) % 32, 0)
            self.assertEqual([u, v], sizes[i])

    def test_bad_rectangles(self):
        rows = [(i, 0, 0, 24, 24, False, []) for i in range(2)]
        good = (0, 0, 32, 32, 24, 24, 0)
        for text, bad in [
            ("Unaligned", (40, 0, 32, 32, 24, 24, 0)),
            ("Loss of head", (32, 0, 32, 32, 23, 24, 0)),
            ("Overlapping", good),
            ("outside", (2048, 0, 32, 32, 24, 24, 0)),
        ]:
            with self.subTest(violation=text), self.assertRaisesRegex(ValueError, text):
                charts.check_tiles(rows, {0, 1}, [good, bad])
        with self.assertRaisesRegex(ValueError, "guard"):
            charts.check_tiles(rows, {0}, [good, (32, 0, 24, 24, 24, 24, 0)])

    def test_two_scans(self):
        # Two corners of the input atlas have deliberately different colours.
        # Use exactly the head-weight threshold and a model just below it.
        uv = np.array([[2, 2], [26, 2], [2, 22], [64, 2], [109, 2], [64, 16]])
        points = np.zeros((6, 5), dtype="<f4")
        points[:, 3:] = uv / 2048
        order = np.arange(6, dtype="<u4").tobytes()
        source = (
            struct.pack("<3I", 6, 6, 6) + bytes(6 * 12) + points.tobytes() + order * 2
        )
        attr = bytearray(8 * 6)
        attr[7::8] = bytes([179, 0, 0, 178, 178, 178])
        mesh = struct.pack("<9I6H", 6, 6, 0, 14, 14, 0, 0, 0, 0, *range(6)) + attr
        colors = [(237, 183, 122), (14, 39, 68)]
        image = Image.new("RGB", (2048, 2048), colors[0])
        image.paste(colors[1], box=(48, 0, 2048, 2048))
        with TemporaryDirectory() as root:
            path = Path(root) / "test.charts"
            path.write_bytes(source)
            *_, labels = charts.parts(path)
            self.assertEqual(charts.head_charts(mesh, labels), {0})
            cooked, atlas = charts.pack(path, mesh, image)
            for j in range(6):
                u, v = struct.unpack_from("<2h", cooked, 48 + 8 * j)
                self.assertEqual(atlas.getpixel((u // 4, v // 4)), colors[j // 3])
            broken = bytearray(mesh)
            struct.pack_into("<H", broken, 36, 3)
            with self.assertRaisesRegex(ValueError, "span unrelated"):
                charts.pack(path, broken, image)


if __name__ == "__main__":
    unittest.main()
