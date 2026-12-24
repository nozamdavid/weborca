#!/usr/bin/env bash
# OpenCASCADE for the STEP module: wasm/scripts/build_deps.sh occt
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare occt
unpack occt-8.0.1.zip 7c033d917ee8f040c0512d289dcc5f02c148889d5bac17c3e25639accb44f0da \
    https://github.com/Open-Cascade-SAS/OCCT/archive/refs/tags/V8_0_1.zip
# The same OCCT#572 fix as in the desktop dependency.
apply_patch deps/OCCT/0001-BRepMesh-seam-pcurve-at-edge-parameter.patch

echo "Configuring a minimal headless OpenCASCADE for STEP tessellation..."
emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_CXX_STANDARD=17 \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS -UOCC_CONVERT_SIGNALS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS -UOCC_CONVERT_SIGNALS" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DBUILD_LIBRARY_TYPE=Static \
    -DINSTALL_DIR_LAYOUT=Unix \
    -DINSTALL_DIR_BIN=bin/occt \
    -DINSTALL_DIR_LIB=lib/occt \
    -DINSTALL_DIR_INCLUDE=include/occt \
    -DINSTALL_DIR_CMAKE=lib/cmake/occt \
    -DBUILD_DOC_Overview=OFF \
    -DUSE_TK=OFF \
    -DUSE_TBB=OFF \
    -DUSE_FREETYPE=OFF \
    -DUSE_FFMPEG=OFF \
    -DUSE_OPENGL=OFF \
    -DUSE_VTK=OFF \
    -DBUILD_MODULE_Draw=OFF \
    -DBUILD_MODULE_Visualization=OFF \
    -DBUILD_MODULE_ApplicationFramework=OFF \
    -DBUILD_MODULE_FoundationClasses=OFF \
    -DBUILD_MODULE_ModelingAlgorithms=OFF \
    -DBUILD_MODULE_ModelingData=OFF \
    -DBUILD_MODULE_DataExchange=ON \
    -DBUILD_ADDITIONAL_TOOLKITS="TKMesh"

# More than 6 of these at once need too much memory.
cmake --build "$BUILD_DIR" --target install -j "$((WASM_JOBS > 6 ? 6 : WASM_JOBS))"

# Expose the libraries in lib as well as in lib/occt.
for library in "$WASM_PREFIX/lib/occt"/*.a; do
    ln -sfn "occt/$(basename "$library")" "$WASM_PREFIX/lib/$(basename "$library")"
done
