"""Turns the C that tsn writes for the build machine into a console unit: unit.py IN OUT [macho|ilp32].

With `macho` it stays one for a Mac. With `ilp32` it is for a machine whose pointers have 32 bits. That part is
adapted from threert/Lockdown 2e93bef."""
import re
import sys
src, dst, *more = sys.argv[1:]
c = open(src, encoding='utf-8').read()
for flag in ('ICU', 'NET', 'OSSL'):
    c = c.replace(f'#define TSN2_{flag} 1\n', '')
c = '#define TSN2_MULTI 1\n' + c
c = c.replace('#include "tsn2_node.h"', '#include "tsn2_console_host.h"')
if "macho" not in more:
    c = c.replace('section("__DATA,tsn2_', 'section("tsn2_')
first = ''
if "ilp32" in more:
    # A closure's captures are cells or whole values, and a pointer here holds only half a value.
    c = re.sub(r'^(\s*)TsnV \*C_\[(\d+)\];$', r'\1TsnV C_[\2];', c, flags=re.M)
    c = re.sub(r'\bC_\[(\d+)\] = \(TsnV \*\)\(uintptr_t\)(\w+)', r'C_[\1] = (TsnV)(\2)', c)
    c = re.sub(r'\bC_\[(\d+)\] = (?!\(TsnV\))(\w+)', r'C_[\1] = (TsnV)(uintptr_t)(\2)', c)

    # The linker cannot put an address into half of a word: such values are set when the app starts.
    def later(m):
        global first
        first += f'  {m[1]} = {m[2]};\n'
        return f'static TsnV {m[1]} = TSN2_UNDEF;'
    c = re.sub(r'^static TsnV (g_[0-9a-f]+) = (\(\(uint64_t\)\(uintptr_t\)&[^\n;]+\));$', later, c, flags=re.M)
main = '__attribute__((hot)) int main(int argc, char **argv) {\n  tsn2_gc_stack_base(__builtin_frame_address(0));'
assert c.count(main) == 1, 'main() of the generated C not found'
c = c.replace(main, '__attribute__((hot)) int aot_start(int argc, char **argv, void *stack) {\n  tsn2_gc_stack_base(stack);\n' + first)
end = '  return tsn2_exit();\n}'
assert c.rstrip().endswith(end), 'end of main() not found'
c = c[:c.rfind(end)] + '  tsn2_ticks_and_rejections();\n  if (tsn2_pend) tsn2_uncaught();\n  return 0;\n}\n'
open(dst, 'w', encoding='utf-8').write(c)
