# ThreeRT Nintendo 3DS Console Runtime (ARM11 + DMP PICA200 + PocketJS Dual-Screen UI + Wi-Fi DevShell).
# Builds inside the pinned `devkitpro/devkitarm` container against a PocketJS checkout (`POCKETJS_ROOT`).
DEVKITPRO              ?= /opt/devkitpro
DEVKITARM              ?= $(DEVKITPRO)/devkitARM
POCKETJS_ROOT          ?= $(abspath $(CURDIR)/../../../../pocketjs)
PLATFORM               := $(POCKETJS_ROOT)/platforms/3ds
PROGRAM_3DS            := $(POCKETJS_ROOT)/programs/3ds
PICA                   := $(POCKETJS_ROOT)/devices/3ds/pocket-3ds-pica
ENGINE                 := $(abspath $(CURDIR)/../engine)
SHADERS_DIR            := $(abspath $(CURDIR)/../shaders)
PS3_ENGINE             ?= $(abspath $(CURDIR)/../../ps3/engine)
GUEST                  := $(POCKETJS_ROOT)/engine/guest-quickjs
NATIVE_QUICKJS         := $(POCKETJS_ROOT)/programs/native/quickjs
NATIVE_PROGRAM_INCLUDE := $(POCKETJS_ROOT)/programs/native/runtime/include
CONTRACTS              := $(POCKETJS_ROOT)/contracts/generated

BUILD                  := $(POCKETJS_BUILD_DIR)
ELF                    := $(BUILD)/threert-3ds.elf
SMDH                   := $(BUILD)/threert-3ds.smdh
OUT                    := $(POCKETJS_OUT_3DSX)
ROMFS_DIR              := $(POCKETJS_ROMFS_DIR)
ICON                   ?= $(PLATFORM)/icon.png
SMALL_ICON             ?= $(PLATFORM)/icon-small.png

CC     := $(DEVKITARM)/bin/arm-none-eabi-gcc
ARCH   := -march=armv6k -mtune=mpcore -mfloat-abi=hard -mtp=soft
CFLAGS := -Wall -Wextra -Werror -O2 -g -std=gnu11 -mword-relocations -ffunction-sections -fdata-sections $(ARCH) \
  -D__3DS__ -DJS_NO_NAN_BOXING -DPOCKET_QJS_BELLARD \
  -I$(BUILD) -I$(CURDIR) -I$(ENGINE) -I$(PS3_ENGINE) -I$(CONTRACTS) -I$(PLATFORM) -I$(PROGRAM_3DS) -I$(PICA)/include \
  -I$(GUEST)/include -I$(NATIVE_QUICKJS) -I$(NATIVE_PROGRAM_INCLUDE) \
  -isystem $(POCKETJS_QUICKJS_DIR) -isystem $(DEVKITPRO)/libctru/include
LDFLAGS := -specs=3dsx.specs $(ARCH) -Wl,--gc-sections -Wl,-Map,$(BUILD)/threert-3ds.map

OBJECTS := $(addprefix $(BUILD)/,main.o devshell.o pica3d.o pica3d_compute.o pica3d_js.o package_source.o hooks.o input.o input_source.o pica_driver.o canonical_guest.o qjs_program.o vshader_shbin.o pbr3d_shbin.o unlit3d_shbin.o)

.DEFAULT_GOAL := all
.PHONY: all
all: $(OUT)

$(BUILD):
	mkdir -p $@

$(BUILD)/vshader.shbin: $(PICA)/src/vshader.v.pica | $(BUILD)
	$(DEVKITPRO)/tools/bin/picasso -o $@ $<

$(BUILD)/pbr3d.shbin: $(SHADERS_DIR)/pbr3d.v.pica | $(BUILD)
	$(DEVKITPRO)/tools/bin/picasso -o $@ $<

$(BUILD)/unlit3d.shbin: $(SHADERS_DIR)/unlit3d.v.pica | $(BUILD)
	$(DEVKITPRO)/tools/bin/picasso -o $@ $<

$(BUILD)/%_shbin.s $(BUILD)/%_shbin.h &: $(BUILD)/%.shbin
	cd $(BUILD) && $(DEVKITPRO)/tools/bin/bin2s -a 4 -H $*_shbin.h $*.shbin > $*_shbin.s

$(BUILD)/%_shbin.o: $(BUILD)/%_shbin.s
	$(CC) $(ARCH) -c $< -o $@

$(BUILD)/main.o: $(CURDIR)/main.c $(CURDIR)/devshell.h $(ENGINE)/pica3d.h $(ENGINE)/pica3d_js.h $(PROGRAM_3DS)/package_source.h $(BUILD)/pocket_profile.h $(BUILD)/vshader_shbin.h $(BUILD)/pbr3d_shbin.h $(BUILD)/unlit3d_shbin.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/devshell.o: $(CURDIR)/devshell.c $(CURDIR)/devshell.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/pica3d.o: $(ENGINE)/pica3d.c $(ENGINE)/pica3d.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/pica3d_compute.o: $(ENGINE)/pica3d_compute.c $(ENGINE)/pica3d.h $(PS3_ENGINE)/mc_tables.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/pica3d_js.o: $(ENGINE)/pica3d_js.c $(ENGINE)/pica3d_js.h $(ENGINE)/pica3d.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/package_source.o: $(PROGRAM_3DS)/package_source.c $(PROGRAM_3DS)/package_source.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/%.o: $(PLATFORM)/%.c | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/pica_driver.o: $(PICA)/src/driver.c | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/canonical_guest.o: $(GUEST)/src/guest.c | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/qjs_program.o: $(NATIVE_QUICKJS)/pocket_qjs_program.c | $(BUILD)
	$(CC) $(CFLAGS) -DPOCKET_QJS_HOST_PROFILE -DPOCKETJS_TARGET_ID='"$(POCKETJS_TARGET)"' -DPOCKETJS_HOST_ABI=$(POCKETJS_HOST_ABI) -c $< -o $@

$(ELF): $(OBJECTS) $(POCKETJS_RUNTIME_LIB) $(POCKETJS_QUICKJS_DIR)/libquickjs.a
	$(CC) $(LDFLAGS) $(OBJECTS) $(POCKETJS_RUNTIME_LIB) $(POCKETJS_QUICKJS_DIR)/libquickjs.a -L$(DEVKITPRO)/libctru/lib -lcitro3d -lctru -lm -o $@

$(SMDH): $(ICON) $(SMALL_ICON) | $(BUILD)
	$(DEVKITPRO)/tools/bin/smdhtool --create "ThreeRT 3DS" "Three.js r187 on Nintendo 3DS PICA200" "ThreeRT" $(ICON) $@ $(SMALL_ICON)

$(OUT): $(ELF) $(SMDH)
	mkdir -p $(dir $(OUT))
	@if [ -n "$(ROMFS_DIR)" ] && [ -d "$(ROMFS_DIR)" ]; then \
		$(DEVKITPRO)/tools/bin/3dsxtool $(ELF) $@ --smdh=$(SMDH) --romfs=$(ROMFS_DIR); \
	else \
		$(DEVKITPRO)/tools/bin/3dsxtool $(ELF) $@ --smdh=$(SMDH); \
	fi
