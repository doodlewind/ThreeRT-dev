#!/usr/bin/env python3
"""The game's world as a PS3 title.

    GAME=... [OUT=...] build.py ENTRY.js NAME [--page FILE] [--same-matrices]

ENTRY is app.js (the whole world) or tile.js (the game's own terrain worker; with --page ps3/workerself.js). OUT/NAME/EBOOT.BIN is
the program. --same-matrices: three.js as it is, without the check that an object which did not move needs no new matrix.

An app's addresses go through one table that a single instruction reaches 8192 entries of; this world needs about five times that.
So the app is compiled to assembler text, and the loads and jumps that the assembler refuses are written with two instructions.
"""
import argparse, os, pathlib, re, shutil, subprocess, sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path.insert(0, str(ROOT / "console/ps3/tools"))
import native  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("entry"); p.add_argument("name"); p.add_argument("--page", default="ps3/page.js"); p.add_argument("--same-matrices", action="store_true")
a = p.parse_args()
OUT = pathlib.Path(os.environ.get("OUT", ROOT / "out/any-game")).resolve()
# tsn writes the place of every file into the program: a place that says nothing about whose computer it is.
WORK = pathlib.Path("/tmp/any-game") / a.name
APPID = "TILE00001"
shutil.rmtree(WORK, ignore_errors=True); (WORK / "out").mkdir(parents=True); OUT.mkdir(parents=True, exist_ok=True)
X = WORK.resolve() / "out"


def docker(command, quiet=False):
    r = subprocess.run(["docker", "run", "--rm", "-v", f"{WORK.resolve()}/ps3:/ps3:ro", "-v", f"{X}:/out", native.IMAGE, "bash", "-c", command], capture_output=True, text=True)
    if r.returncode and not quiet:
        sys.exit(f"failed: {command[:200]}\n{(r.stdout + r.stderr)[-3000:]}")
    return r.stdout


def far(lines, errors):
    """Loads from the table of addresses that lie too far for one instruction get two."""
    n = 0
    for m in re.finditer(r"\.s:(\d+): Error: operand out of range \((0x[0-9a-f]+|-?\d+) is not", errors):
        i, v = int(m[1]) - 1, int(m[2], 16)
        v -= (v >> 63) << 64
        k = re.match(r"\s*(\w+) (\d+),(\.LC[.\w]*-\.LCTOC1)\((\d+)\)$", lines[i])
        if not k:
            continue
        op, r, _, b = k.groups()
        ha = (v + 0x8000) >> 16
        lo = v - (ha << 16)
        if op in ("ld", "lwz", "lwa", "la") and r not in ("0", b):
            lines[i] = f"\taddis {r},{b},{ha}\n\t{op} {r},{lo}({r})"
        else:  # A floating register may have the base's number; then the base has to come back as well.
            lines[i] = f"\taddis {b},{b},{ha}\n\t{op} {r},{lo}({b})" + ("" if r == b and op[:2] != "lf" else f"\n\taddis {b},{b},{-ha}")
        n += 1
    return n


def jumps(lines, errors, turn):
    """Conditional jumps over more than 32 KiB go by way of an unconditional one."""
    n = 0
    for m in re.finditer(r"\.s:(\d+): Error: operand out of range", errors):
        i = int(m[1]) - 1
        k = re.match(r"\s*(b\w+[+-]?) (.*,)?(\.L\w+)$", lines[i])
        if k:
            lines[i] = f"\t{k[1]} {k[2] or ''}.Lfar{turn}_{i}\n\tb .Lnear{turn}_{i}\n.Lfar{turn}_{i}:\n\tb {k[3]}\n.Lnear{turn}_{i}:"
            n += 1
    return n


native.check()
shutil.copytree(ROOT / "console/ps3", WORK / "ps3")
native.run(["patch", "-s", "-p1", "-d", WORK / "ps3", "-i", HERE / "runtime.patch"])
native.runtime(X)
js, script = WORK / "bundle.mjs", WORK / "app.js"
native.run(["node", HERE.parent / "build.mjs", HERE / a.entry, js, "ps3"], env=dict(os.environ, PAGE=a.page, QUICK="0" if a.same_matrices else "1"))
native.run(["bun", HERE / "make.ts", js, script])
native.compile_app(X, script)
print("C", (X / "app.c").stat().st_size >> 20, "MiB", flush=True)
make = f"make --no-print-directory -f /ps3/native/Makefile OUT=/out RT=/out/tsn/rt APP_C=/out/app.c APPID={APPID} TITLE='A tree without a picture' ICON=$PS3DEV/bin/ICON0.PNG"
# `make` itself runs hot for as long as a compiler takes, and this one takes minutes: its own command, without it.
docker(make + " -n /out/app.o | grep -- '-c /out/app.c' | sed 's# -c /out/app.c -o /out/app.o# -S /out/app.c -o /out/app.s#' > /out/app.sh; test -s /out/app.sh && bash /out/app.sh")
lines = (X / "app.s").read_text().split("\n")
for turn in range(8):
    (X / "a.s").write_text("\n".join(lines)); lines = (X / "a.s").read_text().split("\n")
    errors = docker("ppu-as -a64 -mcell -many -mbig /out/a.s -o /out/a.o 2>&1", quiet=True)
    if "Error" not in errors:
        break
    n = far(lines, errors), jumps(lines, errors, turn)
    print("addresses", n[0], "jumps", n[1], flush=True)
    if not sum(n):
        sys.exit(errors[:3000])
(X / "stub.c").write_text(re.sub(r"(?m)^(\w+)$", r"V \1(void) { return undef; }", "typedef unsigned long long V; static const V undef = ((V)(0xFFF9ull) << 48) | 1;\n" + "\n".join("__tsn2_" + n for n in "io_ref io_watch net_cancel net_consumed net_drain net_ev_id net_ev_text net_fd net_poll net_start".split())) + "\n")
docker("cd /out && ppu-gcc -mcpu=cell -O2 -c stub.c -o stub.o && ppu-ld -r a.o stub.o -o app.o && touch app.o && " + make + " -j4 pkg")
to = OUT / a.name
to.mkdir(exist_ok=True)
for file in ("EBOOT.BIN", f"{APPID}.pkg"):
    shutil.copy(X / file, to / file)
print(to / "EBOOT.BIN", (X / "EBOOT.BIN").stat().st_size >> 10, "KiB")
