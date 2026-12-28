#!/usr/bin/env python3
"""A compiled app as a library, for a console whose program is linked elsewhere: libapp.a with what is in
console/ps3/aot/aot.h. The program gives it `aot_log`.

    library.py --out OUT [--cc "zig cc -target aarch64-linux-gnu" --ar "zig ar"]
    library.py --out OUT --vita
    library.py --play GAME.ts --out OUT --vita

The app is walk.ts, a walk along the route that a scene's app declared. --play has a game's own script in its place: a module
with a `Play` as its default export (packages/three/src/prepare/play.ts). --app is for something that is no still scene.

Without --cc it is for this machine. The Vita's pointers have 32 bits: console/vita/aot has the runtime's changes for those.
"""
import argparse
import os
import shlex
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ps3/tools"))
import native  # noqa: E402

FLAGS = "-w -std=gnu11 -fno-math-errno -fno-trapping-math".split()
VITA = "arm-vita-eabi-gcc -O3 -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard -D__vita__"
# QuickJS's regular expressions, which the program may have a copy of too: under names of their own here.
SHARED = """
cr_copy cr_free cr_init cr_invert cr_op cr_op1 cr_realloc cr_regexp_canonicalize lre_canonicalize lre_case_conv
lre_check_stack_overflow lre_check_syntax lre_check_timeout lre_compile lre_ctype_bits lre_exec lre_exec_f lre_exec_f2
lre_get_alloc_count lre_get_capture_count lre_get_flags lre_get_groupnames lre_is_case_ignorable lre_is_cased
lre_is_id_continue lre_is_id_start lre_is_soft_dotted lre_is_space_non_ascii lre_make_filters lre_make_loops
lre_parse_escape lre_realloc unicode_from_utf8 unicode_general_category unicode_get_cc unicode_normalize unicode_prop
unicode_script unicode_sequence_prop unicode_to_utf8
""".split()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--app", type=Path, default=native.STILL / "walk.ts")
    p.add_argument("--play", type=Path)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--cc", default="cc")
    p.add_argument("--ar", default="ar")
    p.add_argument("--vita", action="store_true")
    a = p.parse_args()
    if a.vita:
        tools = Path(os.environ.get("VITASDK", "~/vitasdk")).expanduser() / "bin"
        a.cc, a.ar = f"{tools}/{VITA}", f"{tools}/arm-vita-eabi-ar"
    out, aot = a.out.resolve(), native.PS3 / "aot"
    out.mkdir(parents=True, exist_ok=True)
    native.check()
    rt = native.runtime(out, native.PS3.parent / "vita") if a.vita else native.runtime(out)
    mac = sys.platform == "darwin" and a.cc == "cc"
    native.compile_app(out, native.script(out, a.app.resolve(), a.play), *(["macho"] if mac else ["ilp32"] if a.vita else []))
    more = [] if a.vita else ["-O2", "-fPIC"]
    include = [f"-I{d}" for d in (aot, rt, rt / "third_party/libregexp", rt / "third_party/llhttp")]
    sources = [aot / "tsn2_rt_console.c", out / "app.c", aot / "aot.c"]
    objects = [out / f"{s.stem}.o" for s in sources]
    with ThreadPoolExecutor() as pool:
        list(pool.map(lambda s, o: native.run([*shlex.split(a.cc), *FLAGS, *more, *([] if mac else ["-DTSN2_CONSOLE"]), *include, *(f"-D{n}=tsn2_{n}" for n in SHARED), "-c", s, "-o", o]), sources, objects))
    library = out / "libapp.a"
    library.unlink(missing_ok=True)
    native.run([*shlex.split(a.ar), "rcs", library, *objects])
    print(library, library.stat().st_size >> 10, "KiB")


if __name__ == "__main__":
    main()
