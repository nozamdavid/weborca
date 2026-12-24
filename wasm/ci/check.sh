#!/usr/bin/env bash
# ==============================================================================
# wasm/ci/check.sh - Local and CI Validation Entrypoint for OrcaSlicer WebAssembly
#
# Validates paths, configuration, runtime packaging, shell syntax, and YAML
# without running heavy builds or installing new toolchains.
#
# Usage:
#   bash wasm/ci/check.sh [--check]
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

cd "$REPO_ROOT"

case "${1:---check}" in
    --check) ;;
    -h | --help)
        echo "Usage: bash wasm/ci/check.sh [--check]"
        echo "  --check   Validate CI configuration, paths, and environment without running builds"
        exit 0 ;;
    *)
        echo "Unknown option: $1" >&2
        echo "Usage: bash wasm/ci/check.sh [--check]" >&2
        exit 1 ;;
esac

ERRORS=0
WARNINGS=0

log_info()  { echo "[INFO]  $*"; }
log_ok()    { echo "[OK]    $*"; }
log_warn()  { echo "[WARN]  $*"; WARNINGS=$((WARNINGS + 1)); }
log_error() { echo "[ERROR] $*"; ERRORS=$((ERRORS + 1)); }

echo "=== OrcaSlicer WebAssembly CI Validation ==="
log_info "Repository root: $REPO_ROOT"

# ------------------------------------------------------------------------------
# 1. YAML Configuration & Parser / Schema Validation
# ------------------------------------------------------------------------------
echo ""
echo "--- 1. YAML Configuration & Parser / Schema Validation ---"
TARGET_WORKFLOW=".github/workflows/wasm.yml"
WORKFLOW_FILES=(.github/workflows/*.yml)

for wf in "$TARGET_WORKFLOW" .github/workflows/weborca-check.yml; do
    if [ -f "$wf" ]; then
        log_ok "Workflow found: $wf"
    else
        log_error "Workflow not found: $wf"
    fi
done

# A tag can be moved to other code later, a commit cannot.
if grep -nE '^\s*(- )?uses:' "${WORKFLOW_FILES[@]}" | grep -vE '@[0-9a-f]{40} # v[0-9.]+$'; then
    log_error "The actions above are not pinned to a commit with its version as a comment"
else
    log_ok "Every action is pinned to a commit"
fi

for wf in "${WORKFLOW_FILES[@]}"; do
    echo "Validating syntax and schema for $wf..."
    # Check for actionlint (GitHub schema validation)
    if command -v actionlint >/dev/null 2>&1; then
        log_info "actionlint found, validating GitHub Actions schema for $wf..."
        if actionlint -shellcheck= "$wf"; then
            log_ok "actionlint: GitHub Actions schema valid for $wf"
        else
            log_error "actionlint: schema validation failed for $wf"
        fi
    else
        log_error "actionlint: not installed; install official v1.7.7 to validate workflows"
    fi

    # Check for yamllint
    if command -v yamllint >/dev/null 2>&1; then
        log_info "yamllint found, running yamllint on $wf..."
        if yamllint -d "{extends: default, rules: {line-length: disable}}" "$wf"; then
            log_ok "yamllint passed on $wf"
        else
            log_warn "yamllint reported issues on $wf"
        fi
    fi

    # Validate with Python PyYAML (standard lightweight syntax parser)
    if command -v python3 >/dev/null 2>&1; then
        if python3 -c "import yaml" >/dev/null 2>&1; then
            if python3 -c "import yaml; yaml.safe_load(open('$wf'))" >/dev/null 2>&1; then
                log_ok "PyYAML: successfully validated YAML syntax for $wf (syntax validation only; not GitHub schema validation)"
            else
                log_error "PyYAML: failed to parse $wf"
            fi
        else
            log_warn "python3 PyYAML module not available for YAML syntax validation"
        fi
    else
        log_warn "python3 not available to parse YAML"
    fi
done

# ------------------------------------------------------------------------------
# 2. Shell Script Syntax Validation (bash -n)
# ------------------------------------------------------------------------------
echo ""
echo "--- 2. Shell Script Syntax Checks (bash -n) ---"
SHELL_SCRIPTS=(
    wasm/ci/*.sh
    wasm/scripts/*.sh
    wasm/deps/*.sh
    "wasm/tests/data/fetch_models.sh"
    "wasm/tests/parity/make_refs_macos.sh"
)

for script in "${SHELL_SCRIPTS[@]}"; do
    if [ -f "$script" ]; then
        if bash -n "$script"; then
            log_ok "bash -n: $script syntax valid"
        else
            log_error "bash -n: $script failed syntax check"
        fi
    else
        log_error "Script not found: $script"
    fi
done

# ------------------------------------------------------------------------------
# 3. Referenced Static Paths, Build Tooling & Test Preconditions
# ------------------------------------------------------------------------------
echo ""
echo "--- 3. Static Path & Precondition Verification ---"
REQUIRED_PATHS=(
    "wasm/scripts/env.sh"
    "wasm/scripts/memcap.sh"
    "wasm/scripts/build_all.sh"
    "wasm/scripts/build_deps.sh"
    "wasm/scripts/build_orca.sh"
    "wasm/ci/start-user-session.sh"
    "wasm/preview/CMakeLists.txt"
    "wasm/settings/extract_tab_layout.mjs"
    "wasm/web/tools/pack_profiles.mjs"
    "wasm/app/package.json"
    "wasm/app/package-lock.json"
    "wasm/tests/package.json"
    "wasm/tests/package-lock.json"
    "wasm/tests/data/fetch_models.sh"
    "wasm/tests/parity/run_parity.mjs"
    "wasm/tests/parity/native-parity.mjs"
    "wasm/tests/stress/memory-recovery.mjs"
    "wasm/tests/parity/cases.json"
    "wasm/tests/parity/make_refs_macos.sh"
    "wasm/tests/browser/run.mjs"
    "wasm/tests/app/smoke.mjs"
)

for req in "${REQUIRED_PATHS[@]}"; do
    if [ -f "$req" ] || [ -d "$req" ]; then
        log_ok "Path exists: $req"
    else
        log_error "Missing required path: $req"
    fi
done

# Verify test model fixture preconditions in clean checkout
STATIC_FIXTURES=(
    "tests/data/20mm_cube.obj"
    "tests/data/extruder_idler.obj"
    "tests/data/frog_legs.obj"
    "wasm/tests/data/two_cubes_multi.3mf"
)
for fix in "${STATIC_FIXTURES[@]}"; do
    if [ -f "$fix" ]; then
        log_ok "Clean checkout test fixture exists: $fix"
    else
        log_error "Missing clean checkout test fixture: $fix"
    fi
done

# Verify required vendor profiles for parity and tests exist
VENDOR_PROFILES=(
    "resources/profiles/Voron"
    "resources/profiles/OrcaFilamentLibrary"
    "resources/profiles/BBL"
    "resources/profiles/Prusa"
)
for vp in "${VENDOR_PROFILES[@]}"; do
    if [ -d "$vp" ]; then
        log_ok "Vendor profiles directory exists: $vp"
    else
        log_error "Missing vendor profiles directory: $vp"
    fi
done

# Check dependency build scripts
DEP_SCRIPTS=(
    "wasm/deps/common.sh"
    "wasm/deps/build_occt.sh"
    "wasm/deps/build_zlib.sh"
    "wasm/deps/build_png.sh"
    "wasm/deps/build_jpeg.sh"
    "wasm/deps/build_expat.sh"
    "wasm/deps/build_eigen.sh"
    "wasm/deps/build_cereal.sh"
    "wasm/deps/build_nlopt.sh"
    "wasm/deps/build_libnoise.sh"
    "wasm/deps/build_gmp.sh"
    "wasm/deps/build_mpfr.sh"
    "wasm/deps/build_cgal.sh"
    "wasm/deps/build_tbb.sh"
    "wasm/deps/build_boost.sh"
)
for dep in "${DEP_SCRIPTS[@]}"; do
    if [ -f "$dep" ]; then
        log_ok "Dependency script exists: $dep"
    else
        log_error "Missing dependency script: $dep"
    fi
done

# Require the original core suites; additional suites are welcome.
NODE_TESTS=(wasm/tests/node/*.test.mjs)
if [ ${#NODE_TESTS[@]} -ge 15 ] && [ -f wasm/tests/node/engine.test.mjs ]; then
    log_ok "Found ${#NODE_TESTS[@]} Node test suite files including engine.test.mjs:"
    for tf in "${NODE_TESTS[@]}"; do
        echo "        - $(basename "$tf")"
    done
else
    log_error "Expected at least 15 Node suites including engine.test.mjs, found ${#NODE_TESTS[@]}"
fi

# ------------------------------------------------------------------------------
# 4. Runtimes: one table, one workflow job and one image input each
# ------------------------------------------------------------------------------
echo ""
echo "--- 4. Runtimes in the Workflow and the Image Build ---"

# The table is in wasm/scripts/runtime-manifest.mjs; vite.config.ts reads it directly.
RUNTIMES="$(node --input-type=module -e "
import { runtimes } from './wasm/scripts/runtime-manifest.mjs';
for (const [name, { dir }] of Object.entries(runtimes)) console.log(name, dir);
")"
while read -r runtime dir; do
    if grep -q "{runtime: $runtime, .*dir: $dir," "$TARGET_WORKFLOW"; then
        log_ok "$TARGET_WORKFLOW builds $runtime in $dir"
    else
        log_error "$TARGET_WORKFLOW does not build $runtime in $dir"
    fi
    if grep -q "^COPY $dir/ /workspace/$dir/" wasm/deploy/Dockerfile && grep -qx "!$dir/runtime-manifest.json" wasm/deploy/Dockerfile.dockerignore; then
        log_ok "The image build takes $runtime from $dir"
    else
        log_error "wasm/deploy/Dockerfile or its ignore file leaves out $runtime in $dir"
    fi
done <<< "$RUNTIMES"
if grep -nE '^!.*/$' wasm/deploy/Dockerfile.dockerignore; then
    log_error "A line for a folder alone lets everything below it into the image context"
else
    log_ok "The image context takes files, never whole folders"
fi

# ------------------------------------------------------------------------------
# 5. Environment & Runner Memory Scoping Assessment
# ------------------------------------------------------------------------------
echo ""
echo "--- 5. Environment & Runner Memory Boundary Assessment ---"

# Check Node heap cap
case " ${NODE_OPTIONS:-} " in
    *" --max-old-space-size=2048"*)
        log_ok "NODE_OPTIONS heap cap is active: $NODE_OPTIONS"
        ;;
    *" --max-old-space-size="*)
        log_warn "NODE_OPTIONS has a custom heap cap: $NODE_OPTIONS (workflow expects 2048)"
        ;;
    *)
        log_warn "NODE_OPTIONS currently unset in local shell (CI workflow template enforces --max-old-space-size=2048)"
        ;;
esac

# Check build parallelism cap
WASM_JOBS_VAL="${WASM_JOBS:-10}"
if [ "$WASM_JOBS_VAL" -le 6 ]; then
    log_ok "WASM_JOBS cap <= 6 ($WASM_JOBS_VAL)"
else
    log_warn "WASM_JOBS is currently $WASM_JOBS_VAL locally (CI workflow template enforces max 6 jobs)"
fi

# Check systemd-run --user capability locally
if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet true 2>/dev/null; then
    log_ok "systemd-run --user is functional on local host for wasm/scripts/memcap.sh (10GB scoped cgroup execution)"
else
    log_warn "systemd-run --user is not currently active in local environment"
fi

# The step that starts the session, and the heavy commands that run under the limit.
for command in "bash wasm/ci/start-user-session.sh" "wasm/scripts/memcap.sh wasm/scripts/build_all.sh" \
    "wasm/scripts/memcap.sh npm --prefix wasm/app run build" "wasm/scripts/memcap.sh node wasm/ci/run-node-tests.mjs"; do
    if grep -q "$command" "$TARGET_WORKFLOW"; then
        log_ok "$TARGET_WORKFLOW runs $command"
    else
        log_error "$TARGET_WORKFLOW does not run $command"
    fi
done

# ------------------------------------------------------------------------------
# 6. Native Parity Reference Distinction, CLI Flags & Runner Input Integrity
# ------------------------------------------------------------------------------
echo ""
echo "--- 6. Native Parity CLI Flags, Inputs & Reference Distinction ---"

# The native parity suite, the engine it tests and the native program it compares with.
for text in "wasm/scripts/memcap.sh node wasm/tests/parity/native-parity.mjs" "NATIVE_ORCA: /tmp/orca-native/squashfs-root/AppRun" \
    "ORCA_ENGINE_MODULE: wasm/build/orca-wasm64/wasm/engine/orca_engine.mjs"; do
    if grep -q "$text" "$TARGET_WORKFLOW"; then
        log_ok "$TARGET_WORKFLOW has $text"
    else
        log_error "$TARGET_WORKFLOW lacks $text"
    fi
done

# A mismatch with the native slicer must fail the job.
if grep "native-parity.mjs" "$TARGET_WORKFLOW" | grep -q "|| true" \
   || grep -B12 -A3 "native-parity.mjs" "$TARGET_WORKFLOW" | grep -q "continue-on-error:\s*true"; then
    log_error "$TARGET_WORKFLOW hides a native parity mismatch"
else
    log_ok "$TARGET_WORKFLOW does not hide a native parity mismatch"
fi

# Trace native CLI flags in parity runners
echo "Tracing native CLI flags in parity runners..."
if grep -q "\-\-load-settings" wasm/tests/parity/native-parity.mjs \
   && grep -q "\-\-load-filaments" wasm/tests/parity/native-parity.mjs \
   && grep -q "\-\-slice" wasm/tests/parity/native-parity.mjs \
   && grep -q "\-\-outputdir" wasm/tests/parity/native-parity.mjs; then
    log_ok "native-parity.mjs uses valid native CLI flags (--load-settings, --load-filaments, --slice 0, --outputdir)"
else
    log_error "native-parity.mjs CLI flags do not match native CLI requirements"
fi

if grep -q "\-\-load-settings" wasm/tests/parity/run_parity.mjs \
   && grep -q "\-\-load-filaments" wasm/tests/parity/run_parity.mjs \
   && grep -q "\-\-export-settings" wasm/tests/parity/run_parity.mjs; then
    log_ok "run_parity.mjs uses valid native CLI config export flags (--load-settings, --load-filaments, --export-settings)"
else
    log_error "run_parity.mjs CLI flags do not match native CLI export requirements"
fi

if grep -q "\-\-load-settings" wasm/tests/parity/make_refs_macos.sh \
   && grep -q "\-\-load-filaments" wasm/tests/parity/make_refs_macos.sh \
   && grep -q "\-\-slice" wasm/tests/parity/make_refs_macos.sh \
   && grep -q "\-\-outputdir" wasm/tests/parity/make_refs_macos.sh; then
    log_ok "make_refs_macos.sh uses valid native CLI flags (--load-settings, --load-filaments, --slice 0, --outputdir)"
else
    log_error "make_refs_macos.sh CLI flags do not match native CLI requirements"
fi

# Check committed reference files
REFS_DIR="wasm/tests/parity/refs-macos-x86_64"
if [ -d "$REFS_DIR" ]; then
    COMMITTED_REFS=("$REFS_DIR"/*.gcode)
    if [ -f "${COMMITTED_REFS[0]}" ]; then
        log_ok "Committed macOS x86_64 reference files (${#COMMITTED_REFS[@]} found):"
        for rf in "${COMMITTED_REFS[@]}"; do
            echo "        - $(basename "$rf")"
        done
    else
        log_warn "No .gcode reference files found in $REFS_DIR"
    fi
else
    log_warn "Reference directory $REFS_DIR does not exist"
fi

# ------------------------------------------------------------------------------
# Summary
# ------------------------------------------------------------------------------
echo ""
echo "=== Validation Summary ==="
echo "Errors:   $ERRORS"
echo "Warnings: $WARNINGS"

if [ $ERRORS -gt 0 ]; then
    echo "[FAIL] Validation failed with $ERRORS error(s)." >&2
    exit 1
else
    echo "[PASS] Validation succeeded."
    exit 0
fi
