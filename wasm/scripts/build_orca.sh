#!/usr/bin/env bash
# Builds one compiled module and the dependencies it needs, unless it already matches the source.
# wasm/scripts/build_all.sh runs this for every module the app ships.
#
# Usage: wasm/scripts/build_orca.sh [MODULE]    engine (default) or another name from runtime-manifest.mjs
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# The name alone decides architecture, folders and options, whatever the calling shell was set up for.
unset WASM_ARCH WASM_PREFIX ORCA_RUNTIME_IDENTITIES
MODULE="${1:-engine}"
settings="$(source wasm/scripts/env.sh; node wasm/scripts/runtime-manifest.mjs settings "$MODULE")"
while IFS= read -r setting; do declare "$setting"; done <<< "$settings"
export WASM_ARCH WASM_PREFIX
source wasm/scripts/env.sh

manifest() { node wasm/scripts/runtime-manifest.mjs "$@"; }

# One build at a time in this folder, from the check to the receipt. A second caller waits and finds it finished.
mkdir -p wasm/build
exec 8>> "$BUILD_DIR.lock"
flock 8

if manifest verify "$MODULE" 2>/dev/null; then
    echo "== $MODULE: already current"
    exit 0
fi
echo "== $MODULE: building"

bash wasm/scripts/build_deps.sh
if [ "$KIND" = step ]; then
    WASM_PREFIX="$OCCT_PREFIX" bash wasm/scripts/build_deps.sh occt
    paths=(-S wasm/step -DBASE_PREFIX="$WASM_PREFIX" -DOCCT_PREFIX="$OCCT_PREFIX" -DSTEP_MODULE_OUT_DIR="$PWD/$OUT_DIR")
else
    paths=(-S . -DCMAKE_PREFIX_PATH="$WASM_PREFIX" -DCMAKE_FIND_ROOT_PATH="$WASM_PREFIX")
fi

manifest begin "$MODULE"
# shellcheck disable=SC2086 # OPTIONS is a list without spaces in its values
emcmake cmake -G Ninja -B "$BUILD_DIR" "${paths[@]}" $OPTIONS -DCMAKE_C_FLAGS="$FLAGS" -DCMAKE_CXX_FLAGS="$FLAGS"
cmake --build "$BUILD_DIR" --target "$TARGET" -j "$WASM_JOBS"
if [ "$KIND" = step ]; then
    # OpenCASCADE's LGPL exception notice must ship next to the module that embeds it.
    cp "$OCCT_PREFIX/share/doc/opencascade/"{LICENSE_LGPL_21,OCCT_LGPL_EXCEPTION}.txt "$OUT_DIR/"
fi
manifest create "$MODULE"
echo "== $MODULE: built in $SECONDS s"
