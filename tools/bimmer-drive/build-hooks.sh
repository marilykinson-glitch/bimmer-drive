#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the two LD_PRELOAD hooks for the head unit (x86-64, glibc 2.27) with zig's C compiler
# (0.13 tested), on any host:
#
#   ZIG=/path/to/zig ./build-hooks.sh
#
# libbimmer-sli.so  <- bimmer_sli.c   (HBAdasMgu: speed limit & country on 0xb51d)
# libbimmer-icon.so <- bimmer_icon.c  (navcontroller: BMDRV_ icons on 0xfb12)
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-zig}
FLAGS="-target x86_64-linux-gnu.2.27 -shared -fPIC -O2 -g0 -s -Wall -Wextra -Werror -fno-stack-protector -fvisibility=default"
"$ZIG" cc $FLAGS -o libbimmer-sli.so bimmer_sli.c -lpthread -ldl
"$ZIG" cc $FLAGS -o libbimmer-icon.so bimmer_icon.c -lpthread -ldl
chmod 0755 libbimmer-sli.so libbimmer-icon.so
ls -l libbimmer-sli.so libbimmer-icon.so
