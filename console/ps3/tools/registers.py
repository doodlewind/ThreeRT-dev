"""Give a cgc fragment program real registers.

cgc names R and H registers as two separate files and lets the driver sort them
out. The RSX has one file where Rn is H2n and H2n+1, and the colour leaves in
R0. This assigns every live range to its own place, packed low: the pixel units
slow down with each pair of registers a program holds.

cgcomp places H registers again after that and forgets to do so for the source
of RCP and RSQ, so `patch` writes the chosen places into its microcode. `link`
repairs its lists of where the parameters sit.

Of a vertex program's `c[A0.x + n]` cgcomp keeps the address component only:
`index` puts the rest back.
"""
import re
import struct

TOKEN = re.compile(r"\b([RH])(\d+)\b|\boCol\b")
LINE = re.compile(r"^(\s*)([A-Z][A-Z0-9_]*)(\s+)(.*?);\s*$")
COMPONENTS = "xyzw"
THREE = {"DP3", "NRM", "DST", "XPD", "RFL"}
SCALAR = {"RCP", "RSQ", "LG2", "EX2", "SIN", "COS", "POW", "RCC"}


def base(op):
    op = re.sub(r"_(SAT|SSAT)$", "", op)
    for name in ("DP3", "DP4", "DP2A", "DP2", "NRM", "LG2", "EX2", "RCP", "RSQ", "SIN", "COS", "POW"):
        if op.startswith(name):
            return name
    return op[:3]


def split(text):
    out, depth, start = [], 0, 0
    for i, c in enumerate(text):
        depth += c in "([{"
        depth -= c in ")]}"
        if c == "," and not depth:
            out.append(text[start:i])
            start = i + 1
    return out + [text[start:]]


def reads(op, operand, mask, last):
    """Components of a source register an instruction looks at."""
    m = re.search(r"(?:[RH]\d+|oCol)(?:\.([xyzw]+))?", operand)
    swizzle = m.group(1)
    if swizzle and len(swizzle) == 1:
        return set(swizzle)
    if op in THREE:
        used = "xyz"
    elif op in ("DP4", "TXP"):
        used = "xyzw"
    elif op == "DP2":
        used = "xy"
    elif op.startswith("TX") or op == "TEX":
        used = {"2D": "xy", "RECT": "xy", "1D": "x"}.get(last, "xyz")
        if op in ("TXB", "TXL"):
            used += "w"
    elif op == "KIL":
        used = "xyzw"
    else:
        used = mask
    return {swizzle[COMPONENTS.index(c)] for c in used} if swizzle else set(used)


def expand(asm):
    """The unit has no power instruction. cgcomp writes three for it, so do that first."""
    def three(m):
        kind, sat, target, value, power = m.groups()
        return f"LG2R  R99.x, {value};\nMULR  R99.x, R99.x, {power};\nEX2{kind}{sat or ''}  {target}, R99.x;"
    return re.sub(r"^POW([RH])(_SAT)?\s+([^,]+),\s*([^,]+),\s*([^;]+);", three, asm, flags=re.M)


def allocate(asm):
    lines = expand(asm).splitlines()
    code = []
    for n, line in enumerate(lines):
        m = LINE.match(line)
        if not m or m.group(2) in ("TEMP", "SHORT", "PARAM", "OUTPUT", "OPTION", "ATTRIB", "LONG") or line.startswith("#"):
            continue
        op, operands = m.group(2), split(m.group(4))
        if op in ("IF", "ELSE", "ENDIF", "REP", "LOOP", "ENDREP", "ENDLOOP", "BRK", "CAL", "RET"):
            raise ValueError(f"control flow is not supported here: {op}")
        kill = op.startswith("KIL")
        target = None if kill else operands[0]
        sources = operands if kill else operands[1:]
        write, whole = None, False
        mask = "xyzw"
        if target:
            t = re.match(r"\s*([A-Za-z]+\d*)(?:\.([xyzw]+))?\s*(\([^)]*\))?", target)
            mask = t.group(2) or "xyzw"
            if t.group(1) == "oCol" or re.fullmatch(r"[RH]\d+", t.group(1)):
                write, whole = t.group(1), not t.group(3)
        last = operands[-1].strip()
        used = {}
        for s in sources:
            r = re.search(r"\b([RH]\d+|oCol)\b", s)
            if r:
                used.setdefault(r.group(1), set()).update(reads(base(op), s, mask, last))
        code.append(dict(line=n, write=write, mask=set(mask), whole=whole, used=used))
    names = {r for c in code for r in list(c["used"]) + ([c["write"]] if c["write"] else [])}
    # Live components before each instruction, from the end backwards.
    live = {r: set() for r in names}
    if "oCol" in live:
        live["oCol"] = set("xyzw")
    before = [None] * len(code)
    after = [None] * len(code)
    for i in range(len(code) - 1, -1, -1):
        c = code[i]
        after[i] = {r: set(v) for r, v in live.items()}
        if c["write"] and c["whole"]:
            live[c["write"]] -= c["mask"]
        for r, comps in c["used"].items():
            live[r] |= comps
        before[i] = {r: set(v) for r, v in live.items()}
    # A web starts at a write into a register that holds nothing live.
    webs, of_read, of_write = [], {}, {}
    for r in names:
        current = None
        for i, c in enumerate(code):
            if r in c["used"]:
                if current is None:
                    current = dict(reg=r, first=i, last=i)
                    webs.append(current)
                current["last"] = i
                of_read[i, r] = current
            if c["write"] == r:
                survivors = after[i][r] - (c["mask"] if c["whole"] else set())
                if current is None or not (survivors & before[i][r]):
                    current = dict(reg=r, first=i, last=i)
                    webs.append(current)
                current["last"] = max(current["last"], i)
                of_write[i, r] = current
    # Places are halves. A range that ends where another begins may share: the
    # hardware reads before it writes.
    busy = []
    for w in webs:
        if w["reg"] == "oCol":
            w["last"] = len(code)
            w["at"], w["size"] = 0, 2
            busy.append(w)

    def clash(a, b, at, size):
        return a["at"] < at + size and at < a["at"] + a["size"] and a["first"] < b["last"] and b["first"] < a["last"] \
            or a["at"] < at + size and at < a["at"] + a["size"] and a["first"] == b["first"]

    for w in sorted((w for w in webs if w["reg"] != "oCol"), key=lambda w: (w["first"], w["reg"][0] == "H")):
        w["size"] = 2 if w["reg"][0] == "R" else 1
        at = 0
        while any(clash(b, w, at, w["size"]) for b in busy):
            at += w["size"]
        w["at"] = at
        busy.append(w)
    top = max((w["at"] + w["size"] for w in webs), default=2)

    def rename(text, table, i):
        def one(m):
            if m.group(0) == "oCol":
                return "oCol"
            w = table[i, m.group(0)]
            return f"H{w['at']}" if w["size"] == 1 else f"R{w['at'] // 2}"
        return TOKEN.sub(one, text)

    places = []

    def place(name, table, i):
        w = table[i, name]
        return (0, 0) if name == "oCol" else (w["at"], 1) if w["size"] == 1 else (w["at"] // 2, 0)

    for i, c in enumerate(code):
        m = LINE.match(lines[c["line"]])
        operands = split(m.group(4))
        sources = operands if m.group(2).startswith("KIL") else operands[1:]
        found = [re.search(r"\b(?:[RH]\d+|oCol)\b", s) for s in sources]
        constant = re.search(r"\bc\[(\d+)\]", ",".join(sources))
        places.append((m.group(2), constant and int(constant.group(1)), place(c["write"], of_write, i) if c["write"] else None,
                       [place(f.group(0), of_read, i) if f else None for f in found]))
        start = 0 if m.group(2).startswith("KIL") else 1
        operands = [rename(o, of_write, i) for o in operands[:start]] + [rename(o, of_read, i) for o in operands[start:]]
        lines[c["line"]] = f"{m.group(1)}{m.group(2)}{m.group(3)}{','.join(operands)};"
    declared = [l for l in lines if not re.match(r"\s*(SHORT )?TEMP [RH]\d+;", l)]
    at = next(i for i, l in enumerate(declared) if l.startswith("PARAM") or l.startswith("TEMP") or l.startswith("SHORT")) if any(
        l.startswith(("PARAM", "TEMP", "SHORT")) for l in declared) else len(declared)
    fulls = sorted({w["at"] // 2 for w in webs if w["size"] == 2 and w["reg"] != "oCol"})
    halves = sorted({w["at"] for w in webs if w["size"] == 1})
    declared[at:at] = [f"TEMP R{i};" for i in fulls] + [f"SHORT TEMP H{i};" for i in halves]
    return "\n".join(declared) + "\n", max(1, (top + 1) // 2), places


def swap(w):
    return (w >> 16 | w << 16) & 0xFFFFFFFF


def patch(data, at, places):
    """Write the places of `allocate` into the microcode that starts at `at`.

    Returns where every constant register sits in it: a constant follows the
    instruction that reads it.
    """
    start, held = at, {}
    for n, (op, register, target, sources) in enumerate(places):
        words = [swap(w) for w in struct.unpack_from(">4I", data, at)]
        if target:
            words[0] = words[0] & ~0xFE | target[0] << 1 | target[1] << 7
        # On some products cgcomp turns perspective correction off, and what the
        # vertex program sent fades with distance.
        words[3] &= 0x7FFFFFFF
        constant = False
        for slot in range(3):
            kind = words[1 + slot] & 3
            constant |= kind == 2
            source = sources[slot] if slot < len(sources) else None
            if source:
                if kind:
                    raise ValueError(f"instruction {n} ({op}): source {slot} is not a register")
                words[1 + slot] = words[1 + slot] & ~0x1FC | source[0] << 2 | source[1] << 8
        if constant != (register is not None):
            raise ValueError(f"instruction {n} ({op}): constants do not match")
        if constant:
            held.setdefault(register, []).append(at + 16 - start)
        struct.pack_into(">4I", data, at, *map(swap, words))
        at += 32 if constant else 16
        if bool(words[0] & 1) != (n == len(places) - 1):
            raise ValueError(f"cgcomp changed the number of instructions near {n} ({op})")
    return held


def index(data, at, asm):
    """Write the constants a vertex program picks by address register."""
    code = [m for m in map(LINE.match, asm.splitlines()) if m and m.group(2) not in ("TEMP", "PARAM", "ADDRESS", "OPTION")]
    for n, m in enumerate(code):
        words = list(struct.unpack_from(">4I", data, at + 16 * n))
        for slot, source in enumerate(split(m.group(4))[1:]):
            r = re.search(r"\bc\[A(\d)\.([xyzw])(?: \+ (\d+))?\]", source)
            if not r:
                continue
            if m.group(2)[:3] not in ("DP3", "DP4", "DPH", "MUL", "MAD", "MOV") or m.group(2) == "MOV" and slot:
                raise ValueError(f"instruction {n} ({m.group(2)}): no rule for an indexed constant here")
            if words[0] & 3 != COMPONENTS.index(r.group(2)):
                raise ValueError(f"cgcomp changed the number of instructions near {n} ({m.group(2)})")
            words[0] = words[0] & ~(1 << 24) | int(r.group(1)) << 24
            words[1] = words[1] & ~0x3FF000 | int(r.group(3) or 0) << 12
            words[3] |= 2
            # A source is 17 bits, its kind the lowest two: the first ends in
            # the third word, the last in the fourth.
            word, bit = ((2, 23), (2, 6), (3, 21))[slot]
            words[word] |= 3 << bit
        struct.pack_into(">4I", data, at + 16 * n, *words)
        if bool(words[3] & 1) != (n == len(code) - 1):
            raise ValueError(f"cgcomp changed the number of instructions near {n} ({m.group(2)})")


CONSTANT = 28                       # rsxProgramConst: name, index, kind, four values


def link(data, asm, held):
    """List where a program holds its parameters.

    cgcomp forgets the constant of the last instruction and leaves its index at
    -1. The lists are written again here from the microcode itself.
    """
    registers = {m.group(1): int(m.group(2)) for m in re.finditer(r"^#var \S+ (\S+) :[^:]*: c\[(\d+)\]", asm, re.M)}
    count, constants = struct.unpack_from(">H", data, 8)[0], struct.unpack_from(">I", data, 16)[0]
    while len(data) % 4:
        data.append(0)
    for i in range(count):
        at = constants + CONSTANT * i
        name, index = struct.unpack_from(">2I", data, at)
        name = bytes(data[name:data.index(0, name)]).decode()
        if data[at + 9]:
            continue
        places = held.get(registers.get(name), [])
        if index != 0xFFFFFFFF:
            told = struct.unpack_from(f">{1 + struct.unpack_from('>I', data, index)[0]}I", data, index)[1:]
            if set(told) != set(places):
                raise ValueError(f"cgcomp and the microcode disagree about {name}: {told} {places}")
        struct.pack_into(">I", data, at + 4, len(data))
        data += struct.pack(f">{1 + len(places)}I", len(places), *places)
