#!/usr/bin/env python3
"""Talk to a PS3 running webMAN and a native title.

    device.py HOST push APPID LOCAL [REMOTE]     files or folders into USRDIR: those that changed
    device.py HOST install FILE.pkg | ensure FILE.pkg (if it is not there) | launch APPID | running | where
    device.py HOST status | log [APPID] | exit | get | set NAME VALUE | reload | where
    device.py HOST input BUTTONS_HEX [lx ly rx ry frames]
    device.py HOST shot OUT.png [WIDTH]
"""
import ftplib
import hashlib
import io
import json
import pathlib
import socket
import struct
import sys
import time
import urllib.parse
import urllib.request

PORT = 8623
# The console is on the local network; a proxy cannot reach it.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def web(host, path, timeout=30):
    return opener.open(f"http://{host}/{urllib.parse.quote(path, safe='/?=&')}", timeout=timeout).read()


def ftp(host):
    f = ftplib.FTP(host, timeout=30)
    f.login()
    return f


def written(f, base):
    """When a title's program was written, None without one."""
    try:
        return f.sendcmd(f"MDTM {base}/EBOOT.BIN")
    except ftplib.error_perm:
        return None


def digest(path):
    with open(path, "rb") as source:
        return hashlib.file_digest(source, "sha1").hexdigest()


def push(host, appid, local, remote=""):
    """What the console has already it keeps: `sent.json` beside the program says what was sent. A large file goes on where a
    lost connection left it."""
    base = f"/dev_hdd0/game/{appid}/USRDIR"
    local = pathlib.Path(local)
    files = [(p, p.relative_to(local)) for p in sorted(local.rglob("*")) if p.is_file()] if local.is_dir() else [(local, pathlib.Path(local.name))]
    f = ftp(host)
    began, total, made, sent, kept = time.monotonic(), 0, set(), 0, bytearray()
    try:
        f.retrbinary(f"RETR {base}/sent.json", kept.extend)
        known = json.loads(kept)
    except (ftplib.error_perm, ValueError):
        known = {}

    def note():
        f.storbinary(f"STOR {base}/sent.json", io.BytesIO(json.dumps(known).encode()))

    def there(target):
        try:
            f.voidcmd("TYPE I")
            return f.size(str(target))
        except ftplib.error_perm:
            return -1

    for path, relative in files:
        target, size = pathlib.PurePosixPath(base) / remote / relative.as_posix(), path.stat().st_size
        name, sum = str(target.relative_to(base)), digest(path)
        if known.get(name) == sum and there(target) == size:
            continue
        for parent in reversed(target.parents):
            if len(parent.parts) > 5 and parent not in made:
                made.add(parent)
                try:
                    f.mkd(str(parent))
                except ftplib.error_perm:
                    pass
        large = size > 1 << 24
        # `+` in front: some of it is there.
        at = max(0, there(target)) if large and known.get(name) == "+" + sum else 0
        if large and not at:
            known[name] = "+" + sum
            note()
        for attempt in range(20):
            try:
                with open(path, "rb") as source:
                    source.seek(at)
                    f.storbinary(f"STOR {target}", source, blocksize=1 << 16, rest=at or None)
                break
            except (OSError, EOFError, ftplib.error_temp):
                if not large or attempt == 19:
                    raise
                time.sleep(3)
                f = ftp(host)
                at = max(0, there(target))
        known[name] = sum
        total, sent = total + size, sent + 1
        if large:
            note()
    if "shell" not in f.nlst(base):                # opens the port of a title that finds it
        f.storbinary(f"STOR {base}/shell", io.BytesIO())
    note()
    f.quit()
    print(f"{sent} of {len(files)} files, {total / 1e6:.1f} MB, {time.monotonic() - began:.1f} s")


def ask(host, line, timeout=20):
    s = socket.create_connection((host, PORT), timeout=timeout)
    s.sendall((line + "\n").encode())
    data = bytearray()
    try:
        while chunk := s.recv(1 << 16):
            data += chunk
    except (TimeoutError, ConnectionResetError):
        pass
    s.close()
    return bytes(data)


def shot(host, out, width=None):
    from PIL import Image

    data = ask(host, "SHOT", 30)
    magic, w, h, pitch, size = struct.unpack_from(">4s4I", data)
    if magic != b"PJSA" or len(data) < 20 + size:
        sys.exit(f"bad screenshot: {data[:80]!r} {len(data)}")
    image = Image.frombuffer("RGB", (w, h), data[20:20 + size], "raw", "XRGB", pitch, 1)
    if width:
        image = image.resize((int(width), int(width) * h // w), Image.LANCZOS)
    image.save(out)
    print(out, image.size)


def main():
    host, command, *rest = sys.argv[1:]
    if command == "push":
        push(host, *rest)
    elif command in ("install", "ensure"):
        pkg = pathlib.Path(rest[0])
        if command == "ensure" and pkg.stem in ftp(host).nlst("/dev_hdd0/game"):
            return
        base = f"/dev_hdd0/game/{pkg.stem}/USRDIR"
        f = ftp(host)
        old = written(f, base)
        with open(pkg, "rb") as source:
            f.storbinary(f"STOR /dev_hdd0/packages/{pkg.name}", source)
        f.quit()
        web(host, f"install.ps3/dev_hdd0/packages/{pkg.name}", 120)
        # The console answers before it has unpacked anything. It is done when
        # the program is there, is not the one from before and nothing grows.
        f, before = ftp(host), None
        f.voidcmd("TYPE I")
        for _ in range(150):
            time.sleep(2)
            files = f.nlst(base) if pkg.stem in f.nlst("/dev_hdd0/game") else []
            now = {}
            for n in files:
                try:
                    now[n] = f.size(f"{base}/{n}")
                except ftplib.error_perm:          # a folder
                    now[n] = 0
            if now == before and written(f, base) not in (None, old):
                print("installed", pkg.stem)
                return
            before = now
        sys.exit("the package did not appear")
    elif command == "launch":
        web(host, f"play.ps3?{rest[0]}")
        for _ in range(40):
            time.sleep(1)
            try:
                print(ask(host, "PING", 3).decode().strip())
                return
            except OSError:
                pass
        sys.exit("no answer from the title")
    elif command == "running":
        try:
            print(ask(host, "PING", 3).decode())
        except OSError as e:
            print("nothing on the shell port:", e)
    elif command == "shot":
        shot(host, *rest)
    elif command == "log":
        if rest:                                   # of a title that is gone
            data = bytearray()
            f = ftp(host)
            f.retrbinary(f"RETR /dev_hdd0/tmp/{rest[0]}.log", data.extend)
            print(data.decode(errors="replace"))
        else:
            print(ask(host, "LOG").decode(errors="replace").split("\n", 1)[1])
    elif command == "status":
        s = json.loads(ask(host, "STATUS"))
        print(json.dumps(s))
    else:
        print(ask(host, " ".join([command.upper()] + rest)).decode().strip())


if __name__ == "__main__":
    try:
        main()
    except OSError as e:
        sys.exit(f"{sys.argv[2]}: {e}")
