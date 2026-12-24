#!/usr/bin/env bash
# Builds an engine with OpenCASCADE inside, which wasm/tests/node/step-module.test.mjs compares with the
# separate STEP module: wasm/build/orca-step-runtime/wasm/engine/orca_engine.{mjs,wasm}. The app does not ship it.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
unset WASM_ARCH WASM_PREFIX
source wasm/scripts/env.sh

BUILD_DIR="$PWD/wasm/build/orca-step-runtime"
OCCT_PREFIX="$PWD/wasm/build/prefix-occt-step"
COMBINED_PREFIX="$PWD/wasm/build/prefix-step-combined"

mkdir -p wasm/build
exec 8>> "$BUILD_DIR.lock"
flock 8

bash wasm/scripts/build_deps.sh
WASM_PREFIX="$OCCT_PREFIX" bash wasm/scripts/build_deps.sh occt

link_merge() {
    local src="$1"
    local dst="$2"
    mkdir -p "$dst"
    for item in "$src"/*; do
        [ -e "$item" ] || continue
        local name
        name="$(basename "$item")"
        if [ -d "$item" ]; then
            if [ -L "$dst/$name" ]; then
                # Existing entry is a symlink to another directory; convert to real directory and link its children
                local prev_target
                prev_target="$(readlink -f "$dst/$name")"
                rm -f "$dst/$name"
                mkdir -p "$dst/$name"
                for sub in "$prev_target"/*; do
                    [ -e "$sub" ] || continue
                    ln -sfn "$sub" "$dst/$name/$(basename "$sub")"
                done
            fi
            if [ -d "$dst/$name" ]; then
                link_merge "$item" "$dst/$name"
            else
                ln -sfn "$item" "$dst/$name"
            fi
        else
            ln -sfn "$item" "$dst/$name"
        fi
    done
}

echo "Setting up combined dependency prefix at $COMBINED_PREFIX..."
rm -rf "$COMBINED_PREFIX"
for prefix in "$WASM_PREFIX" "$OCCT_PREFIX"; do
    for folder in bin include lib share; do
        if [ -d "$prefix/$folder" ]; then
            link_merge "$prefix/$folder" "$COMBINED_PREFIX/$folder"
        fi
    done
done

emcmake cmake -G Ninja -S . -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DSLIC3R_GUI=OFF \
    -DSLIC3R_CAD=OFF \
    -DSLIC3R_PCH=OFF \
    -DSLIC3R_STATIC=ON \
    -DSLIC3R_WITH_OCCT=ON \
    -DSLIC3R_WITH_OPENCV=OFF \
    -DSLIC3R_WITH_ASSIMP=OFF \
    -DSLIC3R_WITH_DRACO=OFF \
    -DSLIC3R_WITH_OPENSSL=OFF \
    -DSLIC3R_WITH_FREETYPE=OFF \
    -DCMAKE_PREFIX_PATH="$COMBINED_PREFIX" \
    -DCMAKE_FIND_ROOT_PATH="$COMBINED_PREFIX" \
    -DCMAKE_C_FLAGS="$WASM_CFLAGS -UOCC_CONVERT_SIGNALS" \
    -DCMAKE_CXX_FLAGS="$WASM_CFLAGS -UOCC_CONVERT_SIGNALS"
cmake --build "$BUILD_DIR" --target orca_engine

# Ship OCCT's license texts next to the engine binary that embeds it.
cp "$OCCT_PREFIX/share/doc/opencascade/"{LICENSE_LGPL_21,OCCT_LGPL_EXCEPTION}.txt "$BUILD_DIR/wasm/engine/"
