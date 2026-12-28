"""What somebody with a pad reads over the picture, from the `words` of an app (declare.ts): a line when the picture is first
there, and behind Select a page with all buttons, how things are, and a plan of the ground. All of it is laid out here, for the
pixels of one display. words.ts says when it shows.

A console's packer gives the names that its buttons have, by those of a standard pad.
"""
from pathlib import Path

import numpy as np

import bodies

# Geist, under the SIL Open Font License.
FONTS = Path(__file__).resolve().parents[3] / "macos/ThreeRT/Resources/fonts"
SPACE = 1280, 720                   # what quads count in: console/ps3/native/scene.h
MOST = 480                          # quads at a time, and how many of those are for what a game says and for the plan: words.ts
SAID, MARKS = 64, 8
CODES = range(32, 127)
STONE, LAMP, MUTED = (0.95, 0.925, 0.88), (0.92, 0.72, 0.46), (0.6, 0.59, 0.56)
INK, LINE, PLAN = (0.05, 0.053, 0.06), (0.24, 0.24, 0.25), (0.12, 0.115, 0.108)
OPEN = "Select"                     # the button of the page
ARROWS = {"↑": "Up", "↓": "Down", "←": "Left", "→": "Right"}


class Sheet:
    """Small pictures of how much ink there is, 0 to 255, side by side in a square one."""

    def __init__(self):
        self.parts, self.at = [], []

    def add(self, ink):
        self.parts.append(np.asarray(ink, "u1"))
        return len(self.parts) - 1

    def pack(self):
        size = 128
        while not self.place(size):
            size *= 2
        out = np.zeros((size, size), "u1")
        for (x, y), part in zip(self.at, self.parts):
            out[y:y + part.shape[0], x:x + part.shape[1]] = part
        return out

    def place(self, size):
        x, y, row = 0, 0, 0
        self.at = [(0, 0)] * len(self.parts)
        for n in sorted(range(len(self.parts)), key=lambda n: -len(self.parts[n])):
            h, w = self.parts[n].shape
            if x + w > size:
                x, y, row = 0, y + row, 0
            if w > size or y + h > size:
                return False
            # A row of nothing between two, for a picture that is drawn a little smaller or larger.
            self.at[n], x, row = (x, y), x + w + 1, max(row, h + 1)
        return True


class Page:
    """Quads of one sheet, for a display of so many pixels: `size`."""

    def __init__(self, sheet, size):
        from PIL import ImageFont

        self.sheet, self.size, self.by, self.quads = sheet, size, min(size[0] / SPACE[0], size[1] / SPACE[1]), []
        self.fonts = {name: ImageFont.truetype(FONTS / file, round(high * self.by)) for name, file, high in
                      [("plain", "Geist-Regular.ttf", 24), ("bold", "Geist-SemiBold.ttf", 24), ("title", "Geist-SemiBold.ttf", 52)]}

    def pixel(self, x, y):
        return round(x * self.size[0] / SPACE[0]), round(y * self.size[1] / SPACE[1])

    def letters(self, text, font="plain"):
        """The picture of a word, and where that is from the place where it begins on its line, in pixels."""
        from PIL import Image, ImageDraw

        left, top, right, bottom = self.fonts[font].getbbox(text, anchor="ls")
        image = Image.new("L", (max(1, right - left), max(1, bottom - top)))
        ImageDraw.Draw(image).text((-left, -top), text, 255, self.fonts[font], anchor="ls")
        return image, left, top

    def wide(self, text, font="plain"):
        return self.fonts[font].getlength(text) * SPACE[0] / self.size[0]

    def put(self, part, x, y, w, h, ink, much=1):
        """x to h in pixels."""
        self.quads.append((part, x, y, w, h, *ink, much))

    def text(self, text, x, y, ink, font="plain", shade=False):
        """Its line is at y. Returns where the next word begins. `shade`: on the picture itself it needs an edge."""
        image, left, top = self.letters(text, font)
        px, py = self.pixel(x, y)
        part = self.sheet.add(image)
        if shade:
            self.put(part, px + left + 1, py + top + 2, *image.size, INK, 0.8)
        self.put(part, px + left, py + top, *image.size, ink)
        return x + self.wide(text, font)

    def box(self, part, x, y, w, h, ink, much=1):
        (x0, y0), (x1, y1) = self.pixel(x, y), self.pixel(x + w, y + h)
        self.put(part, x0, y0, x1 - x0, max(1, y1 - y0), ink, much)

    def corners(self, part, whole=True):
        """Where a part is in the sheet, 0 to 1: all of it, or its middle for one that is the same everywhere."""
        (x, y), (h, w), size = self.sheet.at[part], self.sheet.parts[part].shape, self.across
        return [x / size, y / size, (x + w) / size, (y + h) / size] if whole else [(x + w / 2) / size, (y + h / 2) / size] * 2

    def numbers(self, solid):
        """x, y, width and height in SPACE, two corners in the sheet, then the ink: scene.h."""
        sx, sy = SPACE[0] / self.size[0], SPACE[1] / self.size[1]
        return [[x * sx, y * sy, w * sx, h * sy, *self.corners(part, part != solid), *ink] for part, x, y, w, h, *ink in self.quads]


def buttons(controls, names):
    """What a device has of these: what its buttons are called, and what they do."""
    out = []
    for control in controls:
        keys = [names.get(key) for key in control["keys"]]
        if OPEN not in control["keys"] and any(keys):
            out.append((" / ".join(k for k in keys if k), control["label"][:1].upper() + control["label"][1:]))
    return out


def plan(clear, step, most):
    """Where somebody can stand, as a picture of no more than `most` pixels: how much ink, pixels to a metre, and where it begins
    in the squares."""
    from PIL import Image

    j, i = np.nonzero(clear)
    spare = int(np.ceil(1.5 / step))
    (x0, x1), (y0, y1) = ((max(0, v.min() - spare), min(n, v.max() + 1 + spare)) for v, n in ((i, clear.shape[1]), (j, clear.shape[0])))
    some = clear[y0:y1, x0:x1].astype("f4")
    by = min(most[0] / some.shape[1], most[1] / some.shape[0])
    soft = np.asarray(Image.fromarray(some * 255).resize([max(1, round(n * by)) for n in some.shape[::-1]], Image.Resampling.BOX), "f4") / 255
    edge = np.hypot(*np.gradient(np.pad(soft, 1)))[1:-1, 1:-1]
    return np.rint((0.24 * soft + 1.1 * edge).clip(0, 0.75) * 255).astype("u1"), by / step, (x0, y0)


def written(app, names, size, ground):
    """The numbers of words.ts, and the sheet. `ground` is that of dress.py."""
    words, sheet = app["words"], Sheet()
    solid = sheet.add(np.full((4, 4), 255))
    y, x = np.mgrid[:32, :32]
    dot = sheet.add((255 * (15.5 - np.hypot(x - 15.5, y - 15.5)).clip(0, 1)))
    line, page = Page(sheet, size), Page(sheet, size)
    short, more = buttons(words["controls"], names), buttons(words["more"], names)
    at = 48
    for key, label in [*short, (names[OPEN], "More")]:
        at = line.text(label, line.text(key, at, 676, LAMP, "bold", True) + 8, 676, STONE, shade=True) + 28

    page.box(solid, 0, 0, *SPACE, INK, 0.86)
    page.text(words["title"], 88, 112, STONE, "title")
    if words["under"]:
        page.text(words["under"], 88, 146, LAMP)
    page.box(solid, 88, 166, 1104, 1, LINE)
    rows = [*short, *more]
    column = 88 + max(148, *(page.wide(key, "bold") + 24 for key, _ in rows))
    for n, (key, label) in enumerate(rows):
        y = 206 + n * min(33, 420 / max(1, len(rows) - 1))
        page.text(key, 88, y, LAMP, "bold")
        page.text(label, column, y, STONE)
    page.text("Back", page.text(names[OPEN], 88, 676, LAMP, "bold") + 8, 676, MUTED)
    # The plan to the right of that, as large as there is room, and below it what the game says.
    given, data = ground
    left, top = max(610, max(column + page.wide(label) for _, label in rows) + 40), 190
    (px, py), room = page.pixel(left, top), page.pixel(1192 - left, 330)
    ink, by, (i0, j0) = plan(data & 1, given["step"], room)
    high, wide = ink.shape
    page.put(solid, px, py, wide, high, PLAN)
    page.put(sheet.add(ink), px, py, wide, high, STONE)
    glyphs = []
    for code in CODES:
        image, x, y = page.letters(chr(code))
        glyphs.append((sheet.add(image), x, y, *image.size, round(page.fonts["plain"].getlength(chr(code)))))

    image = sheet.pack()
    line.across = page.across = len(image)
    if len(page.quads) + SAID + MARKS > MOST:
        raise SystemExit(f"{len(page.quads)} quads for the page: there is room for {MOST - SAID - MARKS}")
    sx, sy = SPACE[0] / size[0], SPACE[1] / size[1]
    # Where the world's x and z are 0 on the display.
    from_ = [a - (o - 0.5) * given["step"] for a, o in ((given["from"][0], -i0), (given["from"][1], -j0))]
    head = [len(line.quads), len(page.quads), left, (py + high) * sy + 34, by * sx, by * sy, px * sx - from_[0] * by * sx, py * sy - from_[1] * by * sy, px * sx, py * sy, (px + wide) * sx, (py + high) * sy]
    table = [[x * sx, y * sy, w * sx, h * sy, *page.corners(part), far * sx] for part, x, y, w, h, far in glyphs]
    return [head, page.corners(dot), [STONE, LAMP, INK], table, line.numbers(solid), page.numbers(solid)], image


def cook(out, app, names, size, ground, order="<"):
    """words.bin, for a machine with its numbers in this order. Returns the sheet, [n, n], or None for an app without words. That has
    the file too: a console may still have the one of another."""
    if "words" not in app:
        Path(out).write_bytes(bodies.numbers(order, [0]))
        return None
    numbers, image = written(app, names, size, ground)
    Path(out).write_bytes(bodies.numbers(order, *numbers))
    return image
