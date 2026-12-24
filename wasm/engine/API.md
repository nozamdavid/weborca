# Orca WASM engine API (Phase 1)

Two layers:

1. `Engine`, a C++ class exposed with Embind from the `orca_engine` module (wasm/engine/).
2. JavaScript on top of it (wasm/web/): `engine-core.js` drives the Embind class and works in Node and in a Web Worker; `orca-engine.js` is the page-side promise API that talks to a Worker running `engine-worker.js`.

## Threading rule

All engine work runs on one dedicated engine pthread owned by `Engine`. The module's main runtime thread (the Worker's JS thread, or Node's main thread) only queues jobs and polls. It must never block: Emscripten creates extra pthreads (for TBB workers) through that thread, so blocking it while TBB waits for a new thread deadlocks.

Thread count for slicing is applied with `tbb::task_arena(n).execute(...)`. A slice without `threads` uses the app's Auto: all cores up to 8 below 12 cores, otherwise 12.

The engine keeps one `tbb::global_control` at that Auto number, so that parallel work outside an arena (loading vendors) does not start a worker for every core, and raises it when a slice asks for more. Keep it the only one, and never slice outside an arena no larger than it: `this_task_arena::max_concurrency()` of the default arena keeps reporting all cores, and `name_tbb_thread_pool_threads_set_locale()` (src/libslic3r/Thread.cpp) then waits forever.

## Module

- ES module, factory `createOrcaEngine(moduleOverrides) -> Promise<Module>`. Files `orca_engine.mjs`, `orca_engine.wasm`, built into `wasm/build/orca-wasm64/wasm/engine/`.
- `-sENVIRONMENT=web,worker,node`, so the same artifact runs in Node tests and in browsers.
- `Module.FS` is exported. Inputs are written into MEMFS before the job that reads them.
- Filesystem layout used by the engine:
  - `/resources`: Orca resources needed at runtime (at least `resources/info/`).
  - `/data/system`: vendor profiles, laid out like `resources/profiles` (`<Vendor>.json` plus `<Vendor>/`). `OrcaFilamentLibrary` must be present.
  - `/models`: model files.
  - `/out`: G-code output.

## Embind class `Engine`

```text
new Engine()
submit(op: string, argsJson: string): number   // queue a job, returns job id (> 0)
poll(jobId: number): string                    // "" while pending, else a JSON result (see below); the result is dropped after it is returned once
progress(): string                             // JSON {"jobId": n, "percent": 0-100, "text": "..."} for the running slice, {"jobId": 0} otherwise
cancel(): void                                 // cancel the running slice; safe to call at any time from the main thread
delete()                                       // Embind destructor: stops the engine thread after the current job
```

Every result is JSON: `{"ok": true, "result": <op result>}` or `{"ok": false, "error": "message"}`. A canceled slice returns `{"ok": false, "canceled": true, "error": "canceled"}`.

Jobs run strictly in submission order.

### Ops

| op | args | result |
| :--- | :--- | :--- |
| `init` | `{"resourcesDir": "/resources", "dataDir": "/data"}` | `{}` |
| `loadVendors` | `{}` | `{"vendors": [{"name": "Voron", "printers": n, "processes": n, "filaments": n}]}` loads every vendor found in `<dataDir>/system` into a fresh PresetBundle. The open project stays as it was: its settings (colours, prime tower, flushing volumes, plate type), the presets it brought and the selected presets with their values. Only when a selected preset is gone are the selections matched by name |
| `listPresets` | `{"kind": "printer" \| "process" \| "filament", "compatibleOnly": bool}` | `[{"name", "vendor", "bundle", "isSystem", "isCompatible", "inherits"}]`; `vendor` is the brand's display name and `bundle` its id (both empty without a brand); `compatibleOnly` filters by the selected printer (and process for filaments) |
| `getCompatiblePresets` | `{"printer": "...", "printerName": "...", "printerOverrides": {key: val}, "process": "...", "processName": "...", "processOverrides": {key: val}, "userPresets": [{"name", "kind", "inherits", "values": {key: val}}]}` | `{"compatibleUserPresets": [...], "compatibleProcesses": [...], "compatibleFilaments": [...]}`; tests preset compatibility without mutating active selection. `process` is a system process, `processName` the user process based on it and `processOverrides` its values. With `process`, filaments must fit the printer and that process. Without it, the engine picks a process for the printer, so a caller that cares about filaments limited to certain processes passes one. User presets without their own compatibility lists inherit compatibility from their parent system preset |
| `selectPresets` | `{"printer": "...", "process": "...", "filaments": ["..."]}` | `{"printer", "process", "filaments"}` actually selected; error if a name is unknown. Clears option overrides |
| `getConfig` | `{}` | `{key: serializedValue}` for the full config slicing will use (presets merged plus overrides) |
| `getPresetConfig` | `{"kind": "printer" \| "process" \| "filament", "name": "..."}` | `{key: serializedValue}` for the options of that one preset (inheritance resolved), without selecting it or applying overrides; error if the name is unknown |
| `setOptions` | `{"options": {key: serializedValue}}` | `{"errors": [{"key", "error", "code", "fatal"}]}`; batch option overrides with atomic rollback for fatal errors (`invalid_value`, `unsupported_type`); forward-compatible unknown keys return non-fatal errors (`code: "unknown_key"`, `fatal: false`) allowing valid options in the batch to apply |
| `normalizeOptions` | `{"options": {key: value}, "preset": {"kind": "process" \| "printer", "name": "<system preset>"}}` (`preset` optional) | `{"options": {key: serializedValue}, "errors": [...]}`; migrates old keys and values without applying them. With `preset`, a value that has one entry per column of that preset (desktop saves X1C process presets with 2, H2D with 7) is reduced to the columns the selected printer uses; `machine_max_speed_x` and its like keep two entries per column. Values that already have the setup's length stay |
| `resetOptions` | `{}` or `{"key": "...", "filamentIndex": n, "layoutIndex": n}` or `{"filamentIndex": n, "overrides": {key: serializedValue}, "baseline": {key: serializedValue}}` | `{}` for direct resets; `{"filamentOverrides": {key: serializedValue}}` for projecting the remaining override map |
| `setupCalibration` | `{"mode": CalibMode, "start", "end", "step", "extruder_id", "print_numbers", "nozzle_based_resize", "vfa_layer_height", "speeds": [...], "accelerations": [...], "test_model", "freqStartX", "freqEndX", "freqStartY", "freqEndY", "shaper_type", "meshes": {"<model>.drc": "<decoded STL path>"}}` | `{"ok": true}`; ports desktop `Plater::calib_*` (CalibMode 1-3 PA, 6 temperature, 7 max volumetric speed, 8 VFA, 9 retraction, 10 input shaping frequency (`start` is the damping factor), 11 input shaping damping (`start`/`end` damping, `freqStartX/Y`, `shaper_type`), 12 cornering (`start`/`end`, `test_model` 0-2)) (wasm/engine/CalibOps.cpp): replaces the plate with the calibration model, cuts and configures it like desktop, and stores the calib params `slice` applies. The engine has no Draco decoder, so the caller decodes `resources/calib/**/*.drc` to STL first. A missing or unreadable mesh is an error. The calibration belongs to the objects it made and to their copies (clone, paste, plate copy; cut, split and merge hand it on) and applies to a plate only when one of them prints there. It ends when none of them is left in the project or on the clipboard, on a replacing load (`loadModel`), on `openProject` and on `setCalibration(null)`; `addModel` keeps it. Each object of a PA pattern is a handle that owns its G-code block, saved with the object in the 3MF: after every change, a plate's layer events hold the blocks of the printable handles on that plate, placed where they stand while the calibration is active, and the user's own custom G-code. `openProject` adopts the blocks of a project saved without these marks by the `pa_pattern_` names, and removes a block with no handle, with a `pa_pattern` warning; `loadModel` and `addModel` drop the marks. Deleting everything clears all layer events, as on desktop |
| `getCalibration` | `{}` | `null`, or the calibration under the argument names of `setupCalibration` (without `meshes`) plus `"objects": [position in the object list]` and `"events": [{"printZ", "gcode"}]` (the project's PA pattern events; `setCalibration` does not need them) |
| `setCalibration` | `{"calibration": <getCalibration result> \| null}` | `{}`; call it after `openProject` to restore what `getCalibration` returned before `saveProject`, as undo needs. It does not add or remove layer events: the project file carries them |
| `parsePreset` | `{"format": "json" \| "ini", "text": "..."}` | `{"config": {key: serializedValue}, "meta": {"name", "inherits", "type", ...}, "droppedKeys": [...]}`; loads one desktop preset file with desktop's loader (`load_from_json` / `load_from_ini_string`), including legacy key migration; unknown keys are dropped; error on malformed JSON |
| `loadModel` | `{"path": "/models/x.stl"}` | `{"objects": [{"name", "instances", "volumes", "size": [x, y, z]}]}`; replaces the current model |
| `loadStepMesh` | `{"path": "/models/x.step.stm", "name": "x.step", "replace": false}` | `{"objects": [{"id", "name", "instances", "volumes", "size": [x, y, z]}]}`; imports the packed `STM1` mesh written by the lazily loaded STEP module (wasm/step, `step_tessellate_to_file`) and removes the file from MEMFS. Builds the model the OCCT importer built: one object named `name` (directory parts are stripped) and one volume per solid with the solid's name, each through `TriangleMesh::from_stl`, so the mesh is bit-identical to the former `loadModel` of the STEP file. `replace: true` replaces the current model like `loadModel`; the default `false` appends and centers like `addModel`. The packed file is parsed completely before the model is touched, so malformed input (bad magic, truncation, trailing bytes, non-finite positions, out-of-range indices, no solids) throws `Malformed STEP mesh: ...` / `Meshing of a model file failed or no valid shape.` and leaves the model unchanged. The engine is built with `SLIC3R_WITH_OCCT=OFF`; `loadModel`/`addModel` of a `.step`/`.stp` file throws `STEP format is not supported in this build (OCCT disabled); ...`. Packed layout (little endian): `"STM1"`, `u32 solid_count`, per solid `u32 name_length`, UTF-8 name, `u32 vertex_count`, `u32 triangle_count`, `f32 xyz[vertex_count*3]`, `u32 indices[triangle_count*3]` (wasm/step/main.cpp) |
| `arrange` | `{}` | `{}`; centers on the bed and arranges, same as wasm/spike/slice_driver.cpp |
| `slice` | `{"outPath": "/out/plate_1.gcode", "threads": n}` | `{"gcodePath", "gcodeBytes", "layers", "printTimeS", "filamentMm", "filamentG", "warnings": ["..."], "toolpathOutside"}`. `toolpathOutside` is true when a printing path leaves the bed; `warnings` then has desktop's "A G-code path goes beyond plate boundaries.", and path conflicts between objects appear there with desktop's "Conflicts of G-code paths have been found at layer …" text. |
| `getConfigDef` | `{"keys": [...]}` (optional, all keys when absent; unknown keys are skipped) | `{key: {"type", "label", "fullLabel", "category", "tooltip", "sidetext", "mode", "min", "max", "default", "enumValues", "enumLabels", "nullable", "readonly", "multiline", "guiType", "guiFlags"}}` from `print_config_def`; unset fields are omitted, strings are untranslated. Full schema and examples: API-configdef.md |
| `autoOrient`, `getPlanarFacets`, `placeOnFace`, `splitObject`, `splitVolume`, `simplifyVolume`, `meshBoolean`, `addSvg`, `updateSvg`, `getSvg`, `setBrimEars`, `getBrimEars`, `clearBrimEars` | see API-edit-ops.md | object editing ops |

Slicing must produce G-code identical (wasm/spike/compare_gcode.sh exit 0) to `wasm/spike/slice_driver.cpp` for the same model, presets and arrangement.

For `setOptions`, batch evaluation uses atomic rollback for known options:
- If any known option fails type checks or deserialization, the entire batch is rejected with fatal errors (`code: "invalid_value"` or `"unsupported_type"`, `fatal: true`), and existing overrides in `m_options_override` remain unchanged.
- Unknown keys are ignored for override mutation and returned as non-fatal errors (`code: "unknown_key"`, `fatal: false`) for forward compatibility, allowing any sibling valid options in the batch to apply.

For `resetOptions` with `overrides`, only the specified filament's vector cells are replaced; other slots and project-wide settings remain in the returned map. The optional `baseline` supplies effective serialized values from saved user presets. Without it, the selected system presets supply the baseline. This projection returns a map without applying it to the engine; the caller reapplies the map with its selected preset values.

`mergeFilamentPresets` validates known numeric values before composing slot vectors and throws on malformed values. Unknown keys are skipped for forward compatibility. Composition does not mutate the active engine configuration.

## JavaScript (wasm/web/)

### engine-core.js (Node and Worker)

```js
const core = await createEngineCore({ moduleFactory, locateFile, threads });
core.writeFile(path, bytes); core.readFile(path) -> Uint8Array; core.mkdirp(path);
await core.call(op, args, { onProgress, signal }) // submit + poll every 16 ms; AbortSignal calls cancel()
await core.addVendorBundle(bundle)                // writes a packed vendor bundle into /data/system
await core.loadModel(fileName, bytes)             // writes /models/<fileName>, runs loadModel
await core.loadStepMesh(fileName, packed, { replace }) // writes /models/<fileName>.stm, runs loadStepMesh
core.dispose()
```

### orca-engine.js (page side)

```js
const engine = await OrcaEngine.create({ workerUrl, profilesUrl, threads });
await engine.loadVendors(['Voron']);          // fetches packed bundles, OrcaFilamentLibrary added automatically
await engine.listPresets('printer', { compatibleOnly: false });
await engine.selectPresets({ printer, process, filaments });
await engine.getConfig();
await engine.setOptions({ layer_height: '0.2' });
await engine.resetOptions();
await engine.loadModel(fileName, bytes);
await engine.loadStepMesh(fileName, packedMesh, { replace: false }); // STEP: packed mesh from the STEP module (the engine has no OCCT)
await engine.arrange();
const r = await engine.slice({ onProgress, signal }); // r.gcode is a Uint8Array plus the slice stats
engine.dispose();
```

Default thread count (`autoThreads()` of engine-core.js): all cores up to 8 below 12 cores, otherwise 12.

### Packed vendor bundle

`wasm/web/tools/pack_profiles.mjs` writes `<out>/profiles/<Vendor>.json` = `{"vendor": "Voron", "files": {"Voron.json": "<text>", "Voron/machine/....json": "<text>"}}` and `<out>/profiles/index.json` = `[{"name", "bytes"}]`, plus `<out>/resources.json` with the same shape for the runtime resources (`info/**`).
