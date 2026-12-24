#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare mpfr
unpack mpfr-4.2.2.tar.bz2 9ad62c7dc910303cd384ff8f1f4767a655124980bb6d8650fe62c815a231bb7b \
    https://ftp.gnu.org/gnu/mpfr/mpfr-4.2.2.tar.bz2 \
    https://www.mpfr.org/mpfr-4.2.2/mpfr-4.2.2.tar.bz2

cd "$BUILD_DIR"
CFLAGS="$WASM_CFLAGS" \
emconfigure "$SRC_DIR/configure" \
    --prefix="$WASM_PREFIX" \
    --with-gmp="$WASM_PREFIX" \
    --enable-static \
    --disable-shared
emmake make -j"$WASM_JOBS"
emmake make install
