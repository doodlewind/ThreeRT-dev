#!/usr/bin/env python3
"""run.py HOST NAME [SECONDS]: OUT/NAME/EBOOT.BIN on the PS3 (webMAN, on this network), with the recording, until it says it is done."""
import os, pathlib, subprocess, sys, time

ROOT = pathlib.Path(__file__).resolve().parents[4]
OUT = pathlib.Path(os.environ.get("OUT", ROOT / "out/any-game")).resolve()
host, name, seconds = sys.argv[1], sys.argv[2], int((sys.argv + ["240"])[3])


def device(*args):
    r = subprocess.run([sys.executable, ROOT / "console/ps3/tools/device.py", host, *map(str, args)], capture_output=True, text=True)
    return r.stdout + r.stderr


device("exit"); time.sleep(6)
print(device("ensure", OUT / name / "TILE00001.pkg").strip()[-200:], flush=True)
# The title wants a place to stand in before it starts a script: the runtime's own example world.
for what in ([OUT / "host/scene.pak"], [OUT / "host/shaders", "shaders"], [OUT / "ps3-data"], [OUT / name / "EBOOT.BIN"]):
    print(device("push", "TILE00001", *what).strip()[-200:], flush=True)
device("launch", "TILE00001"); start = time.time(); log = ""
while time.time() - start < seconds:
    time.sleep(5); log = device("log")
    if "app: done" in log or "app: failed" in log:
        break
(OUT / name / "ps3.log").write_text(log); print("\n".join(l[:600] for l in log.split("\n") if "app:" in l)); device("exit")
sys.exit("app: done" not in log)
