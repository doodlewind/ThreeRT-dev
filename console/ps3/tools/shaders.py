#!/usr/bin/env python3
"""Compile Cg to RSX programs: name.v.cg -> name.vpo, name.f.cg -> name.fpo.

    shaders.py OUT DIR [DIR ...]

Later directories override earlier ones and all of them are include paths. Two
containers do the work: NVIDIA's cgc runs only on x86, cgcomp comes with the
console toolchain. CGC names the directory cgc's `usr` was unpacked to, from
https://developer.download.nvidia.com/cg/Cg_3.1/Cg-3.1_April2012_x86_64.tgz
"""
import os
import pathlib
import struct
import subprocess
import sys

import registers

CGC = pathlib.Path(os.environ.get("CGC", "~/.cache/threert/cg")).expanduser().resolve()
X86 = os.environ.get("CGC_IMAGE", "debian:bookworm-slim")
PS3 = os.environ.get("PS3DEV_IMAGE", "hldtux/ps3dev:latest")


def run(image, platform, mounts, script):
    command = ["docker", "run", "--rm", "-i"] + (["--platform", platform] if platform else [])
    for host, inside in mounts:
        command += ["-v", f"{host}:{inside}"]
    return subprocess.run(command + [image, "bash", "-s"], input=script, text=True, capture_output=True)


def main():
    if not (CGC / "usr/bin/cgc").exists():
        sys.exit(f"no usr/bin/cgc in {CGC}: see the top of {__file__}")
    out = pathlib.Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    dirs = [pathlib.Path(d).resolve() for d in sys.argv[2:]]
    sources = {}
    for i, d in enumerate(dirs):
        for f in sorted(d.glob("*.[vf].cg")):
            sources[f.name[:-3]] = (i, f)
    mounts = [(out, "/out")] + [(d, f"/src{i}") for i, d in enumerate(dirs)]
    include = " ".join(f"-I/src{i}" for i in reversed(range(len(dirs))))
    lines = ["cd /out; failed=0"]
    for name, (i, f) in sources.items():
        stage = name[-1]
        # Lower precision where the source says half; no reciprocal checks.
        options = "-profile fp40 -fastprecision -fastmath" if stage == "f" else "-profile vp40 -fastmath"
        lines.append(f"/cg/usr/bin/cgc -q {options} -O3 {include} /src{i}/{f.name} -o {name}.asm || failed=1")
    lines.append("exit $failed")
    result = run(X86, "linux/amd64", mounts + [(CGC, "/cg")], "\n".join(lines))
    text = "\n".join(l for l in (result.stdout + result.stderr).splitlines() if l.strip() and "0 errors" not in l)
    if result.returncode:
        sys.exit(text)
    held = {}
    for name in sources:
        if name[-1] == "f":
            path = out / f"{name}.asm"
            text, count, places = registers.allocate(path.read_text())
            held[name] = count, places
            path.write_text(text)
    lines = ["cd /out"]
    for name in sources:
        stage = name[-1]
        lines.append(f"cgcomp -a -{stage} {name}.asm {name[:-2]}.{stage}po || exit 1")
    result = run(PS3, None, [(out, "/out")], "\n".join(lines))
    if result.returncode:
        sys.exit(result.stdout + result.stderr)
    for name in sources:
        tail = (out / f"{name}.asm").read_text().strip().splitlines()[-1].lstrip("# ")
        if name in held:
            # cgcomp counts H registers as whole ones. Two is the hardware's least.
            path = out / f"{name[:-2]}.fpo"
            data = bytearray(path.read_bytes())
            count, places = held[name]
            struct.pack_into(">H", data, 4, max(2, count))
            try:
                where = registers.patch(data, struct.unpack_from(">I", data, 20)[0], places)
                registers.link(data, (out / f"{name}.asm").read_text(), where)
            except ValueError as e:
                sys.exit(f"{name}: {e}")
            path.write_bytes(data)
            tail = f"{len(places)} instructions, {count} registers"
        elif "c[A" in (asm := (out / f"{name}.asm").read_text()):
            path = out / f"{name[:-2]}.vpo"
            data = bytearray(path.read_bytes())
            try:
                registers.index(data, struct.unpack_from(">I", data, 20)[0], asm)
            except ValueError as e:
                sys.exit(f"{name}: {e}")
            path.write_bytes(data)
        print(f"{name:20s} {tail}")


if __name__ == "__main__":
    main()
