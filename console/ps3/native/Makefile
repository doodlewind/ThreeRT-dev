# The native PS3 host with one compiled app. Runs in the toolchain container;
# tools/native.py prepares app.c and calls it.
#   OUT    build directory          RT     patched tsn runtime headers
#   APP_C  the app, as C            APPID  installed title id
#   DATA   files for the package
include $(PSL1GHT)/ppu_rules

HERE := $(abspath $(dir $(firstword $(MAKEFILE_LIST))))
AOT  := $(HERE)/../aot
ARCH := -mcpu=cell $(MACHDEP)
WARN := -Wall -Wextra -Werror -Wno-unused-parameter
HOST_FLAGS := $(WARN) -O2 -std=gnu11 $(ARCH) -fno-math-errno -fno-trapping-math -ffinite-math-only \
              -DHOST_APPID='"$(APPID)"' $(LIBPSL1GHT_INC)
# The runtime's own warnings are upstream's business. An app has one table of addresses, with room for 8192: its numbers and
# sums of addresses stay out of that.
TSN_FLAGS := -w -O2 -std=gnu11 -mcpu=cell -mminimal-toc -mno-fp-in-toc -mno-sum-in-toc -fno-math-errno -fno-trapping-math -DTSN2_CONSOLE \
             -include $(AOT)/compat/console_compat.h -I$(AOT) -I$(RT) -I$(RT)/third_party/libregexp -I$(RT)/third_party/llhttp
LIBS := $(LIBPSL1GHT_LIB) -lrsx -lgcm_sys -lio -lsysutil -lnet -laudio -lsysmodule -lrt -llv2 -lm
SOURCES := main host shell gpu scene work streams trim trace areas voices
OBJECTS := $(SOURCES:%=$(OUT)/%.o) $(OUT)/work.spu.o $(OUT)/rt.o $(OUT)/app.o $(OUT)/aot.o $(OUT)/libc.o

all: $(OUT)/EBOOT.BIN
# The host has its title id inside, and with it where it reads its files.
$(OUT)/appid: always
	@echo '$(APPID)' | cmp -s - $@ || echo '$(APPID)' > $@
.PHONY: always
$(OUT)/%.o: $(HERE)/%.c $(wildcard $(HERE)/*.h) $(AOT)/aot.h $(OUT)/appid
	$(CC) $(HOST_FLAGS) -c $< -o $@
# The SPUs' program travels inside the executable.
$(OUT)/work_spu.bin: $(HERE)/work.spu.c $(wildcard $(HERE)/*.h)
	$(PS3DEV)/spu/bin/spu-gcc -Wall -Wextra -Werror -O3 -std=gnu11 -ffast-math -mdual-nops -fmodulo-sched $< -o $@
	$(PS3DEV)/spu/bin/spu-strip $@
$(OUT)/work.spu.o: $(OUT)/work_spu.bin
	bin2s -a 128 $< | $(CC) -x assembler - -c -o $@
$(OUT)/rt.o: $(AOT)/tsn2_rt_console.c $(RT)/.stamp
	$(CC) $(TSN_FLAGS) -c $< -o $@
$(OUT)/app.o: $(APP_C) $(RT)/.stamp
	$(CC) $(TSN_FLAGS) -c $< -o $@
$(OUT)/aot.o: $(AOT)/aot.c $(AOT)/aot.h $(RT)/.stamp
	$(CC) $(TSN_FLAGS) -c $< -o $@
$(OUT)/libc.o: $(AOT)/compat/libc.c
	$(CC) -O2 -std=gnu11 -mcpu=cell -c $< -o $@
# The collector scans the app's statics, so the link marks where they are. The
# stock script's _end sits past a 256 MiB hole.
$(OUT)/app.ld: $(AOT)/link.py
	python3 $< $(PS3DEV)/ppu/powerpc64-ps3-elf/lib/lv2.ld $@
$(OUT)/app.elf: $(OBJECTS) $(OUT)/app.ld
	$(CC) $(ARCH) -T $(OUT)/app.ld -Wl,-Map,$(OUT)/app.map $(OBJECTS) $(LIBS) -o $@
$(OUT)/EBOOT.BIN: $(OUT)/app.elf
	$(STRIP) $< -o $(OUT)/app.stripped.elf
	$(SPRX) $(OUT)/app.stripped.elf
	$(FSELF_NPDRM) $(OUT)/app.stripped.elf $@
pkg: $(OUT)/EBOOT.BIN
	rm -rf $(OUT)/pkg
	mkdir -p $(OUT)/pkg/USRDIR
	$(if $(DATA),cp -r $(DATA)/. $(OUT)/pkg/USRDIR/)
	cp $(OUT)/EBOOT.BIN $(OUT)/pkg/USRDIR/EBOOT.BIN
	cp $(ICON) $(OUT)/pkg/ICON0.PNG
	$(SFO) --title "$(TITLE)" --appid "$(APPID)" -f $(SFOXML) $(OUT)/pkg/PARAM.SFO
	$(PKG) --contentid UP0001-$(APPID)_00-0000000000000000 $(OUT)/pkg/ $(OUT)/$(APPID).pkg
.PHONY: all pkg
