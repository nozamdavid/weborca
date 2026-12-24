/** Opening a project or a model that has to be downloaded first (wasm/app/src/shell/projectActions.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from '../../app/node_modules/esbuild/lib/main.js';

const root = new URL('../../app', import.meta.url).pathname;
const state = `export const world = globalThis.world ??= {};`;
const stubs = {
  ModalBackdrop: `${state} export const confirmDialog = async () => { world.log.push('ask'); return world.answer; };`,
  orcaEngine: 'export const getEngine = () => {};',
  history: 'export const useHistoryStore = { getState: () => ({ isRestoring: false }) };',
  historyStore: 'export const restorePlatesOnEmptyCanvas = () => {};',
  plateStore: `${state} export const usePlateStore = { getState: () => ({ objects: world.objects }) };`,
  plateName: 'export const isDefaultPlateName = () => true;',
  platesStore: 'export const usePlatesStore = { getState: () => ({ plates: [] }) };',
  previewStore: 'export const usePreviewStore = {};',
  appStore: `${state} import { startProject } from '../store/changes';
    export const persistLastSetup = () => {}; export const useAppStore = { setState() {}, getState: () => ({ isEngineReady: true, pendingOptions: {},
    currentConfig: {}, selectedFilaments: [], processOverrides: {}, printerOverrides: {}, filamentOverrides: {},
    openProjectFile: async file => { startProject(); world.revision++; world.log.push('open ' + file.name); return true; } }) };`,
  autosave: `${state} export const autosaveRevision = () => world.revision; export const isAtStartupBaseline = () => true; export const clearAutosave = () => {};`,
  calibrationRunner: 'export const endCalibration = () => {};',
  slicedPackage: 'export const openSlicedPackage = async () => false;',
  toastStore: 'export const showToast = () => {};',
};
const result = await build({ entryPoints: [`${root}/src/shell/projectActions.ts`], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'stubs', setup(b) {
    // The changes on their way and the numbers of the projects are real.
    b.onResolve({ filter: /^\./ }, args => {
      const path = args.path.split('/').at(-1);
      return path in stubs ? { path, namespace: 'stub' } : undefined;
    });
    b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], resolveDir: `${root}/src/shell` }));
  } }] });
const { requestOpenProject } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);

const reset = (objects, answer) => Object.assign(globalThis.world ??= {}, { log: [], objects, answer, revision: 0 });
const download = async () => { world.log.push('download'); return { name: 'model.3mf' }; };

test('a populated project is asked about before the download, and a refusal downloads nothing', async () => {
  reset([1], false);
  assert.equal(await requestOpenProject(download), false);
  assert.deepEqual(world.log, ['ask']);
  reset([1], true);
  assert.equal(await requestOpenProject(download), true);
  assert.deepEqual(world.log, ['ask', 'download', 'open model.3mf']);
});

test('a workspace filled during the download is asked about before opening', async () => {
  reset([], false);
  assert.equal(await requestOpenProject(async () => { world.objects = [1]; world.revision++; return download(); }), false);
  assert.deepEqual(world.log, ['download', 'ask']);
});

test('a project edited during the download is asked about again', async () => {
  reset([1], true);
  const editMeanwhile = async () => { world.revision++; world.answer = false; return download(); };
  assert.equal(await requestOpenProject(editMeanwhile), false);
  assert.deepEqual(world.log, ['ask', 'download', 'ask']);
});

test('a project opened during the download keeps its place, and so does a later download', async () => {
  for (const later of [{ name: 'later.3mf' }, async () => ({ name: 'later.3mf' })]) {
    reset([1], true);
    let arrive;
    const slow = requestOpenProject(() => new Promise(resolve => { arrive = resolve; }));
    await new Promise(resolve => setTimeout(resolve));
    assert.equal(await requestOpenProject(later), true);
    arrive({ name: 'slow.3mf' });
    assert.equal(await slow, false);
    assert.deepEqual(world.log, ['ask', 'ask', 'open later.3mf']);
  }
});

test('a file that is already here opens as before', async () => {
  reset([1], true);
  assert.equal(await requestOpenProject({ name: 'picked.3mf' }), true);
  assert.deepEqual(world.log, ['ask', 'open picked.3mf']);
});
