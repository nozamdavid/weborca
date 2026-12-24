#!/usr/bin/env bash
# Compiler, flags and folders for every build script. Source it from bash or zsh.
#   WASM_ARCH=64|32     architecture (default 64)
#   WASM_PREFIX=<dir>   dependency prefix (default wasm/build/prefix-wasm$WASM_ARCH)
#   WASM_JOBS=<n>       parallel compile jobs (default 10)

# Resolve script directory and repo root
if [ -n "${BASH_SOURCE[0]:-}" ]; then
    _ENV_SCRIPT="${BASH_SOURCE[0]}"
elif [ -n "${ZSH_VERSION:-}" ]; then
    eval '_ENV_SCRIPT=${(%):-%x}'
else
    _ENV_SCRIPT="$0"
fi

_REPO_ROOT="$(cd "$(dirname "$_ENV_SCRIPT")/../.." >/dev/null 2>&1 && pwd -P)"

# In zsh, enable word splitting on unquoted variables so flags like $WASM_CFLAGS expand properly
if [ -n "${ZSH_VERSION:-}" ]; then
    setopt shwordsplit
fi

# Source emsdk environment quietly
export EMSDK_QUIET=1
if [ -f "$HOME/emsdk/emsdk_env.sh" ]; then
    # shellcheck source=/dev/null
    source "$HOME/emsdk/emsdk_env.sh" >/dev/null 2>&1
elif [ -n "${EMSDK:-}" ] && [ -f "$EMSDK/emsdk_env.sh" ]; then
    # shellcheck source=/dev/null
    source "$EMSDK/emsdk_env.sh" >/dev/null 2>&1
else
    echo "Error: emsdk_env.sh not found in ~/emsdk" >&2
fi

# Ensure the node provided by emsdk takes precedence in PATH
if [ -n "${EMSDK_NODE:-}" ]; then
    export PATH="$(dirname "$EMSDK_NODE"):$PATH"
fi

# Cap the JS heap of every node started from here (tests, vite, tsc, Playwright).
# Wasm memory is outside this heap; wasm/scripts/memcap.sh caps the whole process.
case " ${NODE_OPTIONS:-} " in
    *" --max-old-space-size="*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=${NODE_HEAP_MB:-2048}" ;;
esac

# Compiler flags and options of the calling shell would end up in the modules without anyone knowing.
unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS EMCC_CFLAGS EM_CONFIG
unset CMAKE_TOOLCHAIN_FILE CMAKE_C_COMPILER_LAUNCHER CMAKE_CXX_COMPILER_LAUNCHER

export WASM_ARCH="${WASM_ARCH:-64}"
export WASM_PREFIX="${WASM_PREFIX:-${_REPO_ROOT}/wasm/build/prefix-wasm${WASM_ARCH}}"
unset _ENV_SCRIPT _REPO_ROOT

# runtime-manifest.mjs has the same flags and refuses others.
case "$WASM_ARCH" in
    64) export WASM_CFLAGS="-sMEMORY64=1 -pthread -fwasm-exceptions -O2" ;;
    32) export WASM_CFLAGS="-pthread -fwasm-exceptions -O2" ;;
    *) echo "Error: WASM_ARCH is '$WASM_ARCH', expected 64 or 32" >&2; return 1 ;;
esac
case "$WASM_ARCH:$WASM_PREFIX" in
    64:*/prefix-wasm32 | 32:*/prefix-wasm64)
        echo "Error: $WASM_PREFIX is not for WASM_ARCH=$WASM_ARCH; unset WASM_PREFIX" >&2; return 1 ;;
esac

export WASM_JOBS="${WASM_JOBS:-10}"
# For every "cmake --build" without its own -j, as in the dependency recipes.
export CMAKE_BUILD_PARALLEL_LEVEL="$WASM_JOBS"
