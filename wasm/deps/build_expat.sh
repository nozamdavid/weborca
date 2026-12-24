#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare expat
cp -R deps/EXPAT/expat "$SRC_DIR"

emcmake cmake -G Ninja -S "$SRC_DIR/expat" -B "$BUILD_DIR" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DXML_DEV_URANDOM=ON \
    -DBUILD_SHARED_LIBS=OFF
cmake --build "$BUILD_DIR" --target install
