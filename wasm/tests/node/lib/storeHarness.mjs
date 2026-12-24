import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../../../app/node_modules/esbuild/lib/main.js';
import { tempFolder } from './bundles.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../app');
const bundles = path.resolve(appDir, '../build/tests-node');

/** Modules around the stores. `globalThis.__app` supplies the engine and records side effects. */
const stubs = {
  orcaEngine: `
    import { create } from 'zustand';
    export const useEngineStatus = create(() => ({ stopped: false }));
    const engine = () => globalThis.__app.engine;
    export const getEngine = async () => engine();
    export const getConfig = () => engine().call('getConfig', {});
    export const getConfigDef = () => engine().call('getConfigDef', {});
    export const getPresetConfig = (kind, name) => engine().call('getPresetConfig', { kind, name });
    export const parsePreset = (format, text) => engine().call('parsePreset', { format, text });
    export const selectPresets = args => engine().call('selectPresets', args);
    export const setOptions = options => engine().call('setOptions', { options });
    export const setOption = args => engine().call('setOption', args);
    export const getOption = args => engine().call('getOption', args);
    export const resetOptions = (args = {}) => engine().call('resetOptions', args);
    export const evaluateRules = async args => ({ fields: {}, fixes: [], messages: [], ...await engine().call('evaluateRules', args) });
    export const listPresets = async (kind, { compatibleOnly = true } = {}) => {
      const listed = await engine().call('listPresets', { kind, compatibleOnly });
      return Array.isArray(listed) ? listed : [];
    };
    export const getCompatiblePresets = async args => ({ compatibleProcesses: [], compatibleFilaments: [], compatibleUserPresets: [],
      ...await engine().call('getCompatiblePresets', args) });
    export const loadVendors = vendors => globalThis.__app.loadVendors(vendors);
    export const addModel = (name, bytes, options) => engine().addModel(name, bytes, options);
    export const slice = options => engine().slice(options);
    export const loadModel = (name, bytes) => engine().loadModel(name, bytes);
    export const getObjectTree = () => engine().call('getObjectTree', {});
    export const setObjectConfig = args => engine().call('setObjectConfig', args);
    export const setInstanceTransform = args => engine().call('setInstanceTransform', args);
    export const getLayerEvents = args => engine().call('getLayerEvents', args);
    export const setLayerEvents = args => engine().call('setLayerEvents', args);
    export const clearLayerEvents = args => engine().call('clearLayerEvents', args);
    export const onEngineLoadProgress = () => () => {};
    export const disposeEngine = () => {};`,
  toastStore: `export const showToast = (...args) => globalThis.__app.toasts.push(args);`,
  recentFiles: `export * from '${appDir}/src/shell/recentFiles.ts';
    export const storeRecentFile = async (name, bytes, type) => { globalThis.__app.recents.push({ name, type, size: bytes.length }); return !!globalThis.__app.stored; };`,
  gcodeThumbnails: `export const clearExportGcodeCache = () => {};
    export const getOrBuildGcodeWithThumbnails = async raw => { await globalThis.__app.drawThumbnails?.(); return raw; };`,
  previewStore: `
    const state = { resets: 0, retainPreparedForResliceAction() {}, resetGcodeAction() { state.resets++; },
      loadGcodeBytes: async () => ({ layers: 1, timeS: 1, filamentMm: 1, filamentG: 1 }) };
    export const usePreviewStore = { getState: () => state };
    export const cancelPendingPreviewLoad = () => {}; export const dropRetainedPreviewPrepared = () => {};`,
  previewWorkerClient: `export const warmupPreviewWorker = () => {};`,
  prefsStore: `export const usePrefsStore = { getState: () => ({ general: globalThis.__app.prefs }), subscribe: () => () => {} };`,
  autosave: `export const writeAutosave = async () => { globalThis.__app.backups++; }; export const clearAutosave = async () => {};
    export const autosaveRevision = () => globalThis.__app.revision; export const projectSaved = async (...args) => { globalThis.__app.saved = args; };
    export const isAtStartupBaseline = () => false; export const initializeAutosaveSession = async () => {};`,
  stepModule: `export const isStepFileName = name => /\\.(step|stp)$/i.test(name);`,
  dracoDecoder: `export const decodeDracoToStlBuffer = async () => { throw new Error('No mesh decoder in this test'); };`,
  dracoEncoder: `export const encodeStlToDraco = async () => { throw new Error('No mesh encoder in this test'); };`,
  volumePlacement: `export const placeAddedVolume = () => undefined;`,
  ModalBackdrop: `export const confirmDialog = async () => { globalThis.__app.confirms++; return globalThis.__app.confirm ?? true; };
    export const chooseDialog = async request => { globalThis.__app.questions.push(request); return globalThis.__app.choose ?? true; };`,
};

let directory;

/** Bundles the real stores (app, history, plates, objects, layers, layer events, edit tools) as the app runs them. `backups` adds the real autosave. */
export async function loadStores(backups = false) {
  directory ??= tempFolder('stores');
  const result = await build({
    stdin: { contents: `${backups ? `export * from './src/shell/autosave';` : ''}
      export * from './src/store/appStore';
      export * from './src/history';
      export { usePlatesStore, importTarget } from './src/plates/platesStore';
      export { usePlateStore } from './src/plate/plateStore';
      export { useObjectListStore } from './src/objectlist/objectListStore';
      export { useLayersStore } from './src/layers/layersStore';
      export { useLayerEventsStore } from './src/preview/layerEventsStore';
      export { useCutStore } from './src/cut/cutStore';
      export { useRepairStore } from './src/repair/repairStore';
      export { useEditOpsStore } from './src/editops/editOpsStore';
      export { usePaintToolsStore } from './src/paint-tools/paintToolsStore';
      export { StrokeCollector } from './src/paint-tools/strokeCollector';
      export { useTextStore } from './src/text/textStore';
      export { usePreviewStore as preview } from './src/preview/previewStore';
      export { usePrinterConnectionStore } from './src/printers/connectionStore';
      export * from './src/presets/presetStorage';
      export { compatibleUserPresets } from './src/presets/compatiblePresets';
      export { withCalibrationProjectSafety } from './src/calibration/calibrationRunner';
      export { runOtherCalibration } from './src/calibration/calibrationUtils';
      export { useCalibrationStore } from './src/calibration/calibrationStore';
      export { requestNewProject, requestOpenProject } from './src/shell/projectActions';
      export { importDroppedFiles } from './src/plate/dropFiles';
      export { getExportGcodePayload } from './src/shell/exportGcode';
      export { changesSettled, useChanges } from './src/store/changes';
      export { slicePrerequisites } from './src/shell/slicePrerequisites';
      export { useEngineStatus } from './src/engine/orcaEngine';
      export { exportPlateSlicedFile, exportAllPlateSlicedFiles } from './src/shell/exportPlateSlicedFile';
      export { openRecentFile } from './src/shell/recentFiles';
      export * from './src/shell/exportStl';
      export { md5 } from './src/shell/md5';`, resolveDir: appDir, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error', nodePaths: [path.join(appDir, 'node_modules')],
    loader: { '.css': 'empty' },
    plugins: [{ name: 'store-stubs', setup(builder) {
      builder.onResolve({ filter: /^\.\.?\// }, args => {
        const name = args.path.split('/').at(-1).replace(/\.tsx?$/, '');
        return name in stubs && !(backups && name === 'autosave') ? { path: name, namespace: 'store-stub' } : undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: 'store-stub' }, args => ({ contents: stubs[args.path], loader: 'js', resolveDir: appDir }));
      // The translations are 30 MB, and every test makes its own bundle. Texts show as their English keys.
      builder.onLoad({ filter: /\/locales\/\w+\.json$/ }, () => ({ contents: '{}', loader: 'json' }));
    } }],
  });
  const file = path.join(directory, `stores-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(file, result.outputFiles[0].text);
  return import(pathToFileURL(file).href);
}

export async function removeStores() {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
}

/** An ASCII STL box, for tests that run the real engine. */
export function boxStl(x = 20, y = x, z = x) {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i => [i & 1 ? x : 0, i & 2 ? y : 0, i & 4 ? z : 0]);
  const faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  const facets = faces.flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]]).map(triangle =>
    `facet normal 0 0 0\nouter loop\n${triangle.map(i => `vertex ${corners[i].join(' ')}`).join('\n')}\nendloop\nendfacet`);
  return new TextEncoder().encode(`solid box\n${facets.join('\n')}\nendsolid box\n`);
}

const printer = { printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System'] };

/** One of the brands packed for the tests, on first use. Other tests read the same folder. */
function packedVendor(vendor) {
  if (['OrcaFilamentLibrary', 'Voron', 'BBL', 'Snapmaker'].some(name => !existsSync(path.join(bundles, 'profiles', `${name}.json`)))) {
    execFileSync(process.execPath, [path.resolve(appDir, '../web/tools/pack_profiles.mjs'), path.resolve(appDir, '../..'),
      bundles, 'BBL', 'Voron', 'Snapmaker', 'OrcaFilamentLibrary'], { stdio: 'inherit' });
  }
  return JSON.parse(readFileSync(path.join(bundles, 'profiles', `${vendor}.json`), 'utf8'));
}

/** The profiles, the settings layout and the flow test, as the app's server has them. */
async function serve(url) {
  const name = decodeURIComponent(path.basename(String(url)));
  if (name.startsWith('flowrate-test')) return new Response(readFileSync(path.join(appDir, 'public/calibration', name)));
  if (name === 'layout.json') {
    const file = path.join(directory, name);
    if (!existsSync(file)) execFileSync(process.execPath, [path.resolve(appDir, '../settings/extract_tab_layout.mjs'), path.resolve(appDir, '../..'), file]);
    return new Response(readFileSync(file));
  }
  if (name === 'index.json') return Response.json(['BBL', 'Voron'].map(vendor => ({ name: vendor, bytes: 0 })));
  const vendor = path.parse(name).name;
  return ['OrcaFilamentLibrary', 'Voron', 'BBL'].includes(vendor) ? Response.json(packedVendor(vendor)) : new Response('', { status: 404 });
}

/** The real engine with a Voron selected, taken from ORCA_ENGINE_MODULE like the other engine tests. */
export async function realEngine() {
  const { createEngineCore } = await import('../../../web/engine-core.js');
  const modulePath = process.env.ORCA_ENGINE_MODULE
    ? path.resolve(process.env.ORCA_ENGINE_MODULE)
    : path.resolve(appDir, '../build/orca-wasm64/wasm/engine/orca_engine.mjs');
  const mod = await import(pathToFileURL(modulePath).href);
  const core = await createEngineCore({ moduleFactory: mod.createOrcaEngine || mod.default, threads: 4 });
  for (const vendor of ['OrcaFilamentLibrary', 'Voron']) await core.addVendorBundle(packedVendor(vendor));
  await core.addVendorBundle(JSON.parse(readFileSync(path.join(bundles, 'resources.json'), 'utf8')));
  await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
  await core.call('loadVendors', {});
  await core.call('selectPresets', printer);
  // The app's engine client also has these.
  return Object.assign(core, { untouched: await core.call('getConfig', {}), listObjects: () => core.call('listObjects', {}),
    deleteObject: objectId => core.call('deleteObject', { objectId }) });
}

/**
 * Fresh stores over an engine whose unlisted operations answer with an empty object. `stored` is what the browser kept in
 * localStorage, and `indexedDB` holds the backups of the real autosave.
 */
export async function startStores(operations = {}, real = null, stored = {}, indexedDB = undefined) {
  const values = new Map(Object.entries(stored).map(([key, value]) => [key, JSON.stringify(value)]));
  globalThis.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: k => values.delete(k) };
  globalThis.fetch = serve;
  const calls = [];
  const config = { layer_height: '0.2', filament_colour: '#FFFFFF', filament_type: 'PLA' };
  const engine = {
    calls, config,
    async call(op, args) {
      calls.push([op, args]);
      if (operations[op]) return operations[op](args);
      if (op === 'getConfig') return { ...config };
      if (op === 'setOptions') { Object.assign(config, args.options); return {}; }
      if (op === 'setOption') { config[args.key] = args.value; return {}; }
      if (op === 'listPlates') return [{ index: 0, name: 'Plate 1', instances: [] }];
      return {};
    },
    async listObjects() { return []; },
    async readFile() { return new Uint8Array(); },
    async writeFile() {},
    addModel: (name, bytes) => engine.call('addModel', { name, bytes }),
    slice: options => operations.slice?.(options) ?? Promise.resolve({ gcode: new Uint8Array([1]), layers: 1 }),
  };
  globalThis.__app = { engine: real ?? engine, toasts: [], questions: [], confirms: 0, recents: [], revision: 0, backups: 0,
    prefs: { autosave: false, autoSliceAfterChange: false, slicingThreads: 1, importSimplifyThreshold: 0 },
    async loadVendors(vendors) {
      if (!real) return;
      for (const vendor of vendors) await real.addVendorBundle(packedVendor(vendor));
      await real.call('loadVendors', {});
    } };
  if (indexedDB) globalThis.indexedDB = indexedDB;
  const stores = await loadStores(!!indexedDB);
  if (real) {
    // Tests share one real engine: start each from the plain presets, on one plate. Project settings outlive the presets.
    await real.call('loadVendors', {});
    await real.call('selectPresets', printer);
    await real.call('setOptions', { options: Object.fromEntries(stores.PROJECT_KEYS.filter(key => key in real.untouched).map(key => [key, real.untouched[key]])) });
    for (let plates = (await real.call('listPlates', {})).length; plates > 1; plates--) await real.call('deletePlate', { plateIndex: plates - 1, deleteObjects: true });
  }
  const realConfig = real ? await real.call('getConfig', {}) : null;
  stores.useAppStore.setState(real ? {
    isEngineReady: true, selectedPrinter: printer.printer, selectedProcess: printer.process, selectedFilament: printer.filaments[0],
    selectedFilaments: printer.filaments, currentConfig: realConfig, presetConfig: realConfig, modelFile: { name: 'box.stl', size: 1 },
    selectedVendor: 'Voron', vendors: [{ name: 'Voron', bytes: 0 }], layout: await (await serve('layout.json')).json(), configDefs: await real.call('getConfigDef', {}),
    printers: await real.call('listPresets', { kind: 'printer', compatibleOnly: false }),
    processes: await real.call('listPresets', { kind: 'process', compatibleOnly: true }),
    filaments: await real.call('listPresets', { kind: 'filament', compatibleOnly: true }),
  } : {
    isEngineReady: true, selectedPrinter: 'Printer A', selectedProcess: '0.20mm', selectedFilament: 'PLA', selectedFilaments: ['PLA'],
    currentConfig: { ...config }, presetConfig: { ...config }, modelFile: { name: 'cube.stl', size: 1 },
    modelObjects: [{ name: 'cube', instances: 1, volumes: 1, size: [20, 20, 20] }],
  });
  return { ...stores, engine: real ?? engine, app: globalThis.__app };
}

/** Loads boxes into the real engine and records them as the first undo step. */
export async function loadBoxes(stores, ...sizes) {
  const { engine, useHistoryStore, usePlateStore, useObjectListStore } = stores;
  await useHistoryStore.getState().initHistory();
  for (const [index, size] of sizes.entries()) {
    engine.writeFile(`/models/box${index}.stl`, boxStl(...size));
    await engine.call(index ? 'addModel' : 'loadModel', { path: `/models/box${index}.stl` });
  }
  await usePlateStore.getState().refreshObjects();
  await useObjectListStore.getState().refreshTree();
  await useHistoryStore.getState().commitTransaction('Import boxes');
  return useObjectListStore.getState().objects;
}

/** A finished slice of the given plate, as startSlice leaves it. */
export const slicedResult = (plateIndex = 0, gcode = new Uint8Array([plateIndex + 1])) => ({
  sliceResult: { plateIndex, gcode, gcodePath: 'plate.gcode', gcodeBytes: gcode.length, layers: 1, printTimeS: 1, filamentMm: 1, filamentG: 1, warnings: [] },
  gcodeUrl: `blob:plate-${plateIndex}`,
});
