#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare tbb
unpack oneTBB-2023.1.0.tar.gz 191288b52e1e6b17198000b64d77d194bb65e791be46ebc606e9b091781e2070 \
    https://github.com/oneapi-src/oneTBB/archive/refs/tags/v2023.1.0.tar.gz

emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DBUILD_SHARED_LIBS=OFF \
    -DTBB_TEST=OFF \
    -DTBB_STRICT=OFF \
    -DTBB_DISABLE_HWLOC_AUTOMATIC_SEARCH=ON \
    -DTBB_EXAMPLES=OFF
cmake --build "$BUILD_DIR" --target install

echo "Replacing libtbbmalloc.a with shim..."
emcc $WASM_CFLAGS -I"$WASM_PREFIX/include" -c wasm/deps/tbbmalloc_shim.c -o "$BUILD_DIR/tbbmalloc_shim.o"
emar rcs "$BUILD_DIR/libtbbmalloc.a" "$BUILD_DIR/tbbmalloc_shim.o"
cp "$BUILD_DIR/libtbbmalloc.a" "$WASM_PREFIX/lib/"
