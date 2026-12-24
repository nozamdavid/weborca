# WebOrca checks

Two GitHub workflows cover the WebAssembly port:

- [weborca-check.yml](../../.github/workflows/weborca-check.yml) runs on every pull request, and every push to `main`, that touches `wasm/**`, `src/**`, a build input or a resource the app ships. It compiles nothing and starts no browser.
- [wasm.yml](../../.github/workflows/wasm.yml) builds every runtime, the app and the parity results. It is started by hand (`workflow_dispatch`), because a build without a cache compiles all C++ dependencies and takes hours. It has been checked with `actionlint` and its commands were run locally; it has not run on GitHub yet.

## Run the source checks locally

These are the commands of `weborca-check.yml`. They take about a minute and need:

- Node 22 or newer
- [actionlint](https://github.com/rhysd/actionlint/releases/tag/v1.7.7) 1.7.7 for `check.sh`
- CMake, Ninja, `patch` and `flock` for the build script tests
- ImageMagick (`convert`) for the model thumbnail suite

```sh
npm ci --prefix wasm/app
npm ci --prefix wasm/tests
bash wasm/ci/check.sh --check
npm --prefix wasm/app run check:locales
wasm/app/node_modules/.bin/tsc -p wasm/app --noEmit
node --test wasm/ci/*.test.mjs
node wasm/ci/run-node-tests.mjs --source
```

`check.sh` checks the workflow files, shell syntax, referenced scripts and test data, and that every runtime of
`wasm/scripts/runtime-manifest.mjs` is built by the workflow and packaged by the Dockerfile. The tests in this folder
run the build scripts on a tiny source tree with a stand-in for the compiler.

## Run the suites that need compiled modules

Build them first with `wasm/scripts/build_all.sh`; the [deploy README](../deploy/README.md#build-and-run) lists the tools it needs.

```sh
bash wasm/tests/data/fetch_models.sh        # downloads the Benchy model once
node wasm/ci/run-node-tests.mjs             # every suite in wasm/tests/node that starts no browser
npx --prefix wasm/tests playwright install chromium
node wasm/ci/run-node-tests.mjs --browser   # the suites that start Chromium
```

`--list` prints the selection without running it. The runner reads each file to decide where it belongs: a suite
that calls `chromium.launch(` is a browser suite, and one that uses `ORCA_ENGINE_MODULE` or `lib/storeHarness`
needs an engine. New suites need no registration.

`ORCA_ENGINE_MODULE`, `ORCA_ENGINE_WASM32_MODULE` and `ORCA_STEP_MODULE` select other builds than those in `wasm/build`.

## Jobs of wasm.yml

| Job | Runner | What it does |
| --- | --- | --- |
| `runtime` | `ubuntu-24.04`, once per runtime | Installs Emscripten 6.0.11 and runs `build_all.sh <runtime>`. Uploads `orca-runtime-<runtime>`: the module, its manifest and its receipt. The `engine` job adds the parity driver. |
| `app` | `ubuntu-24.04` | Verifies all runtimes against the source and builds the web app. Uploads `orca-wasm-app-dist`. |
| `test-node` | `ubuntu-24.04` | Verifies all runtimes, then runs the Node suites, the memory recovery test and the parity checks below. |
| `test-browser` | `ubuntu-24.04` | Runs the browser suites, the worker tests and the app smoke test. Uploads `browser-test-results`. |
| `refs-macos` | `macos-14`, only with a DMG address | Slices the parity cases with the native macOS app. Uploads `refs-macos-x86_64`. |

Heavy steps on Linux run under `wasm/scripts/memcap.sh`, which limits a command and its children to 10 GB. The
first step of each job starts the systemd user session that this needs, and stops the job when no limit is enforced.

The optional inputs are the address and SHA-256 checksum of a native Linux AppImage (for the native parity
check) and of a native macOS DMG (for the reference files). A download without the right checksum is rejected.

## What each parity check compares

Understanding the distinct parity checks is critical:

### Check (a): Engine vs. Spike Driver (Preset Merging Verification via `run_parity.mjs`)
- **Purpose**: Validates that the WebAssembly engine's internal `PresetBundle` merging logic produces identical configuration and slicing output to native OrcaSlicer CLI config merging.
- **Mechanism**:
  1. Test case is sliced with `orca_engine.mjs` using internal bundle merging.
  2. Native Linux CLI exports flattened configuration (`--export-settings <id>.flat.json`).
  3. Spike driver (`orca_slice_driver.js`) slices using that flattened config.
  4. Both G-code outputs are compared with `compare_gcode.sh`.
- **Note**: This check validates configuration merging parity between Embind engine and spike driver. **It is NOT native Linux toolpath parity.** Do not mislabel this driver comparison as native parity.

### Check (b): Engine vs. Stored Native Reference (via `run_parity.mjs`)
- **Purpose**: Validates numerical and toolpath parity of WebAssembly output against pre-recorded native OrcaSlicer builds.
- **References**:
  - `cube-voron` is compared with [`refs-current-native/cube-voron.gcode`](../tests/parity/refs-current-native/cube-voron.gcode), which a native Linux build of OrcaSlicer 2.5.0 wrote.
  - The other cases are compared with `refs-macos-x86_64/<id>.gcode`. None is committed, so they report as `no ref` in the summary without failing.

### Check (c): Real Native Linux Parity (`native-parity.mjs`)
- **Purpose**: Directly compares real native Linux x86_64 AppImage slicing against WebAssembly engine slicing across three representative cases (`cube-voron`, `benchy-voron`, `cube-bbl`).
- **Observed Status**:
  - All three cases currently exhibit differing toolpath lines (exit code 2).
  - The underlying root causes remain unverified; no causal diagnosis attributing mismatches to standard library differences is asserted.
  - **No Silent Passing**: `native-parity.mjs` exits with code 2 when mismatches occur. The workflow step executes it without masking (`no || true`, no `continue-on-error: true`). When native parity verification is requested in CI, these mismatches will fail the step.

### Reproducible Reference Pinning & Integrity Verification
- URLs are not assumed to be immutable; repeatability and integrity are strictly enforced via expected SHA-256 checksums (`NATIVE_APPIMAGE_SHA256` for Linux CLI; `NATIVE_MACOS_DMG_SHA256` for macOS DMG).
- Checksums are verified via `sha256sum -c -` (Linux) or `shasum -a 256 -c -` (macOS Darwin) before extraction or mounting.
- If checksum inputs are absent or verification fails, CI rejects the input with an explicit error rather than accepting unverified binaries.
