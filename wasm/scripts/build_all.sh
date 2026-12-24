#!/usr/bin/env bash
# Builds every compiled module the app ships and skips what already matches the source:
#   engine            wasm/build/orca-wasm64           64-bit slicing engine, up to 4 GB
#   engine-memory64   wasm/build/orca-wasm64-8gb       the same engine, up to 8 GB
#   engine-wasm32     wasm/build/orca-wasm32           for browsers without 64-bit memory
#   preview           wasm/build/orca-wasm64-preview   G-code preview
#   preview-wasm32    wasm/build/orca-wasm32-preview
#   step              wasm/build/step-module           STEP import, with its own patched OpenCASCADE
# Missing or outdated dependencies are downloaded and built first. The packed printer profiles and the
# settings layout are written too. The engine comes with the command line slicer of the parity tests.
#
# Usage: wasm/scripts/build_all.sh [module ...]
#   WASM_JOBS=3 wasm/scripts/build_all.sh                       compile jobs (default 10)
#   MEMCAP=6G wasm/scripts/memcap.sh wasm/scripts/build_all.sh  with a memory cap
# Different modules can be built at the same time from separate shells.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# Every module selects its own architecture and folders, whatever the calling shell was set up for.
unset WASM_ARCH WASM_PREFIX ORCA_RUNTIME_IDENTITIES

missing=()
for tool in cmake ninja make m4 curl unzip patch flock sha256sum; do
    command -v "$tool" >/dev/null || missing+=("$tool")
done
(source wasm/scripts/env.sh; command -v emcc >/dev/null) || missing+=("Emscripten in ~/emsdk, see wasm/deploy/README.md")
if [ ${#missing[@]} -gt 0 ]; then
    printf 'Missing build tool: %s\n' "${missing[@]}" >&2
    exit 1
fi

if [ $# -eq 0 ]; then
    set -- engine engine-memory64 engine-wasm32 preview preview-wasm32 step
fi

modules=()
for module in "$@"; do
    modules+=("$module")
    if [ "$module" = engine ]; then
        modules+=(parity-driver)
    fi
done

for module in "${modules[@]}"; do
    bash wasm/scripts/build_orca.sh "$module"
done

source wasm/scripts/env.sh
node wasm/web/tools/pack_profiles.mjs . wasm/build/web
node wasm/settings/extract_tab_layout.mjs . wasm/build/settings/layout.json

# A source file edited during a later build leaves the earlier modules old again. Say so here.
for module in "${modules[@]}"; do
    node wasm/scripts/runtime-manifest.mjs verify "$module"
done
echo "Current: $*"
