#!/usr/bin/env python3
"""Build a native PS3 title from a TypeScript app.

    native.py --out OUT [--app app.ts | --play game.ts] --appid RTBL00001 [--title T --icon I --pkg [--data DIR]]

The app is a walk through a prepared scene (console/still/app/walk.ts) if there is none. --play has a game's own script in the
place of that walk. tsn compiles the app to C on this machine; the console toolchain runs in its
container. OUT/EBOOT.BIN is the executable, OUT/APPID.pkg the installer: with
the files of DIR beside the program, or without any for a console that gets them
from device.py.
"""
import argparse
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys

PS3 = pathlib.Path(__file__).resolve().parents[1]
STILL = PS3.parent / "still/app"
IMAGE = os.environ.get("PS3DEV_IMAGE", "hldtux/ps3dev:latest")
TSN = pathlib.Path(os.environ.get("TSN_BIN", "~/.local/bin/tsn")).expanduser()
TSN_HOME = pathlib.Path(os.environ.get("TSN_HOME", "~/.tsn")).expanduser()
VERSION = "0.5.2"


def run(command, **options):
    if subprocess.run([str(c) for c in command], **options).returncode:
        sys.exit("failed: " + " ".join(str(c) for c in command[:3]))


def check():
    version = subprocess.run([TSN, "--version"], capture_output=True, text=True).stdout.strip()
    if version != f"tsn {VERSION}":
        sys.exit(f"tsn {VERSION} expected, found {version or 'none'}")


def runtime(out, console=PS3):
    """The stock runtime headers with the port of a console applied: this one, or that of console/vita."""
    patch = console / f"aot/tsn-{VERSION}.patch"
    key = hashlib.sha256(patch.read_bytes()).hexdigest()
    rt = out / "tsn/rt"
    stamp = rt / ".stamp"
    if not stamp.exists() or stamp.read_text() != key:
        shutil.rmtree(rt.parent, ignore_errors=True)
        shutil.copytree(TSN_HOME / "rt", rt, ignore=shutil.ignore_patterns("prof"))
        run(["patch", "-s", "-p1", "-d", rt, "-i", patch])
        for name in ("tsn2_console_host.h",):
            shutil.copy(PS3 / "aot" / name, rt / name)
        stamp.write_text(key)
    return rt


def script(out, app, play):
    """An app as one script. `play` is a game's own module, for console/still/app/player.ts, in the place of an app."""
    if play:
        app = out / "entry.ts"
        app.write_text(f'import {{ run }} from {json.dumps(str(STILL / "player.ts"))}\nimport play from {json.dumps(str(play.resolve()))}\n\nrun(play)\n')
    if app.suffix != ".ts":
        return app
    one = out / "script.js"
    run(["node", PS3.parent / "state/bundle.ts", app, one])
    return one


def compile_app(out, app, *kind):
    lib = out / "tsn/lib"
    if not lib.exists():
        shutil.copytree(TSN_HOME / "lib", lib)
    shutil.copy(PS3 / "aot/host.ts", lib / "node/wasi.ts")
    raw = out / "app.raw.c"
    env = dict(os.environ, TSN_LIB=str(lib), TSN_OUT=str(raw), TSN_NO_TELEMETRY="1", DO_NOT_TRACK="1", TSN_NO_TYPECHECK="1")
    run([TSN, "build", app], env=env, cwd=out)
    new = out / "app.new.c"
    run([sys.executable, PS3 / "aot/unit.py", raw, new, *kind])
    target = out / "app.c"
    if not target.exists() or target.read_bytes() != new.read_bytes():
        new.replace(target)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", type=pathlib.Path, required=True)
    p.add_argument("--app", type=pathlib.Path, default=STILL / "walk.ts")
    p.add_argument("--play", type=pathlib.Path)
    p.add_argument("--appid", required=True)
    p.add_argument("--title", default="ThreeRT")
    p.add_argument("--icon", type=pathlib.Path)
    p.add_argument("--pkg", action="store_true")
    p.add_argument("--data", type=pathlib.Path)
    a = p.parse_args()
    out = a.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    check()
    runtime(out)
    compile_app(out, script(out, a.app.resolve(), a.play))
    icon = "$PS3DEV/bin/ICON0.PNG"
    if a.icon:
        shutil.copy(a.icon, out / "icon.png")
        icon = "/out/icon.png"
    make = f"make -s -j8 --no-print-directory -f /ps3/native/Makefile OUT=/out RT=/out/tsn/rt APP_C=/out/app.c APPID={a.appid} "
    make += f"TITLE='{a.title}' ICON={icon} {'pkg' if a.pkg else 'all'}"
    mounts = ["-v", f"{PS3}:/ps3:ro", "-v", f"{out}:/out"]
    if a.data:
        mounts += ["-v", f"{a.data.resolve()}:/data:ro"]
        make += " DATA=/data"
    run(["docker", "run", "--rm", *mounts, IMAGE, "bash", "-c", make])
    print(out / "EBOOT.BIN", (out / "EBOOT.BIN").stat().st_size >> 10, "KiB")


if __name__ == "__main__":
    main()
