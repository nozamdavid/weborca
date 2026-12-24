#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare boost
unpack boost-1.84.0.tar.gz 4d27e9efed0f6f152dc28db6430b9d3dfb40c0345da7342eaa5a987dde57bd95 \
    https://github.com/boostorg/boost/releases/download/boost-1.84.0/boost-1.84.0.tar.gz

# Exclude libraries matching native recipe: contract|fiber|numpy|stacktrace|wave|test
# For Boost.Context, default fcontext uses x86/arm assembly which fails on WebAssembly.
# Setting BOOST_CONTEXT_IMPLEMENTATION=ucontext builds standard POSIX ucontext C++ implementation
# (supported by Emscripten) without assembly, allowing Boost.Context, Boost.Coroutine, and
# dependent Boost.Log (via Boost.Asio) to build cleanly.
emcmake cmake -G Ninja -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$WASM_PREFIX" \
    -DCMAKE_PREFIX_PATH="$WASM_PREFIX" \
    -DBUILD_SHARED_LIBS=OFF \
    -DBUILD_TESTING=OFF \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS" \
    -DBOOST_LOCALE_ENABLE_ICU=OFF \
    -DBOOST_IOSTREAMS_ENABLE_BZIP2=OFF \
    -DBOOST_IOSTREAMS_ENABLE_ZSTD=OFF \
    -DBOOST_IOSTREAMS_ENABLE_ZLIB=ON \
    -DZLIB_ROOT="$WASM_PREFIX" \
    -DZLIB_INCLUDE_DIR="$WASM_PREFIX/include" \
    -DZLIB_LIBRARY="$WASM_PREFIX/lib/libz.a" \
    -DBOOST_CONTEXT_IMPLEMENTATION=ucontext \
    -DBOOST_EXCLUDE_LIBRARIES="contract;fiber;numpy;stacktrace;wave;test"
cmake --build "$BUILD_DIR" --target install

# Boost.System and Boost.Regex are header-only in Boost 1.84 CMake. Builds that expect
# libboost_system.a and libboost_regex.a get empty archives.
emcc $WASM_CFLAGS -c -x c++ /dev/null -o "$BUILD_DIR/empty.o"
for library in system regex; do
    if [ ! -f "$WASM_PREFIX/lib/libboost_$library.a" ]; then
        emar rcs "$WASM_PREFIX/lib/libboost_$library.a" "$BUILD_DIR/empty.o"
    fi
done
