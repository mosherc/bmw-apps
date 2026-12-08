# SPDX-License-Identifier: GPL-3.0-or-later
CC       ?= gcc
SCANNER  ?= wayland-scanner
CFLAGS   ?= -O2 -Wall -Wextra -Werror -std=c11 -Isrc -Ibuild
LDFLAGS  ?= -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -lwayland-client -lwayland-egl -lEGL -lGLESv2 -lm

BUILD    := build
TARGET   := $(BUILD)/target/bmw-snow-overlay
SHADER   := ../../shader/snow.frag

PROTO_H  := $(BUILD)/ivi-application-client-protocol.h $(BUILD)/ivi-controller-client-protocol.h
PROTO_C  := $(BUILD)/ivi-application-protocol.c $(BUILD)/ivi-controller-protocol.c
SRCS     := src/main.c src/relist.c src/snow_gl.c src/state.c $(PROTO_C)

.PHONY: all target check-target test-state clean

all: target

$(BUILD) $(BUILD)/target:
	mkdir -p $@

$(BUILD)/snow_frag.h: $(SHADER) | $(BUILD)
	python3 -c 'import json,sys; s=open(sys.argv[1]).read(); open(sys.argv[2],"w").write("/* Generated from shader/snow.frag */\nstatic const char *SNOW_FRAG_SRC = " + json.dumps(s) + ";\n")' $(SHADER) $@

$(BUILD)/ivi-application-client-protocol.h: protocol/ivi-application.xml | $(BUILD)
	$(SCANNER) client-header $< $@

$(BUILD)/ivi-application-protocol.c: protocol/ivi-application.xml | $(BUILD)
	$(SCANNER) code $< $@

$(BUILD)/ivi-controller-client-protocol.h: protocol/ivi-controller.xml | $(BUILD)
	$(SCANNER) client-header $< $@

$(BUILD)/ivi-controller-protocol.c: protocol/ivi-controller.xml | $(BUILD)
	$(SCANNER) code $< $@

target: $(TARGET)

$(TARGET): $(SRCS) $(PROTO_H) $(BUILD)/snow_frag.h | $(BUILD)/target
	$(CC) $(CFLAGS) $(SRCS) -o $@ $(LDFLAGS)
	strip $@

check-target: $(TARGET)
	@file $(TARGET) | grep -q "ELF 64-bit LSB.*x86-64" || (echo "ERROR: not x86-64 ELF" && exit 1)
	@readelf -l $(TARGET) | grep -q "/lib/ld-linux-x86-64.so.2" || (echo "ERROR: wrong ELF interpreter (MGU requires /lib/ld-linux-x86-64.so.2)" && exit 1)
	@echo "Checking NEEDED libraries..."
	@readelf -d $(TARGET) | grep NEEDED
	@echo "Checking GLIBC version symbols (must be <= 2.22 for BMW MGU)..."
	@! readelf -V $(TARGET) | grep -oE 'GLIBC_2\.[0-9]+' | awk -F. '$$2 > 22 { print "TOO NEW: " $$0; bad=1 } END { exit !bad }'
	@echo "Target ABI check PASSED."

test-state: src/state.c src/state.h ../../test/test_state.c | $(BUILD)
	$(CC) -O2 -Wall -Wextra -Werror -std=c11 -Isrc src/state.c ../../test/test_state.c -lm -o $(BUILD)/test_state
	$(BUILD)/test_state

clean:
	rm -rf $(BUILD)
