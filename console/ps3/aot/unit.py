"""Turns the C that tsn writes for the build machine into a console unit."""
import sys
src, dst = sys.argv[1:3]
c = open(src, encoding='utf-8').read()
for flag in ('ICU', 'NET', 'OSSL'):
    c = c.replace(f'#define TSN2_{flag} 1\n', '')
c = '#define TSN2_MULTI 1\n' + c
c = c.replace('#include "tsn2_node.h"', '#include "tsn2_console_host.h"')
c = c.replace('section("__DATA,tsn2_', 'section("tsn2_')
main = '__attribute__((hot)) int main(int argc, char **argv) {\n  tsn2_gc_stack_base(__builtin_frame_address(0));'
assert c.count(main) == 1, 'main() of the generated C not found'
c = c.replace(main, '__attribute__((hot)) int aot_start(int argc, char **argv, void *stack) {\n  tsn2_gc_stack_base(stack);')
end = '  return tsn2_exit();\n}'
assert c.rstrip().endswith(end), 'end of main() not found'
c = c[:c.rfind(end)] + '  tsn2_ticks_and_rejections();\n  if (tsn2_pend) tsn2_uncaught();\n  return 0;\n}\n'
open(dst, 'w', encoding='utf-8').write(c)
