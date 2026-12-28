"""Check for shimmer in successive *uncompressed* frames of the paused game.

Run with the ordinary USB guest. Do not use these captures for timing.
The camera settles with automatic geometry detail enabled in each view.
Use --portraits to check one close-up of each pedestrian model.
"""

import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BYTES = 960 * 544 * 3
FRAMES = 16


def run(tool, *args):
    cmd = ["bun", f"vita/{tool}.ts", *map(str, args)]
    log = subprocess.check_output(cmd, cwd=ROOT, text=True)
    return Path(log.splitlines()[0])


def reset():
    start = {"stop": 1, "buttons": 16896, "seconds": 0.24}
    return run("walk", "lightcheck", json.dumps(start), 1.2)


def sample(label, stop, buttons, device, portrait=None):
    controls = {"stop": stop, "buttons": buttons, "seconds": 0.24}
    if portrait is not None:
        controls.update(portrait=portrait, range=1.05, orbit=0)
    delay = 3.65 if portrait is not None else 3.5
    clip = run("record", "tour", FRAMES, delay, json.dumps(controls))
    capture = json.loads(clip.with_suffix(".status.json").read_text())
    state = capture["s"]
    scene = state["engine"]
    assert state["nativeBuild"] == device
    command = capture["data"]
    assert command.get("portrait") == portrait
    assert all(command[key] == value for key, value in controls.items())
    assert not any(k in command for k in ("detail", "budget", "nursery"))
    assert not scene["pose"]["map"] and not scene["pose"]["rate"]
    assert scene["pose"]["view"] == stop and not scene["walk"]["classic"]
    sky = scene["walk"]["weather"]
    assert scene["walk"]["paused"]
    if portrait is None:
        assert sky["wet"] > 0.50 and scene["batch"]["mirror"] > 0
    else:
        assert scene["pose"]["fov"] == 37 and scene["batch"]["crowd"] >= 14_300
    ticks = json.loads(clip.with_suffix(".time.json").read_text())
    assert len(ticks) == FRAMES
    assert [t[0] - ticks[0][0] for t in ticks] == list(range(FRAMES))
    data = clip.with_suffix(".raw").read_bytes()
    assert len(data) == FRAMES * BYTES, "Use the normal USB guest for lossless RGB"
    digests = [
        hashlib.sha256(data[p : p + BYTES]).hexdigest()
        for p in range(0, len(data), BYTES)
    ]
    distinct = len(set(digests))
    print(label, len(digests), "frames,", distinct, "distinct", flush=True)
    result = {
        "label": label,
        "stop": stop,
        "command": capture["data"],
        "firstFrame": ticks[0][0],
        "lastFrame": ticks[-1][0],
        "weather": sky,
        "triangles": scene["batch"]["triangles"],
        "reflection": scene["batch"]["mirror"],
        "unique": distinct,
        "sha256": digests,
    }
    if portrait is not None:
        # Keep the full-frame result. Also localize a possible change
        # to the central window used for the matching video review.
        x0, y0, x1, y1 = 330, 126, 630, 392
        result["crop"] = [x0, y0, x1, y1]
        result["cropSha256"] = [
            hashlib.sha256(
                b"".join(
                    data[p + (y * 960 + x0) * 3 : p + (y * 960 + x1) * 3]
                    for y in range(y0, y1)
                )
            ).hexdigest()
            for p in range(0, len(data), BYTES)
        ]
        result["portrait"] = portrait
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--portraits", action="store_true", help="Test all four textured heads"
    )
    portraits = parser.parse_args().portraits
    group = "steady-faces" if portraits else "steady"
    directory = reset().parent / f"{group}-{time.time_ns() // 1_000_000}"
    directory.mkdir()
    print(directory, flush=True)
    build = directory.parent.name
    try:
        if portraits:
            # START pauses the street clock once. Teleporting resets the
            # player's position without toggling the paused state.
            results = [
                sample(f"face-{i}", 1, 262144 | (8 if i == 1 else 0), build, i)
                for i in (1, 2, 3, 9)
            ]
        else:
            results = [
                sample("night", 7, 524288 | 8, build),
                sample("arcade", 2, 524288, build),
                sample("rain", 1, 1048576, build),
            ]
        receipt = {
            "id": build,
            "format": "rgb24",
            "width": 960,
            "height": 544,
            "views": results,
        }
        (directory / "result.json").write_text(json.dumps(receipt, indent=2) + "\n")
        assert all(r["unique"] == 1 for r in results), "Paused frames changed"
    finally:
        reset()


if __name__ == "__main__":
    main()
