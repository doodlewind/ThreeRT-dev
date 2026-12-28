"""Sample potential visibility around the public paths, using actual scene intersections."""

import time

import numpy as np
from city import CACHE, City, grid, street


def save_hits(path, data):
    # A cancelled survey can resume from complete probes.
    part = path.with_suffix(".part")
    data.tofile(part)
    part.replace(path)


def on_steps(x, y):
    return -47 < x < -44 and 332 < y < 357


def eyes():
    scene = street()
    court = scene["court"]
    info, ground = grid("ground")
    pi, heights = grid("paving-height")
    for y in range(290, 375, 3):
        for x in range(-67, 68, 3):
            h = heights[(y - pi["oy"]) * pi["scale"], (x - pi["ox"]) * pi["scale"]]
            i = (x - info["ox"]) * info["scale"]
            j = (y - info["oy"]) * info["scale"]
            z = ground[j, i] if 0 <= j < len(ground) and 0 <= i < ground.shape[1] else 0
            if on_steps(x, y):
                z = scene["terrain"][round((y - court["start"]) / 0.025)]
            if not z and not h:
                continue
            yield (x, y, (z or 70 + h * 0.001) + 1.68)


def cube(size):
    x, y = np.mgrid[:size, :size].astype("f4") * (2 / size) + (1 / size - 1)
    z = np.ones_like(x)
    a = np.stack([x, y, z], -1).reshape(-1, 3)
    return np.concatenate(
        [a, -a, a[:, [2, 0, 1]], -a[:, [2, 0, 1]], a[:, [1, 2, 0]], -a[:, [1, 2, 0]]]
    )


def sample(city):
    directory = CACHE / "visibility"
    directory.mkdir(exist_ok=True)
    sites = np.array(list(eyes()), "f4")
    np.save(directory / "eyes", sites)
    dirs = cube(256)
    origins = np.empty_like(dirs)
    scene = city.scene()
    start = time.perf_counter()
    print("Sampling", len(sites), "sites")
    for i, eye in enumerate(sites):
        file = directory / f"{i}.bin"
        if file.exists():
            continue
        origins[:] = eye
        hit = scene.run(origins, dirs)
        ids = np.unique(hit[hit >= 0])
        save_hits(file, ids.astype("<i4"))
        if i % 100 == 0:
            print(i, len(ids), round(time.perf_counter() - start, 1), "s")


if __name__ == "__main__":
    sample(City())


def sample_detail(args):
    shard, workers = args
    directory = CACHE / "detail"
    directory.mkdir(exist_ok=True)
    c = City()
    scene = c.scene()
    info, ground = grid("ground")
    dirs = cube(704)
    origins = np.empty_like(dirs)
    sites = np.load(CACHE / "visibility/eyes.npy")
    start = time.monotonic()
    for i, eye in enumerate(sites):
        if i % workers != shard:
            continue
        x, y = np.rint((eye[:2] - [info["ox"], info["oy"]]) * info["scale"]).astype(int)
        if not on_steps(*eye[:2]) and not (
            0 <= x < info["width"] and 0 <= y < info["height"] and ground[y, x] > 0
        ):
            continue
        file = directory / f"{i}.bin"
        if file.exists():
            continue
        origins[:] = eye
        hit = scene.run(origins, dirs)
        ids, count = np.unique(hit[hit >= 0], return_counts=True)
        save_hits(file, np.column_stack((ids, count)).astype("<u4"))
        if (i // workers) % 40 == 0:
            print(
                "detail", i, len(ids), round(time.monotonic() - start), "s", flush=True
            )


def sky_sites():
    # Maintain comparable angular sampling over a broad flight envelope.
    for z, step, rx, ry in [
        (7, 6, 78, 48),
        (16, 9, 90, 63),
        (29, 12, 108, 84),
        (48, 18, 144, 108),
        (80, 30, 210, 150),
    ]:
        for x in range(-rx, rx + 1, step):
            for y in range(328 - ry, 329 + ry, step):
                yield (x, y, 87.0 + np.clip(0.025 * x, -3.0, 3.0) + z, step)


def sample_air(args):
    shard, workers = args
    folder = CACHE / "air"
    folder.mkdir(exist_ok=True)
    info = np.array(list(sky_sites()), "f4")
    if not shard:
        np.save(folder / "probes", info)
        print("Air:", len(info), "sites", flush=True)
    city = City()
    scene = city.scene()
    dirs = cube(512)
    origins = np.empty_like(dirs)
    start = time.monotonic()
    for i in range(shard, len(info), workers):
        path = folder / f"{i}.bin"
        if path.exists():
            continue
        origins[:] = info[i, :3]
        hit = scene.run(origins, dirs)
        ids, counts = np.unique(hit[hit >= 0], return_counts=True)
        save_hits(path, np.column_stack((ids, counts)).astype("<u4"))
        if not shard and (i // workers) % 30 == 0:
            print("air", i, len(ids), round(time.monotonic() - start), "s", flush=True)
