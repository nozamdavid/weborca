#!/usr/bin/env bash
# Builds one set of dependencies into WASM_PREFIX. Does nothing when the same compiler, flags, recipes and
# patches already built it. Otherwise WASM_PREFIX is emptied and everything starts from the pinned archives.
#
# Usage: [WASM_ARCH=64|32] wasm/scripts/build_deps.sh    wasm/build/prefix-wasm64 or prefix-wasm32
#        WASM_PREFIX="$PWD/wasm/build/prefix-occt-step" wasm/scripts/build_deps.sh occt    OpenCASCADE, for STEP
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
source wasm/scripts/env.sh
SET="${1:-base}"

# Fails before the first write unless WASM_PREFIX is a plain wasm/build/prefix-<name> that these dependencies may own.
RECIPE="$(node wasm/scripts/runtime-manifest.mjs recipe "$SET")"

# In dependency order: PNG and Boost need zlib, MPFR needs GMP.
deps=(zlib png jpeg expat eigen cereal nlopt libnoise gmp mpfr boost cgal tbb)
if [ "$SET" = occt ]; then
    deps=(occt)
fi

# Modules built side by side share a prefix: the first one builds it and the others wait.
mkdir -p wasm/build
exec 9>> "$WASM_PREFIX.lock"
flock 9

STAMP="$WASM_PREFIX/$SET-recipe.sha256"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$RECIPE" ]; then
    echo "Dependencies in $WASM_PREFIX are current"
    exit 0
fi

rm -rf "$WASM_PREFIX" "$WASM_PREFIX-work"
for dep in "${deps[@]}"; do
    echo "== dependency $dep"
    bash "wasm/deps/build_$dep.sh"
done
rm -rf "$WASM_PREFIX-work"

printf '%s\n' "$RECIPE" > "$STAMP"
echo "Dependencies installed to $WASM_PREFIX"
