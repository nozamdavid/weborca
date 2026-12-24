#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare gmp
unpack gmp-6.2.1.tar.bz2 eae9326beb4158c386e39a356818031bd28f3124cf915f8c5b1dc4c7a36b4d7c \
    https://github.com/SoftFever/OrcaSlicer_deps/releases/download/gmp-6.2.1/gmp-6.2.1.tar.bz2 \
    https://ftp.gnu.org/gnu/gmp/gmp-6.2.1.tar.bz2

# Ensure host tools are built with the host C compiler rather than emsdk's clang (which defaults to target 'unknown')
export CC_FOR_BUILD="${CC_FOR_BUILD:-$(command -v /usr/bin/cc || command -v cc)}"

cd "$BUILD_DIR"
CFLAGS="$WASM_CFLAGS" CXXFLAGS="$WASM_CFLAGS" \
emconfigure "$SRC_DIR/configure" \
    --prefix="$WASM_PREFIX" \
    --build="$("$SRC_DIR/config.guess")" \
    --host=none \
    --disable-assembly \
    --enable-static \
    --disable-shared \
    --enable-cxx
emmake make -j"$WASM_JOBS"
emmake make install
