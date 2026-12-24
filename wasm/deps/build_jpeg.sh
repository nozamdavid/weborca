#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare jpeg
unpack libjpeg-turbo-3.0.1.zip d6d99e693366bc03897677650e8b2dfa76b5d6c54e2c9e70c03f0af821b0a52f \
    https://github.com/libjpeg-turbo/libjpeg-turbo/archive/refs/tags/3.0.1.zip

emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DENABLE_SHARED=OFF \
    -DENABLE_STATIC=ON \
    -DWITH_SIMD=OFF
cmake --build "$BUILD_DIR" --target install
