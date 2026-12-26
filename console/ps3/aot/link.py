"""Marks the app's static data in the console's linker script."""
import sys
source, target = sys.argv[1:3]
s = open(source).read()
data = "\t.data           :\n"
assert s.count(data) == 1 and s.count("\t.bss            :\n") == 1
s = s.replace(data, "\taot_statics_begin = .;\n" + data)
# Named like C identifiers, so the linker gives them __start_ and __stop_.
s = s.replace("\t.data1          :", "\ttsn2_ic : { KEEP(*(tsn2_ic)) }\n\ttsn2_pics : { KEEP(*(tsn2_pics)) }\n\t.data1          :")
tail = s.index("\t.bss            :\n")
end = s.index("\t}\n", tail) + 3
s = s[:end] + "\taot_statics_end = .;\n" + s[end:]
open(target, "w").write(s)
