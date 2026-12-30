"""where.py HOST DIR LINES [all] : the script's functions by when they were entered last, newest first"""
import pathlib, re, socket, struct, sys
E = pathlib.Path(sys.argv[2]); F = (E / 'fn.txt').read_text().split('\n'); R = (E / 'fnrt.txt').read_text().split('\n'); C = (E / 'app.c').read_text()
N = dict(re.findall(r'\bnm_([0-9a-f]{16}(?:_\d+)?)\[\] = "([^"]*)"', C))
def name(i):
    if i >= 4000: return R[i - 4000]
    h = re.search(r'[0-9a-f]{16}(?:_\d+)?', F[i]); return F[i] + (':' + N[h[0]] if h and h[0] in N else '')
d = b''
with socket.create_connection((sys.argv[1], 8623), 5) as c:
    c.sendall(b'STACK\n')
    while (k := c.recv(65536)): d += k
v = struct.unpack(f'>{len(d) // 4}I', d); H = v[-1], v[-2], v[-3]; v = v[:8000]; l = sorted(((x, i) for i, x in enumerate(v) if x and (i < 4000 or len(sys.argv) > 4)), reverse=True); print('heap', H[0] >> 10, 'MB; collections', H[1], H[2], ';', len(l), 'entered, last', l[0][0])
print(' | '.join(f'{x} {name(i)}' for x, i in l[:int(sys.argv[3])]))
