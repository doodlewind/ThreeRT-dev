"""Check every completed display interval. A capture never counts as a benchmark."""

import argparse
import bisect
import csv
import json
import math
from pathlib import Path


def summarize(root: Path):
    config = json.loads((root / "command.json").read_text())
    if config["captures"] or config["command"].get("record"):
        raise ValueError("Screenshot run is not a performance measurement")
    windows = []
    events = []
    clock = None
    boot = None
    active = {}
    counters = []
    hardware = []
    clocks = set()
    last_step = 0
    for line in (root / "events.jsonl").read_text().splitlines():
        sample = json.loads(line)
        e = sample["engine"]
        if boot is None:
            boot = sample["boot"]
        if (
            sample["error"]
            or not boot
            or sample["boot"] != boot
            or sample["nativeBuild"] != config["id"]
            or e["tag"] != config["tag"]
        ):
            raise ValueError("Guest error, reboot or input changed")
        if (
            e["stage"] != "walking"
            or e["renderer"] != "sceGxm"
            or e["resolution"] != [960, 544]
            or e["clip"]
        ):
            raise ValueError("Stage or resolution changed")
        if clock is None:
            clock = e["timeUs"]
        if e["panelCount"] != e["vcount"] % 65536:
            raise ValueError("Panel count no longer agrees with the unwrapped count")
        if counters and (
            e["vcount"] <= counters[-1]
            or sample["frame"] <= events[-1][1]
            or e["inputStep"] < last_step
        ):
            raise ValueError("Out-of-order telemetry")
        last_step = e["inputStep"]
        counters.append(e["vcount"])
        # Device sensors report independently of the presentation callback.
        # A missing battery sample must never discard a display interval.
        if sample["telemetry"] is not None:
            hardware.append(sample["telemetry"])
        clocks.add(tuple(e["clocks"]))
        walk, player, sky = e["walk"], e["walk"]["player"], e["walk"]["weather"]
        state = [
            round((e["timeUs"] - clock) * 1e-6, 4),
            sample["frame"],
            *(player[k] for k in ("x", "y", "z", "yaw", "speed", "cycle")),
            *(float(sky[k]) for k in ("hour", "rain", "wet", "cover", "street", "lamp", "seconds")),
            walk["tour"],
            walk["stop"],
            e["batch"]["triangles"],
            e["batch"]["mirror"],
            e["batch"]["calls"],
            walk["us"],
        ]
        events.append(state)
        w = e.get("window")
        if not w or w["frame"] in active:
            continue
        active[w["frame"]] = True
        if w["frames"] != 120 or w["flips"] != w["frames"] or w["early"]:
            raise ValueError(f"Unconfirmed buffer or vblank at frame {w['frame']}")
        if not windows and w["frame"] - events[0][1] > 120:
            raise ValueError("First display window is missing")
        if windows and windows[-1]["frame"] + 120 != w["frame"]:
            raise ValueError(f"Missing display intervals before frame {w['frame']}")
        gaps = w["intervals"]
        if (
            len(gaps) != 120
            or sum(gaps) != w["us"]
            or min(gaps) <= 0
            or max(gaps) != w["max"]
        ):
            raise ValueError("Invalid frame times")
        if abs(1e6 * w["flips"] / sum(gaps) - w["fps"]) > 0.001:
            raise ValueError("Frame timestamps differ from counter")
        windows.append(w)
    if not windows:
        raise ValueError("No complete windows")
    if last_step != len(config["command"].get("sequence", [])):
        raise ValueError("Incomplete pad sequence")
    durations = [x for w in windows for x in w["intervals"]]
    times = [0]
    for delta in durations:
        times.append(times[-1] + delta)
    if times[-1] / 1e6 < config["duration"] - 5.5:
        raise ValueError("Truncated measurement")

    def rolling(seconds):
        span = seconds * 1_000_000
        if times[-1] < span:
            return None
        # For (start, start+span], a local minimum always occurs just as
        # the left edge crosses a displayed frame. Check every such start.
        count, start = min(
            (bisect.bisect_right(times, t + span) - 1 - i, t)
            for i, t in enumerate(times)
            if t + span <= times[-1]
        )
        return {"fps": count / seconds, "start_s": round(start / 1e6, 4)}

    ranks = sorted(durations)
    p = lambda q: ranks[math.ceil(q * len(ranks)) - 1] / 1000
    if not hardware:
        raise ValueError("No battery or memory samples in this run")
    battery = [h["batteryTempCentiC"] / 100 for h in hardware]
    memory = [h["freeMemoryBytes"] for h in hardware if h["freeMemoryResult"] == 0]
    result = {
        "name": root.name,
        "nativeBuild": config["id"],
        "command": config["command"],
        "resolution": [960, 544],
        "displayed": len(durations),
        "seconds": times[-1] / 1e6,
        "fps": round(len(durations) * 1e6 / times[-1], 4),
        "min120": round(min(w["fps"] for w in windows), 4),
        "worst1": rolling(1),
        "worst10": rolling(10),
        "p50_ms": p(0.5),
        "p95_ms": p(0.95),
        "p99_ms": p(0.99),
        "longest_ms": p(1),
        "vblanks": sum(w["vblanks"] for w in windows),
        "panel_wraps": counters[-1] // 65536 - counters[0] // 65536,
        "input_steps": last_step,
        "clocks_mhz": sorted(clocks),
        "battery_c": {
            "start": battery[0],
            "end": battery[-1],
            "min": min(battery),
            "max": max(battery),
        },
        "min_free_bytes": {k: min(m[k] for m in memory) for k in memory[0]}
        if memory
        else None,
        "over2": sum(w["over2"] for w in windows),
        "median_triangles": sorted(e[-4] for e in events)[len(events) // 2],
        "max_triangles": max(e[-4] for e in events),
        "tours": sum(
            (e[15] >= 0 and (not i or events[i - 1][15] < 0))
            for i, e in enumerate(events)
        ),
        "peak_work_us": max(w["workMaxUs"] for w in windows),
        "avg_update_us": round(sum(w["cpuUs"] for w in windows) / len(windows)),
        "avg_tsn_us": round(sum(e[-1] for e in events) / len(events)),
    }
    if len(hardware) != len(events):
        result["sensor_samples"] = {
            "available": len(hardware),
            "missing": len(events) - len(hardware),
        }
    if "gc" in windows[0]:
        # Counters run for the life of the app. Only subtract complete
        # reports from the same boot and profile. Peaks include window one.
        first, last = windows[0]["gc"], windows[-1]["gc"]
        if any(w["gc"]["nurseryKiB"] != first["nurseryKiB"] for w in windows):
            raise ValueError("Changed nursery during a timed run")
        elapsed = (times[-1] - windows[0]["us"]) * 1e-6
        delta = {k: last[k] - first[k] for k in ("minor", "major", "late", "turns")}
        if min(delta.values()) < 0:
            raise ValueError("GC counters ran backwards")
        result["gc"] = {
            "nursery_kib": first["nurseryKiB"],
            "counter_span_s": round(elapsed, 6),
            **delta,
            "peak_turn_us": max(w["peakGcUs"] for w in windows),
            "peak_update_us": max(w["peakTsnUs"] for w in windows),
            "mean_turn_us_per_flip": round(
                sum(w["gcUs"] for w in windows) / len(windows), 2
            ),
            "min_used_bytes": min(w["gc"]["usedBytes"] for w in windows),
            "max_used_bytes": max(w["gc"]["usedBytes"] for w in windows),
        }
    result["passed"] = (
        result["fps"] > 30
        and result["min120"] > 30
        and not result["over2"]
        and (not result["worst1"] or result["worst1"]["fps"] > 30)
        and (not result["worst10"] or result["worst10"]["fps"] > 30)
    )
    with (root / "frames.csv").open("w") as file:
        rows = csv.writer(file)
        rows.writerow(("frame", "end_us", "time_us"))
        rows.writerows(
            (windows[0]["frame"] - 119 + i, times[i + 1], d)
            for i, d in enumerate(durations)
        )
    with (root / "route.csv").open("w") as file:
        rows = csv.writer(file)
        rows.writerow(
            [
                "s",
                "frame",
                "x",
                "y",
                "z",
                "yaw",
                "speed",
                "cycle",
                "hour",
                "rain",
                "wet",
                "cover",
                "street",
                "lamp",
                "seconds",
                "tour",
                "stop",
                "triangles",
                "mirror",
                "calls",
                "tsn_us",
            ]
        )
        rows.writerows(events)
    (root / "timing.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument(
        "paths", nargs="+", type=Path, help="walk.ts directory or redirected log"
    )
    args.add_argument(
        "--require-pass",
        action="store_true",
        help="Fail after writing all results if any run misses the display target",
    )
    opts = args.parse_args()
    passed = True
    for f in opts.paths:
        result = summarize(f if f.is_dir() else Path(f.read_text().splitlines()[0]))
        print(json.dumps(result, ensure_ascii=False))
        passed = passed and result["passed"]
    if opts.require_pass and not passed:
        raise SystemExit(1)
