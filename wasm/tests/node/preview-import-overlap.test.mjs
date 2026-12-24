import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { englishOnly, tempFolder } from './lib/bundles.mjs';
import { readFile } from 'node:fs/promises';

// G-code import lifecycle across the real app store, preview store, viewer module
// and worker client. The Worker and the native preview runtime are deferred fakes:
// worker replies and file reads move only when the test drives them.
const appDir = new URL('../../app', import.meta.url).pathname;

const harness = `
    // Minimal browser environment for the real stores and viewer module.
    if (!globalThis.window) globalThis.window = globalThis;
    globalThis.requestAnimationFrame ??= () => 0;
    globalThis.cancelAnimationFrame ??= () => {};
    globalThis.__toasts = [];
    if (!globalThis.URL.createObjectURL) {
      globalThis.__blobUrlCount = 0;
      globalThis.URL.createObjectURL = () => 'blob:mock-' + (++globalThis.__blobUrlCount);
      globalThis.URL.revokeObjectURL = () => {};
    }
    export const installed = true;`;

const workerFixture = `
    export class FakeWorker {
      static instances = [];
      static created = 0;
      sent = []; terminated = 0;
      constructor() { FakeWorker.instances.push(this); FakeWorker.created++; }
      postMessage(message, transfer) { this.sent.push({ message, transfer }); }
      terminate() { this.terminated++; }
      reply(id, stats, packet) { this.onmessage?.({ data: { id, stats, packet: packet.buffer } }); }
      fail(id, message) { this.onmessage?.({ data: { id, error: message } }); }
      failWorker(message) { this.onerror?.({ message }); }
    }`;

const nativeFixture = `
    export const native = {
      nextStats: null, created: 0, loads: [], unlinked: [],
      files: new Map(),
      loadError: null,
      reset() {
        this.created = 0; this.loads = []; this.unlinked = [];
        this.files.clear(); this.loadError = null; this.replaced = undefined;
      },
      stats(layers) { return { layers, moves: layers * 10, timeS: 100, filamentMm: 1.2, filamentG: 1.0, features: [] }; }
    };
    export default async function createOrcaPreview() {
      native.created++;
      return {
        FS: {
          mkdirTree() {},
          writeFile(path, bytes, options) { native.files.set(path, options?.canOwn ? bytes : Uint8Array.from(bytes)); },
          readFile(path) { const bytes = native.files.get(path); if (!bytes) throw new Error(path + ' absent'); return bytes; },
          unlink(path) { native.unlinked.push(path); native.files.delete(path); }
        },
        OrcaPreview: class OrcaPreview {
          calls = [];
          call(name, arg) { this.calls.push({ name, arg }); }
          setLightingEnabled(v) { this.call('setLightingEnabled', v); }
          init(selector) { this.call('init', selector); return true; }
          resize(w, h) { this.call('resize', [w, h]); }
          setLowQuality(v) { this.call('setLowQuality', v); }
          loadParsedGcode(path) {
            const bytes = native.files.get(path);
            native.loads.push({ path, bytes });
            if (native.loadError) return JSON.stringify({ ...native.stats(1), error: native.loadError, replaced: native.replaced });
            return JSON.stringify(native.nextStats);
          }
          setToolColors(colors) { this.call('setToolColors', colors); }
          setBedPolygon(points) { this.call('setBedPolygon', points); }
          setViewType(viewType) { this.call('setViewType', viewType); }
          setLayerRange() {}
          setMove() {}
          setBed() {}
          setLightTheme() {}
          render() {}
          delete() { this.call('delete'); }
          clearGcode() { this.call('clearGcode'); }
          getLayersZs() { return JSON.stringify([0.2, 0.4]); }
          getMoveRange() { return JSON.stringify({ min: 0, max: 100 }); }
          getLegendData() { return JSON.stringify({ viewType: 'FeatureType', title: 'Line Type', type: 'features', items: [], options: [] }); }
          getLayersCount() { return 42; }
          getMovesCount() { return 420; }
        }
      };
    }`;

// Every app-store dependency outside the preview stack is a stub: the G-code import
// path touches only these names, and the engine module must never load.
const appStoreStubs = new Map([
  ['orcaEngine.ts', `
    import { create } from 'zustand';
    export const useEngineStatus = create(() => ({ stopped: false }));
    export const getEngine = () => { throw new Error('engine stub'); };
    export const disposeEngine = () => {};
    export const onEngineLoadProgress = () => () => {};
    export const loadVendors = async () => [];
    export const listPresets = async () => [];
    export const getCompatiblePresets = async () => [];
    export const selectPresets = () => {};
    export const getConfig = () => ({});
    export const getConfigDef = () => null;
    export const evaluateRules = () => [];
    export const setOptions = async (get, defs, updates) => ({ ...updates });
    export const setOption = async (get, defs, update) => {};
    export const getPresetConfig = async () => ({});
    export const getOption = () => null;
    export const resetOptions = () => {};
    export const addModel = () => {};
    export const slice = async (opts) => globalThis.__sliceHook ? globalThis.__sliceHook(opts) : { gcode: new Uint8Array([1]), layers: 1, printTimeS: 1, filamentMm: 1, filamentG: 1, warnings: [] };`],
  ['ruleFixes.ts', `export const isNoRuleFix = () => false;`],
  ['slicingThreads.ts', `
    export const resolveSlicingThreads = () => 4;
    export const sanitizeSlicingThreads = (threads) => threads;`],
  ['effectivePreset.ts', `export const effectivePreset = () => ({}); export const presetDescendsFrom = () => false;`],
  ['presetActions.ts', `
    export const adoptDeletion = async () => {};
    export const saveCurrentUserPresetHelper = async () => {};
    export const duplicateUserPresetHelper = async () => {};
    export const deleteUserPresetHelper = async () => {};
    export const renameUserPresetHelper = async () => {};
    export const importUserPresetsHelper = async () => {};
    export const exportUserPresetsHelper = async () => {};
    export const exportDesktopArchiveHelper = async () => {};`],
  ['presetStorage.ts', `export const loadUserPresets = async () => []; export const rebaseUserPreset = async () => [];`],
  ['printerCatalog.ts', `
    import { create } from 'zustand';
    export const usePrinterCatalog = create(() => ({ vendors: [] }));
    export const loadPrinterCatalog = async () => ({ vendors: [] });`],
  ['systemProfiles.ts', `export const findSystemProfileVendor = () => null; export const systemProfiles = [];`],
  ['connectionStore.ts', `
    import { create } from 'zustand';
    export const usePrinterConnectionStore = create(() => ({ printers: [], selectedPrinterId: null, saveFilaments() {} }));`],
  ['slicePrerequisites.ts', `export const slicePrerequisites = () => null;`],
  ['toastStore.ts', `export const showToast = (message, kind) => { globalThis.__toasts.push({ message, kind }); };`],
  ['recentFiles.ts', `export const storeRecentFile = async () => {};`],
  ['gcodeThumbnails.ts', `export const clearExportGcodeCache = () => {};`],
  ['plateStore.ts', `
    export const usePlateStore = { getState: () => ({ refreshObjects: async () => {} }) };
    export const parseMeshBuffer = () => ({});`],
  ['index.ts', `
    export const useHistoryStore = { getState: () => ({ isRestoring: false }) };
    export const captureSettings = () => ({});
    export const restoreSnapshot = async () => {};
    export const returnToCurrentStep = async () => {};
    export const assertInStep = () => {};
    export const isInStep = () => true;
    export const reloadProject = async () => [];
    export const capturePlateState = () => ({});
    export const restorePlatesOnEmptyCanvas = async () => {};`],
  ['prefsStore.ts', `
    export const usePrefsStore = { getState: () => ({ general: { autosave: false, slicingThreads: 1 } }) };`],
  ['objectListStore.ts', `
    export const useObjectListStore = { getState: () => ({ objects: [] }) };`]
]);

const entry = `
    import 'harness';
    import { FakeWorker } from 'worker-fixture';
    globalThis.Worker = FakeWorker;
    export { useAppStore } from './src/store/appStore';
    export { usePreviewStore } from './src/preview/previewStore';
    export { usePlatesStore } from './src/plates/platesStore';
    export * as previewModule from './src/preview/orcaPreviewModule';
    import { native } from 'native-fixture';
    import { FakeWorker } from 'worker-fixture';
    export const fixture = { native, FakeWorker };`;

let bundleUrl;

before(async () => {
  const result = await build({
    stdin: { contents: entry, resolveDir: appDir, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', loader: { '.css': 'empty' },
    plugins: [englishOnly, {
      name: 'preview-import-boundary',
      setup(b) {
        b.onLoad({ filter: /\/orcaPreviewModule\.ts$/ }, async args => ({
          contents: (await readFile(args.path, 'utf8')).replaceAll('import(/* @vite-ignore */ runtimeUrl)', "import('native-fixture')"),
          loader: 'ts'
        }));
        b.onResolve({ filter: /^harness$|^worker-fixture$|^native-fixture$|^\/(preview\/)?orca_preview\.(js|wasm)$/ },
          args => args.path === 'harness' || args.path === 'worker-fixture' || args.path === 'native-fixture'
            ? { path: args.path, namespace: 'fixture' }
            : { path: 'native-fixture', namespace: 'fixture' });
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => {
          if (args.path === 'harness') return { contents: harness, loader: 'js', resolveDir: appDir };
          if (args.path === 'worker-fixture') return { contents: workerFixture, loader: 'js', resolveDir: appDir };
          return { contents: nativeFixture, loader: 'js', resolveDir: appDir };
        });
        b.onLoad({ filter: /\/(orcaEngine|ruleFixes|slicingThreads|effectivePreset|presetActions|presetStorage|printerCatalog|systemProfiles|connectionStore|slicePrerequisites|toastStore|recentFiles|gcodeThumbnails|plateStore|prefsStore|objectListStore)\.ts$|\/history\/index\.ts$/ }, (args) => {
          const base = args.path.slice(args.path.lastIndexOf('/') + 1);
          return appStoreStubs.has(base) ? { contents: appStoreStubs.get(base), loader: 'ts', resolveDir: appDir } : undefined;
        });
      }
    }]
  });
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const directory = tempFolder('preview-import');
  const file = join(directory, 'import-lifecycle.mjs');
  await writeFile(file, result.outputFiles[0].text);
  bundleUrl = pathToFileURL(file).href;
});

const stack = () => import(bundleUrl);
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const encode = (text) => new TextEncoder().encode(text);

/** Reply to the most recent request the fake worker actually received. */
let currentNative;
const fixtureNative = (worker, stats) => { currentNative.nextStats = stats; };
const respond = (worker, stats, packet) => {
  assert.ok(worker.sent.length, 'fake worker received a request');
  fixtureNative(worker, stats);
  worker.reply(worker.sent.at(-1).message.id, stats, packet);
};

/** Load G-code through the preview store, driving the deferred worker reply. */
const loadWithReply = async (usePreviewStore, fixture, bytes, name, layers) => {
  const load = usePreviewStore.getState().loadGcodeBytes(bytes, name);
  await settle();
  respond(fixture.FakeWorker.instances.at(-1), fixture.native.stats(layers), Uint8Array.from(bytes).reverse());
  return await load;
};

const freshState = async () => {
  const { useAppStore, usePreviewStore, usePlatesStore, previewModule, fixture } = await stack();
  // A G-code file is open already, so an import does not close a project first.
  await useAppStore.setState({ isEngineReady: true, isSlicing: false, sliceResult: null, gcodeUrl: null, modelFile: { name: 'open.gcode', size: 1 }, modelObjects: null });
  usePreviewStore.setState({ stats: null, isLoading: false, layersCount: 0 });
  previewModule.clearGcode(); // stops the worker an earlier test left behind
  previewModule.disposePreview();
  fixture.native.reset();
  currentNative = fixture.native;
  return { useAppStore, usePreviewStore, usePlatesStore, previewModule, fixture };
};

const initRenderer = (previewModule) => previewModule.initPreview({ width: 8, height: 8, id: '' });

test('statistics arrive before mounting, then the viewer borrows the packet on mount and remount', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  const source = encode('!; one\nG1 X1\n!');
  const bytesA = source.subarray(1, -1);

  const packet = Uint8Array.from(bytesA).reverse();
  const loading = usePreviewStore.getState().loadGcodeBytes(bytesA, 'one.gcode');
  await settle();
  const worker = FakeWorker.instances.at(-1);
  const { message, transfer } = worker.sent[0];
  const workerInput = structuredClone(message, { transfer });
  assert.deepEqual(new Uint8Array(workerInput.bytes), bytesA, 'the worker receives just the source view');
  assert.equal(new TextDecoder().decode(source), '!; one\nG1 X1\n!', 'the app retains its source buffer');
  respond(worker, native.stats(7), packet);
  const first = await loading;
  assert.equal(first.layers, 7, 'worker statistics publish before any viewer exists');
  assert.equal(usePreviewStore.getState().stats.layers, 7);
  assert.equal(usePreviewStore.getState().isLoading, false);
  assert.equal(FakeWorker.created, 1, 'exactly one worker served the preparation');
  assert.equal(FakeWorker.instances[0].sent.length, 1);

  await initRenderer(previewModule);

  const second = await usePreviewStore.getState().loadGcodeBytes(bytesA, 'one.gcode');
  assert.equal(second.layers, 7, 'the renderer reports the prepared statistics');
  assert.equal(FakeWorker.created, 1, 'mounting reused the retained packet: no new worker');
  assert.equal(FakeWorker.instances[0].sent.length, 1, 'exactly one parse served both loads');
  assert.equal(native.loads.length, 1);
  assert.equal(native.loads[0].bytes.buffer, packet.buffer, 'the renderer borrowed the worker packet');
  assert.ok(native.unlinked.some(path => path.endsWith('.packet')), 'the mount staging file was removed');
  assert.equal(native.files.size, 0);

  previewModule.disposePreview();
  await initRenderer(previewModule);
  await usePreviewStore.getState().loadGcodeBytes(bytesA, 'one.gcode');
  assert.equal(FakeWorker.created, 1, 'remount did not start a worker');
  assert.equal(native.loads.length, 2);
  assert.equal(native.loads[1].bytes, native.loads[0].bytes, 'remount borrowed the same packet');
  assert.equal(native.files.size, 0);
});

test('statistics and tool colours come from the filament settings at either end of the file', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  const renderer = await initRenderer(previewModule);
  const settings = '; filament_settings_id = "Generic PLA @A";"Silk; PETG"\n; filament_colour = #FF0000;#00FF00\n';
  const moves = 'G1 X1\n'.repeat(40000);
  // Bambu printers write their settings before the moves, other printers after them.
  for (const [layers, text] of [[2, settings + moves], [3, moves + settings]]) {
    const stats = await loadWithReply(usePreviewStore, fixture, encode(text), 'a.gcode', layers);
    assert.deepEqual(stats.fileFilaments, { names: ['Generic PLA @A', 'Silk; PETG'], colors: ['#FF0000', '#00FF00'] });
    assert.deepEqual(renderer.calls.findLast(call => call.name === 'setToolColors')?.arg, ['#FF0000', '#00FF00']);
    renderer.calls.length = 0;
  }
});

test('filament lists keep their empty slots, as the G-code reader splits them', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  await initRenderer(previewModule);
  const read = async (text) => (await loadWithReply(usePreviewStore, fixture, encode(text), 'a.gcode', 2)).fileFilaments;

  assert.deepEqual(await read('; filament_settings_id = ;"PETG \\"HF\\"";ABS;\n; filament_colour = ;#00FF00;#0000FF\n'),
    { names: ['', 'PETG "HF"', 'ABS', ''], colors: ['', '#00FF00', '#0000FF'] });
  // A blank value does not take the next line.
  assert.deepEqual(await read('; filament_settings_id = \nG28\n; filament_colour = \n#FF0000\n'), { names: [], colors: [] });
  // The block at the end wins over a comment at the start, and an empty slot takes the extruder colour.
  const both = '; filament_colour = #111111\nG1 X1\n; filament_colour = #FF0000;""\n; extruder_colour = #222222;#333333\n';
  assert.deepEqual((await read(both)).colors, ['#FF0000', '#333333']);
});

test('the filaments the module read are used, and its orange for a missing colour gives way to the extruder colour', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  await initRenderer(previewModule);
  const { native, FakeWorker } = fixture;
  const load = usePreviewStore.getState().loadGcodeBytes(encode('; extruder_colour = #123456\nG1 X1\n'), 'a.gcode');
  await settle();
  const fileFilaments = { names: ['Read PLA', ''], colors: ['#FF8000', '#00FF00'] };
  respond(FakeWorker.instances.at(-1), { ...native.stats(2), fileFilaments }, Uint8Array.from([1]));
  assert.deepEqual((await load).fileFilaments, { names: ['Read PLA', ''], colors: ['#123456', '#00FF00'] });
});

test('the filament totals are those of the footer, which has the purged filament the module leaves out', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  await initRenderer(previewModule);
  const totals = async (generator, mm, g) => {
    const text = `; generated by ${generator}\nG1 X1\n; filament used [mm] = ${mm}\n; filament used [g] = ${g}\n`;
    const stats = await loadWithReply(usePreviewStore, fixture, encode(text), 'a.gcode', 2);
    return ['filamentMm', 'filamentG', 'flushedMm', 'flushedG'].map((key) => stats[key] && +stats[key].toFixed(2));
  };

  // The fake module counts 1.2 mm and 1 g.
  assert.deepEqual(await totals('OrcaSlicer 2.5.0', '101.20, 50.00', '2.00, 1.50'), [151.2, 3.5, 150, 2.5]);
  // Only rounding apart: nothing was purged.
  assert.deepEqual(await totals('OrcaSlicer 2.5.0', '1.20, 0.00', '1.00, 0.00'), [1.2, 1, undefined, undefined]);
  // Another slicer's totals count, but what differs there need not be purged filament.
  assert.deepEqual(await totals('PrusaSlicer 2.9.0', '151.20', '3.50'), [151.2, 3.5, undefined, undefined]);
  // A file without the totals keeps the module's.
  assert.deepEqual((await loadWithReply(usePreviewStore, fixture, encode('G1 X1\n'), 'b.gcode', 2)).filamentG, 1);
});

test('the legend of an opened G-code shows the filaments of the file, not of the project', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { createRequire } = await import('node:module');
  const fakes = `
    export const state = {
      app: { modelFile: null, selectedFilaments: ['Project PLA'], currentConfig: { filament_colour: '#26A69A' } },
      preview: { viewType: 'ColorPrint', stats: { fileFilaments: { names: ['File PLA', 'File PETG'], colors: ['#FF0000', '#00FF00'] } },
        legend: { title: '', type: 'tool', items: [{ id: 0, name: 'Tool 1', color: '#111111', visible: true }, { id: 1, name: 'Tool 2', color: '#222222', visible: true }] } },
    };
    export const useAppStore = select => select(state.app);
    export const usePreviewStore = select => select(state.preview);
    export const useTranslation = () => ({ t: key => key });
    export const Icon = () => null;`;
  const result = await build({
    stdin: { contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { ViewTypeLegend } from './src/preview/ViewTypeLegend'; import { state } from 'fakes';
      export const render = name => { state.app.modelFile = { name }; return renderToStaticMarkup(<ViewTypeLegend />); };`, resolveDir: appDir, loader: 'tsx' },
    bundle: true, write: false, format: 'cjs', platform: 'node', loader: { '.css': 'empty' },
    plugins: [{ name: 'fake-stores', setup(b) {
      b.onResolve({ filter: /^fakes$|\/(appStore|previewStore|i18n|Icon)$/ }, () => ({ path: 'fakes', namespace: 'fakes' }));
      b.onLoad({ filter: /.*/, namespace: 'fakes' }, () => ({ contents: fakes, resolveDir: appDir }));
    } }]
  });
  const file = join(tempFolder('preview-legend'), 'legend.cjs');
  await writeFile(file, result.outputFiles[0].text);
  const { render } = createRequire(import.meta.url)(file);

  const opened = render('other.gcode');
  assert.match(opened, /Filament 1 \(File PLA\)/);
  assert.match(opened, /Filament 2 \(File PETG\)/);
  assert.match(opened, /background-color:#FF0000/);
  assert.doesNotMatch(opened, /Project PLA|#26A69A/);
  const sliced = render('model.stl');
  assert.match(sliced, /Filament 1 \(Project PLA\)/);
  assert.match(sliced, /background-color:#26A69A/);
});

test('slicing statistics of an opened G-code list each slot with the filament of the file', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { createRequire } = await import('node:module');
  const fakes = `
    const footer = '; filament used [mm] = 111.00, 222.00\\n; filament used [g] = 1.00, 2.00\\n';
    export const state = {
      app: { modelFile: null, selectedFilaments: ['Project PLA'], currentConfig: { filament_colour: '#26A69A' },
        sliceResult: { gcode: new TextEncoder().encode(footer), warnings: ['bed_temperature_too_high_than_filament'] } },
      preview: { showStatsPanel: true, stats: { layers: 1, timeS: 1, filamentMm: 333, filamentG: 3, flushedMm: 44, flushedG: 0.4, features: [],
        fileFilaments: { names: ['File PLA', 'File PETG'], colors: ['#FF0000', '#00FF00'] } } },
    };
    export const useAppStore = select => select(state.app);
    export const usePreviewStore = select => select(state.preview);
    export const usePlatesStore = select => select({ activePlateIndex: 0 });
    export const usePrinterConnectionStore = select => select({});
    export const SendToPrinterDialog = () => null;
    export const exportGcode = () => {};
    export const useTranslation = () => ({ t: key => key });`;
  const result = await build({
    stdin: { contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { SliceStatsPanel } from './src/preview/SliceStatsPanel'; import { MobileStats } from './src/mobile/MobileStats';
      import { state } from 'fakes';
      export const render = name => { state.app.modelFile = { name };
        return [<SliceStatsPanel />, <MobileStats />].map(view => renderToStaticMarkup(view)); };`, resolveDir: appDir, loader: 'tsx' },
    bundle: true, write: false, format: 'cjs', platform: 'node', loader: { '.css': 'empty' },
    plugins: [{ name: 'fake-stores', setup(b) {
      b.onResolve({ filter: /^fakes$|\/(appStore|previewStore|platesStore|connectionStore|SendToPrinterDialog|exportGcode|i18n)$/ },
        () => ({ path: 'fakes', namespace: 'fakes' }));
      b.onLoad({ filter: /.*/, namespace: 'fakes' }, () => ({ contents: fakes, resolveDir: appDir }));
    } }]
  });
  const file = join(tempFolder('preview-stats'), 'stats.cjs');
  await writeFile(file, result.outputFiles[0].text);
  const { render } = createRequire(import.meta.url)(file);

  for (const opened of render('other.gcode')) {
    for (const expected of ['File PLA', 'File PETG', '#1', '#2', '111 mm', '222 mm', '#FF0000', '#00FF00'])
      assert.ok(opened.includes(expected), `opened file shows ${expected}`);
    assert.doesNotMatch(opened, /Project PLA|#26A69A/);
  }
  // The desktop statistics say how much of each total was purged.
  const [panel] = render('other.gcode');
  assert.match(panel, />Flushed 44 mm</);
  assert.match(panel, />Flushed 0\.40 g</);
  for (const sliced of render('model.stl')) {
    assert.match(sliced, /softening temperature/);
    assert.doesNotMatch(sliced, /bed_temperature_too_high_than_filament/);
    assert.match(sliced, /Project PLA/);
    assert.doesNotMatch(sliced, /File PLA|222 mm/);
  }
});

test('overlapping imports: B starts while A parses and B reads slowly; A cannot commit to renderer or stores', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  const startCreated = FakeWorker.created;
  await initRenderer(previewModule);
  const bytesBase = encode('; base\nG1 X0\n');
  await loadWithReply(usePreviewStore, fixture, bytesBase, 'base.gcode', 7);
  assert.equal(native.loads.length, 1);

  // A: second import, its worker response withheld.
  const bytesA = encode('; overlapping A\nG1 X1\n');
  const promiseA = usePreviewStore.getState().loadGcodeBytes(bytesA, 'a.gcode');
  promiseA.catch(() => {});
  await settle();
  assert.equal(usePreviewStore.getState().isLoading, true, 'import A is awaiting its parse');

  // B: new import initiated through the real app store, file read held open.
  let releaseRead;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const fileB = { name: 'b.gcode', size: 2, arrayBuffer: () => readGate };
  const promiseB = useAppStore.getState().openGcodeFile(fileB);
  await settle();
  assert.equal(native.loads.length, 1, "B's initiation must not have loaded a renderer yet");

  // A's parse now resolves, late: after B's initiation.
  respond(FakeWorker.instances.at(-1), native.stats(77), Uint8Array.from([7, 7, 7]));
  await assert.rejects(promiseA, error => error.name === 'AbortError',
    'the superseded import must reject instead of committing');
  await settle();
  assert.equal(native.loads.length, 1, 'superseded result never reached the renderer');
  assert.equal(usePreviewStore.getState().stats.layers, 7, 'preview store keeps the last valid load');
  assert.equal(useAppStore.getState().sliceResult, null, 'app store publication stays blocked for A');

  // B proceeds after its delayed read.
  releaseRead(new ArrayBuffer(0));
  await settle();
  const bLoadParseCount = FakeWorker.instances.at(-1).sent.length;
  respond(FakeWorker.instances.at(-1), native.stats(5), Uint8Array.from([8, 8, 8]));
  await promiseB;
  await settle();
  assert.equal(native.loads.length, 2, 'B rendered exactly once');
  assert.deepEqual([...native.loads[1].bytes], [8, 8, 8], 'B rendered from its returned packet');
  assert.equal(usePreviewStore.getState().stats.layers, 5, 'B published its statistics');
  assert.equal(useAppStore.getState().sliceResult?.gcodePath, 'b.gcode', 'B published to the app store');
  assert.equal(bLoadParseCount, 1, 'B parsed once');
  assert.equal(FakeWorker.created - startCreated, 2, "B gets a fresh worker after cancellation");
});

test('a package that cannot be opened leaves the open file on screen, whatever is still being read', async () => {
  const layers = count => [currentNative.stats(count), Uint8Array.of(count)];
  // Being read when the package is opened: a file that was to replace the open one, or the open one itself.
  for (const replacing of [true, false]) {
    const { useAppStore, usePreviewStore, previewModule, fixture: { FakeWorker } } = await freshState();
    await initRenderer(previewModule);
    const gcode = encode('G1 X100\n');
    useAppStore.setState({ sliceResult: { gcode, layers: 10, warnings: [] } });
    let reading = usePreviewStore.getState().loadGcodeBytes(gcode, 'open.gcode');
    await settle();
    if (replacing) {
      respond(FakeWorker.instances.at(-1), ...layers(10));
      await reading;
      reading = useAppStore.getState().openGcodeFile({ name: 'next.gcode', size: 1, arrayBuffer: async () => encode('G1 X200\n').buffer });
      await settle();
    }
    const parsing = FakeWorker.instances.at(-1);
    await useAppStore.getState().requestImportFile({ name: 'bad.gcode.3mf', size: 1, arrayBuffer: async () => encode('damaged').buffer });
    assert.match(globalThis.__toasts.at(-1).message, /bad\.gcode\.3mf.*damaged/);
    respond(parsing, ...layers(replacing ? 20 : 10));
    await reading;
    await settle();
    assert.equal(useAppStore.getState().modelFile.name, 'open.gcode');
    assert.equal(useAppStore.getState().sliceResult.gcode, gcode);
    assert.equal(usePreviewStore.getState().stats.layers, 10);
    assert.ok(previewModule.isGcodeLoaded(gcode));
  }
});

test('a failing import keeps the previous valid output; no zero-statistics success is published', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  const startCreated = FakeWorker.created;
  await initRenderer(previewModule);
  const bytesBase = encode('; base\nG1 X0\n');
  await loadWithReply(usePreviewStore, fixture, bytesBase, 'base.gcode', 7);
  const baseStats = usePreviewStore.getState().stats;
  const toasts = () => globalThis.__toasts;

  // Worker-side parse rejection.
  const failedFile = { name: 'bad.gcode', size: 2, arrayBuffer: async () => encode('; bad\n').buffer };
  const badImport = useAppStore.getState().openGcodeFile(failedFile);
  await settle();
  const worker = FakeWorker.instances.at(-1);
  worker.fail(worker.sent.at(-1).message.id, 'packet parser failed');
  await badImport;
  assert.match(toasts().at(-1).message, /packet parser failed/);
  assert.equal(toasts().at(-1).kind, 'error', 'parser failures surface as errors');
  assert.equal(useAppStore.getState().sliceResult?.gcodePath, undefined, 'failed import published nothing');
  assert.equal(usePreviewStore.getState().stats.layers, baseStats.layers, 'previous statistics survive');
  assert.ok(previewModule.isGcodeLoaded(bytesBase), 'previous output stays loaded');

  // Renderer-side native failure after a successful parse.
  native.loadError = 'native load rejected';
  const loadErrorImport = useAppStore.getState().openGcodeFile({ name: 'worse.gcode', size: 2, arrayBuffer: async () => encode('; worse\n').buffer });
  await settle();
  respond(FakeWorker.instances.at(-1), native.stats(9), Uint8Array.from([1]));
  await loadErrorImport;
  assert.match(toasts().at(-1).message, /native load rejected/);
  assert.equal(useAppStore.getState().sliceResult?.gcodePath, undefined, 'still nothing published');
  assert.equal(usePreviewStore.getState().stats.layers, baseStats.layers, 'zero statistics were never published');
  assert.ok(previewModule.isGcodeLoaded(bytesBase), 'previous loaded G-code preserved through the failed renderer load');
  native.loadError = null;
});

test('a parse that a newer file supersedes is stopped', async () => {
  const { usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  await initRenderer(previewModule);
  const first = usePreviewStore.getState().loadGcodeBytes(encode('; first\n'), 'first.gcode');
  first.catch(() => {});
  await settle();
  const parsing = FakeWorker.instances.at(-1);
  const second = usePreviewStore.getState().loadGcodeBytes(encode('; second\n'), 'second.gcode');
  await settle();
  assert.equal(parsing.terminated, 1, 'the next parse does not wait behind it');
  await assert.rejects(first, error => error.name === 'AbortError');
  respond(FakeWorker.instances.at(-1), native.stats(3), Uint8Array.from([3]));
  assert.equal((await second).layers, 3);
});

test('an import being parsed survives the viewer being replaced', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  await initRenderer(previewModule);
  const importing = useAppStore.getState().openGcodeFile({ name: 'b.gcode', size: 2, arrayBuffer: async () => encode('; b\n').buffer });
  await settle();
  usePreviewStore.getState().releaseViewerAction(); // a restored WebGL context, or a new layout
  await initRenderer(previewModule);
  respond(FakeWorker.instances.at(-1), native.stats(5), Uint8Array.from([8]));
  await importing;
  assert.equal(useAppStore.getState().sliceResult?.gcodePath, 'b.gcode');
  assert.equal(native.loads.length, 1, 'the new viewer got the toolpaths');
  assert.equal(usePreviewStore.getState().stats.layers, 5);
});

test('running out of memory is not reported as a bad file', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  await initRenderer(previewModule);
  const base = encode('; base\nG1 X0\n');
  await loadWithReply(usePreviewStore, fixture, base, 'base.gcode', 7);
  const outOfMemory = /The preview ran out of memory\. The G-code file may be fine/;
  const open = async reply => {
    const done = useAppStore.getState().openGcodeFile({ name: 'big.gcode', size: 2, arrayBuffer: async () => encode('; big\n').buffer });
    await settle();
    reply(FakeWorker.instances.at(-1));
    await done;
    assert.match(globalThis.__toasts.at(-1).message, outOfMemory);
  };
  // Parsing or packet creation, natively and in the browser's own buffers.
  for (const error of ['Preview ran out of memory', 'Array buffer allocation failed']) {
    await open(worker => worker.fail(worker.sent.at(-1).message.id, error));
    assert.ok(previewModule.isGcodeLoaded(base), 'the previous preview survives');
    assert.equal(usePreviewStore.getState().stats.layers, 7);
  }
  // Loading into the viewer, before and after it dropped what it showed.
  native.loadError = 'Preview ran out of memory';
  const loaded = worker => respond(worker, native.stats(9), Uint8Array.from([1]));
  await open(loaded);
  assert.ok(previewModule.isGcodeLoaded(base), 'the previous preview survives');
  native.replaced = true;
  await open(loaded);
  assert.equal(previewModule.isGcodeLoaded(base), false, 'an emptied viewer is not reported as still loaded');
});

test('concurrent loadGcode for the same bytes shares one parse and skips redundant setViewType', async () => {
  const { previewModule, fixture } = await freshState();
  const { native, FakeWorker } = fixture;
  const instance = await initRenderer(previewModule);
  const bytes = encode('; shared\nG1 X1\n');

  const first = previewModule.loadGcode(bytes, 'shared.gcode');
  first.catch(() => {});
  const second = previewModule.loadGcode(bytes, 'shared.gcode');
  await settle();
  const worker = FakeWorker.instances.at(-1);
  assert.equal(worker.sent.length, 1, 'concurrent callers for identical bytes share one worker parse');

  respond(worker, native.stats(6), Uint8Array.from([4, 5]));
  await assert.rejects(first, error => error.name === 'AbortError');
  const stats = await second;
  assert.equal(stats.layers, 6);

  previewModule.setViewType('FeatureType');
  assert.equal(instance.calls.filter(c => c.name === 'setViewType').length, 0,
    'initial FeatureType matches native default and skips redundant setViewType');
  previewModule.setViewType('Speed');
  previewModule.setViewType('Speed');
  assert.deepEqual(instance.calls.filter(c => c.name === 'setViewType').map(c => c.arg), ['Speed'],
    'setViewType runs once when changing view type and skips repeated calls');
});

test('startSlice clears the viewer and reuses its prepared packet for an exact repeat', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  const { FakeWorker } = fixture;
  const instance = await initRenderer(previewModule);
  const bytes = encode('; old\nG1 X1\n');
  await loadWithReply(usePreviewStore, fixture, bytes, 'old.gcode', 9);
  assert.equal(usePreviewStore.getState().layersCount, 9);
  const workerBefore = FakeWorker.instances.at(-1);
  const createdBefore = FakeWorker.created;

  let releaseSlice;
  globalThis.__sliceHook = () => new Promise(resolve => {
    releaseSlice = () => resolve({ gcode: bytes.slice(), layers: 9, printTimeS: 20, filamentMm: 10, filamentG: 1, warnings: [] });
  });
  try {
    const slicing = useAppStore.getState().startSlice();
    await settle();
    assert.equal(useAppStore.getState().isSlicing, true);
    assert.equal(usePreviewStore.getState().layersCount, 0, 'startSlice clears old layers immediately');
    assert.equal(usePreviewStore.getState().stats, null, 'startSlice clears old stats immediately');
    assert.ok(instance.calls.some(c => c.name === 'clearGcode'), 'startSlice clears the native viewer immediately');
    assert.equal(workerBefore.terminated, 0, 'idle warm worker stays alive across reslice');
    assert.equal(FakeWorker.created, createdBefore, 'no extra worker spawned when one is already warm');
    releaseSlice();
    await slicing;
    const repeated = useAppStore.getState().sliceResult.gcode;
    assert.notEqual(repeated, bytes, 'the engine returns a new source array');
    const stats = await usePreviewStore.getState().loadGcodeBytes(repeated, 'repeat.gcode');
    assert.equal(stats.layers, 9);
    assert.equal(workerBefore.sent.length, 1, 'the repeat does not send another parse request');
    assert.equal(fixture.native.loads[1].bytes, fixture.native.loads[0].bytes, 'the viewer reuses the packet');
  } finally {
    delete globalThis.__sliceHook;
  }
});

test('slicePlate clears the viewer and reuses its prepared packet for an exact repeat', async () => {
  const { useAppStore, usePreviewStore, usePlatesStore, previewModule, fixture } = await freshState();
  const { FakeWorker } = fixture;
  const instance = await initRenderer(previewModule);
  const bytes = encode('; old\nG1 X1\n');
  await loadWithReply(usePreviewStore, fixture, bytes, 'old.gcode', 9);
  assert.equal(usePreviewStore.getState().layersCount, 9);
  const workerBefore = FakeWorker.instances.at(-1);
  const createdBefore = FakeWorker.created;

  let releaseSlice;
  globalThis.__sliceHook = () => new Promise(resolve => {
    releaseSlice = () => resolve({ gcode: bytes.slice(), layers: 9, printTimeS: 20, filamentMm: 10, filamentG: 1, warnings: [] });
  });
  try {
    const slicing = usePlatesStore.getState().slicePlate(0);
    await settle();
    assert.equal(useAppStore.getState().isSlicing, true);
    assert.equal(usePreviewStore.getState().layersCount, 0, 'slicePlate clears old layers immediately');
    assert.equal(usePreviewStore.getState().stats, null, 'slicePlate clears old stats immediately');
    assert.ok(instance.calls.some(c => c.name === 'clearGcode'), 'slicePlate clears the native viewer immediately');
    assert.equal(workerBefore.terminated, 0, 'idle warm worker stays alive across reslice');
    assert.equal(FakeWorker.created, createdBefore, 'no extra worker spawned when one is already warm');
    releaseSlice();
    assert.equal(await slicing, true);
    const repeated = useAppStore.getState().sliceResult.gcode;
    assert.notEqual(repeated, bytes, 'the engine returns a new source array');
    const stats = await usePreviewStore.getState().loadGcodeBytes(repeated, 'repeat.gcode');
    assert.equal(stats.layers, 9);
    assert.equal(workerBefore.sent.length, 1, 'the repeat does not send another parse request');
    assert.equal(fixture.native.loads[1].bytes, fixture.native.loads[0].bytes, 'the viewer reuses the packet');
  } finally {
    delete globalThis.__sliceHook;
  }
});

test('retained packets compare complete source views and are dropped on invalidation', async () => {
  const { useAppStore, usePreviewStore, previewModule, fixture } = await freshState();
  await initRenderer(previewModule);
  const backing = encode('!G1 X1\n!');
  const bytes = backing.subarray(1, -1);
  await loadWithReply(usePreviewStore, fixture, bytes, 'base.gcode', 9);
  const worker = fixture.FakeWorker.instances.at(-1);
  usePreviewStore.getState().retainPreparedForResliceAction();
  await usePreviewStore.getState().loadGcodeBytes(bytes.slice(), 'repeat.gcode');
  assert.equal(worker.sent.length, 1, 'unaligned source views match equal standalone arrays');

  let current = bytes.slice();
  for (const offset of [0, current.length - 1]) {
    usePreviewStore.getState().retainPreparedForResliceAction();
    const changed = current.slice();
    changed[offset]++;
    const requests = worker.sent.length;
    await loadWithReply(usePreviewStore, fixture, changed, 'changed.gcode', 9);
    assert.equal(worker.sent.length, requests + 1, 'changes in a uint32 lane or tail require a fresh parse');
    current = changed;
  }

  usePreviewStore.getState().retainPreparedForResliceAction();
  useAppStore.getState().invalidateSlicePreview();
  const requests = worker.sent.length;
  await loadWithReply(usePreviewStore, fixture, current.slice(), 'invalidated.gcode', 9);
  assert.equal(worker.sent.length, requests + 1, 'invalidation drops even a byte-identical retained packet');
});
