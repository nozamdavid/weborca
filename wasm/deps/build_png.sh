#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare png
# Same version and checksum as deps/PNG/PNG.cmake.
unpack libpng-1.6.59.zip 6fd97a1e5e2ac55cec0a538a9800a351eb3844086736291844ebd12db72ba433 \
    https://github.com/glennrp/libpng/archive/refs/tags/v1.6.59.zip

emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DPNG_SHARED=OFF \
    -DPNG_STATIC=ON \
    -DPNG_PREFIX=prusaslicer_ \
    -DPNG_TESTS=OFF \
    -DDISABLE_DEPENDENCY_TRACKING=OFF \
    -DPNG_ARM_NEON=off \
    -DPNG_HARDWARE_OPTIMIZATIONS=off \
    -DZLIB_ROOT="$WASM_PREFIX" \
    -DZLIB_LIBRARY="$WASM_PREFIX/lib/libz.a" \
    -DZLIB_INCLUDE_DIR="$WASM_PREFIX/include" \
    -DM_LIBRARY=""
cmake --build "$BUILD_DIR" --target install
