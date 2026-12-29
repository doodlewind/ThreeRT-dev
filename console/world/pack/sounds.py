"""The files a game plays, for a console's mixer: sounds.py ORDER FOLDER DATA OUT, ORDER big or little.
FOLDER is - for a world without a sound.

What was packed with loss goes into sounds.pak as ADPCM, and the mixer reads it while it plays. What was not is for the game to cut up
(play/sound.ts): recordingN.bin, 16 bits a sample. DATA/sounds.json says which is which, by the path that the game asks for.
"""
import json
import pathlib
import struct
import subprocess
import sys

import numpy as np

order, folder, data, out = sys.argv[1], *map(pathlib.Path, sys.argv[2:])
END = "<" if order == "little" else ">"                # but for the heads of ADPCM blocks
STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
         253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
         3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767]
TURNS = np.array([-1, -1, -1, -1, 2, 4, 6, 8])


def pcm(path, rate, channels):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ar", str(rate), "-ac", str(channels), "-f", "s16le", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, "<i2").reshape(-1, channels)


def adpcm(x):
    """Every block of 256 frames by itself, so all of them at once."""
    n, channels = len(x) // 256, x.shape[1]
    x = x[:n * 256].reshape(n, 256, channels).transpose(0, 2, 1).reshape(-1, 256).astype("i8")
    steps, value = np.array(STEPS), x[:, 0].copy()
    # The step a block begins with: about what its first samples ask for.
    index = np.searchsorted(steps, np.abs(np.diff(x[:, :12])).mean(1) * 1.2).clip(0, 88)
    head = np.zeros((len(x), 132), "u1")
    head[:, 0], head[:, 1], head[:, 2] = value >> 8 & 255, value & 255, index
    for i in range(256):
        step, d = steps[index], x[:, i] - value
        nibble = np.where(d < 0, 8, 0)
        d, delta = np.abs(d), step >> 3
        for bit, part in (4, step), (2, step >> 1), (1, step >> 2):
            yes = d >= part
            nibble |= np.where(yes, bit, 0)
            d, delta = d - part * yes, delta + part * yes
        value = (value + np.where(nibble & 8, -delta, delta)).clip(-32768, 32767)
        index = (index + TURNS[nibble & 7]).clip(0, 88)
        head[:, 4 + (i >> 1)] |= (nibble << (4 * (i & 1))).astype("u1")
    return head.tobytes(), n * 256


names, shape, table, blob = [], [], b"", b""
for path in sorted(p for p in (folder.iterdir() if str(folder) != "-" else ()) if p.suffix in (".mp3", ".ogg", ".m4a", ".flac", ".wav")):
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=sample_rate,channels", "-of", "csv=p=0", path], check=True, capture_output=True, text=True).stdout
    rate, channels = map(int, probe.strip().strip(",").split(","))
    rate, channels, packed = min(rate, 48000), min(channels, 2), path.suffix not in (".flac", ".wav")
    x = pcm(path, rate, channels)
    if packed:
        body, frames = adpcm(x)
        blob += bytes(-len(blob) % 16)
    else:
        body, frames = b"", len(x)
        (out / f"recording{len(names)}.bin").write_bytes(x.astype(END + "i2").tobytes())
    table += struct.pack(END + "24s6I", path.stem.encode()[:23], rate, channels, frames if packed else 0, len(blob), len(body), int(packed))
    names.append(f"{folder.name}/{path.name}")
    shape.append([rate, channels, frames, int(packed)])
    blob += body
(out / "sounds.pak").write_bytes(struct.pack(END + "2I", 0x534F554E, len(names)) + table + blob)
(data / "sounds.json").write_text(json.dumps({"names": names, "shape": shape}))
print(f"sounds: {len(names)}, {len(blob) >> 20} MiB")
