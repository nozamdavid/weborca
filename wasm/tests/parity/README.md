# OrcaSlicer WebAssembly Parity Test Suite

This suite verifies numerical and structural parity between the WebAssembly slicing engine (`orca_engine.mjs` driven by `engine-core.js`) and native reference outputs.

## Checks Performed

For each test case defined in `cases.json`, `run_parity.mjs` executes:

### Check (a): Engine vs Driver (Preset Merging Verification)
- **What it proves**: Validates that the WebAssembly engine's internal `PresetBundle` preset merging produces identical config and slicing results to the native OrcaSlicer CLI's config merging.
- **Methodology**:
  1. The test case is sliced using `engine-core.js` (WebAssembly Embind engine) into `<id>.wasm.gcode`.
  2. The same machine, process, and filament presets are exported into a flattened JSON configuration file using the native CLI (`AppRun --load-settings ... --load-filaments ... --export-settings <id>.flat.json`).
  3. The spike driver (`orca_slice_driver.js`) slices the model using that flattened JSON config into `<id>.driver.gcode`.
  4. Both outputs are compared using `wasm/spike/compare_gcode.sh`.
- **Expected result**: Exit code `0` (identical normalized G-code moves and extrusions).

### Check (b): Engine vs Stored Native Reference
- **What it proves**: Confirms that WebAssembly slicing output matches G-code from a native build.
- **Methodology**:
  1. `cube-voron` is compared with `refs-current-native/cube-voron.gcode`, which a native Linux build wrote (see below).
  2. Every other case is compared with `refs-macos-x86_64/<id>.gcode`. None of these files is committed. Without one, the case is recorded as `no ref` and listed in the summary.
  3. Both comparisons use `compare_gcode.sh`.

## Portable ordering and the current native reference

The older macOS references preserve output generated before portable random distribution/shuffle and canonical clipped open-wall endpoint selection. Those changes intentionally replace standard-library-dependent traversal. The historical references remain available for investigation; they do not describe the current ordering.

The engine suite, the browser suite and the app smoke test compare the cube with `refs-current-native/cube-voron.gcode`. A native Linux Release build of OrcaSlicer 2.5.0 wrote it on 2026-11-11 from `refs-current-native/cube-voron.ini`. `wasm/reports/review-native-parity-oracle-20261111.md` records the build and the checksums.

To update this reference, slice `tests/data/20mm_cube.obj` with a native build of the current source and that INI file: Voron 2.4 300 0.4 nozzle, 0.20mm Standard @Voron, Generic PLA @System. Never replace it with G-code from the WebAssembly engine under test. Compare both outputs with `wasm/spike/compare_gcode.sh`, requiring exit 0. Keep historical macOS output under its existing platform label. Broader model and platform parity needs separate checks; one matching cube does not establish full parity.

## How to Run

### Prerequisites
From the repository root:
```bash
source wasm/scripts/env.sh             # puts Node.js 24 on the PATH
bash wasm/tests/data/fetch_models.sh   # downloads the Benchy model once
wasm/scripts/build_all.sh engine       # the engine and the spike driver
```

Check (a) also needs a native Linux OrcaSlicer, which exports the flattened configurations. The runner expects the extracted AppImage at `/tmp/orca-native/squashfs-root/AppRun`:
```bash
chmod +x /path/to/OrcaSlicer.AppImage
mkdir -p /tmp/orca-native
(cd /tmp/orca-native && /path/to/OrcaSlicer.AppImage --appimage-extract)
```

### Running Parity Tests
Run the test runner directly:
```bash
node wasm/tests/parity/run_parity.mjs
```
The runner will automatically pack required vendor profile bundles into `wasm/build/tests-node/` if not already present, run both checks for every case in `cases.json`, print a summary table, and report details of any mismatches or errors.

### Generating macOS x86_64 References
On a macOS x86_64 system (or Apple Silicon using Rosetta via `arch -x86_64`):
```bash
./wasm/tests/parity/make_refs_macos.sh /path/to/OrcaSlicer.app/Contents/MacOS/OrcaSlicer
```
This iterates over all cases in `cases.json` and outputs reference G-code files into `refs-macos-x86_64/<id>.gcode`.
`make_refs_macos.sh` does not apply the `options` of a case, so its files for those cases differ from what the engine slices.
