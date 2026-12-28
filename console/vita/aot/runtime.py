#!/usr/bin/env python3
"""tsn's runtime for the Vita: runtime.py OUT leaves it in OUT/tsn/rt."""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "ps3/tools"))
import native  # noqa: E402

native.check()
print(native.runtime(Path(sys.argv[1]).resolve(), HERE.parent))
