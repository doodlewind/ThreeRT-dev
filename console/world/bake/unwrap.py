"""A place in one picture for every triangle: unwrap.py NAME reads NAME.list and NAME.raw, writes NAME.charts."""
import json
import sys

import numpy as np
import xatlas

name = sys.argv[1]
meta, raw, at = json.loads(open(name + ".list").read()), open(name + ".raw", "rb").read(), 0
atlas, kept = xatlas.Atlas(), []
for i, o in enumerate(meta["list"]):
    p = np.frombuffer(raw, "<f4", o["place"], at).reshape(-1, 3)
    at += o["place"] * 4
    f = np.frombuffer(raw, "<u4", o["index"], at).reshape(-1, 3)
    at += o["index"] * 4
    mid = p[f].mean(1)
    near = np.abs(-mid[:, 2] - meta["s"]) < 260
    # The ground over a tunnel goes on for miles: only what one sees from the road.
    if "ground" in o["name"]:
        near &= np.abs(mid[:, 0] - np.median(p[:, 0])) < 130
    f = f[near]
    if len(f):
        used, idx = np.unique(f, return_inverse=True)
        # The hill over a tunnel is a dozen times its walls, and farther away: a fifth of their texels for each metre.
        share = 0.2 if "ground" in o["name"] else 1
        atlas.add_mesh(p[used] * share, idx.reshape(-1, 3).astype("u4"))
        kept.append((i, used))
options = xatlas.PackOptions()
options.resolution, options.padding, options.bilinear = 2048, 3, True
charts = xatlas.ChartOptions()
charts.max_iterations = 1
atlas.generate(charts, options)
out = [None] * len(meta["list"])
for k, (i, used) in enumerate(kept):
    v, idx, uv = atlas[k]
    out[i] = dict(uv=np.asarray(uv, "f4").ravel().round(6).tolist(), index=np.asarray(idx).ravel().tolist())
    out[i]["from"] = used[v].tolist()
print(name, atlas.width, atlas.height, atlas.atlas_count, atlas.utilization, sum(len(c["index"]) for c in out if c) // 3)
json.dump(dict(w=2048, h=2048, charts=out), open(name + ".charts", "w"))
