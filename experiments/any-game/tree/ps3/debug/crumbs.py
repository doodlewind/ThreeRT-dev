"""crumbs.py IN.s OUT.s NAMES : every function says that it was entered, in a ring of 256"""
import re, sys
src, dst, names, *base = sys.argv[1:]; B = int(base[0]) if base else 0; out, N = [], []
for l in open(src):
    out.append(l)
    m = re.match(r'\.L\.([\w.$]+):$', l)
    if m:
        i = B + len(N); N.append(m[1])
        out.append(f'\tstd 11,-272(1)\n\tstd 12,-280(1)\n\tlis 12,fn_seq@ha\n\tlwz 11,fn_seq@l(12)\n\taddi 11,11,1\n\tstw 11,fn_seq@l(12)\n\tlis 12,(fn_last+{4*i})@ha\n\tstw 11,(fn_last+{4*i})@l(12)\n\tld 11,-272(1)\n\tld 12,-280(1)\n')
open(dst, 'w').writelines(out); open(names, 'w').write('\n'.join(N)); print(len(N), 'functions')
