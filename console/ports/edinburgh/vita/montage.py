"""Join Vita takes. Validate every source and output packet against the display counter."""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

CLOCK = 60000
TICK = 1001


def probe(path):
    info = json.loads(
        subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=codec_name,width,height,time_base:packet=pts,duration",
                "-of",
                "json",
                path,
            ]
        )
    )
    s = info["streams"][0]
    if (s["width"], s["height"], s["codec_name"], s["time_base"]) != (
        960,
        544,
        "h264",
        "1/60000",
    ):
        raise ValueError(f"Unexpected clip format in {path}")
    return [int(p["pts"]) for p in info["packets"]]


def join(out, logs):
    lines = ["ffconcat version 1.0"]
    report = {"display": [960, 544], "timebase": CLOCK, "tick": TICK, "clips": []}
    timeline = []
    offset = 0
    for log in logs:
        stem = Path(log.read_text().splitlines()[0])
        clip = stem.with_suffix(".mp4")
        metadata = json.loads(stem.with_suffix(".status.json").read_text())
        device = metadata["s"]
        if (
            report.setdefault("nativeBuild", device["nativeBuild"])
            != device["nativeBuild"]
        ):
            raise ValueError("Mismatched capture builds")
        samples = json.loads(stem.with_suffix(".time.json").read_text())
        if len(samples) != metadata["data"]["record"]:
            raise ValueError("Truncated take")
        base = samples[0]
        frames = []
        for i, (frame, blank, time) in enumerate(samples):
            if frame != base[0] + i or (
                i and (time <= samples[i - 1][2] or blank <= samples[i - 1][1])
            ):
                raise ValueError(f"Discontinuity in {clip} at {i}")
            frames.append((blank - base[1]) * TICK)
        if probe(clip) != frames:
            raise ValueError(f"Source timestamps differ in {clip}")
        if "'" in str(clip) or "\n" in str(clip):
            raise ValueError("Invalid clip path")
        duration = frames[-1] + TICK
        # ffconcat stores each duration in whole microseconds. Rounding the
        # lengths independently introduces a one-tick drift on longer edits.
        # Difference the rounded *boundaries* to keep every start within 0.5 us.
        start_us = (offset * 1_000_000 + CLOCK // 2) // CLOCK
        end_us = ((offset + duration) * 1_000_000 + CLOCK // 2) // CLOCK
        lines.extend(
            [
                f"file '{clip.resolve()}'",
                f"duration {(end_us - start_us) / 1_000_000:.6f}",
            ]
        )
        report["clips"].append(
            {
                "shot": log.stem,
                "start": offset,
                "frames": len(frames),
                "portraitCamera": metadata["data"].get("portrait"),
                "input": {k: v for k, v in metadata["data"].items() if k != "tag"},
                "firstFrame": base[0],
                "vblanks": [b - base[1] for _, b, _ in samples],
            }
        )
        timeline.extend(t + offset for t in frames)
        offset += duration
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as folder:
        f = Path(folder) / "cuts.txt"
        f.write_text("\n".join(lines) + "\n")
        tmp = f.with_suffix(".mp4")
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                f,
                "-c:v",
                "copy",
                "-video_track_timescale",
                str(CLOCK),
                "-movflags",
                "+faststart",
                tmp,
            ],
            check=True,
        )
        if probe(tmp) != timeline:
            raise ValueError("Output timestamps do not preserve source cadence")
        subprocess.run(
            ["ffmpeg", "-xerror", "-v", "error", "-i", tmp, "-f", "null", "-"],
            check=True,
        )
        tmp.replace(out)
    report.update({"frames": len(timeline), "seconds": offset / CLOCK})
    out.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n")
    print(
        f"{out}: {len(logs)} takes, {len(timeline)} verified frames, {offset / CLOCK:.3f} s"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument(
        "logs", nargs="+", type=Path, help="Redirected logs from vita/record.ts"
    )
    args = parser.parse_args()
    join(args.out, args.logs)
