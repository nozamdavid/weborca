#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare zlib
unpack zlib-1.2.13.zip c2856951bbf30e30861ace3765595d86ba13f2cf01279d901f6c62258c57f4ff \
    https://github.com/madler/zlib/archive/refs/tags/v1.2.13.zip
apply_patch deps/ZLIB/0001-Respect-BUILD_SHARED_LIBS.patch

emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DBUILD_SHARED_LIBS=OFF \
    -DSKIP_INSTALL_FILES=ON \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON
cmake --build "$BUILD_DIR" --target install
