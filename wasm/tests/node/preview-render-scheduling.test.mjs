import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from '../../app/node_modules/typescript/lib/typescript.js';

// Use the real wrapper with a fake native renderer and controllable browser frame queue.
const source = fs.readFileSync(new URL('../../app/src/preview/orcaPreviewModule.ts', import.meta.url), 'utf8')
  .replace("import { preparePreview, cancelPreviewWorker } from './previewWorkerClient';", "const cancelPreviewWorker = () => {}; const preparePreview = async bytes => (globalThis.__parses?.push(bytes.length), { packet: bytes.slice(), stats: { layers: 1, moves: 2 } });")
  .replace("import { previewRuntimeDir } from './previewRuntime';", "const previewRuntimeDir = () => '/preview/';")
  .replace('let previewInstance: any = null;', 'let previewInstance: any = globalThis.__schedulingRenderer;')
  // A test can stand in for the module that would be downloaded.
  .replace('if (previewModule) return previewModule;', 'if (previewModule) return previewModule; if (globalThis.__freshModule) return (previewModule = globalThis.__freshModule);');
const js = ts.transpile(source, { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 });
const MiB = 1024 * 1024;

/** A module whose viewers record what they are asked to do. */
const fakeModule = calls => ({ FS: { writeFile() {}, unlink() {} }, PThread: { terminateRuntime: () => calls.push('runtime') },
  OrcaPreview: class {
    init() { return true; }
    resize() {}
    clearGcode() {}
    delete() { calls.push('delete'); }
    setLightingEnabled(on) { calls.push(`lighting ${on}`); }
    loadParsedGcode() { calls.push('load'); return JSON.stringify({ layers: 1, moves: 2 }); }
    setBedPolygon() { calls.push('bed'); }
  } });

/** The real wrapper with a fresh module to download, in a page that draws nothing. */
const withFreshModule = async (tag, run) => {
  const calls = [], parses = [];
  globalThis.window = {};
  globalThis.__freshModule = fakeModule(calls);
  globalThis.__parses = parses;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try { await run(await evaluate(tag), calls, parses); }
  finally {
    for (const key of ['window', '__freshModule', '__parses', 'requestAnimationFrame', 'cancelAnimationFrame']) delete globalThis[key];
  }
};

test('multiple preview mutations share one frame; immediate renders and disposal cancel queued frames', async () => {
  const saved = Object.fromEntries(['__schedulingRenderer', 'requestAnimationFrame', 'cancelAnimationFrame', 'document'].map(k => [k, globalThis[k]]));
  const frames = new Map();
  let frameId = 0;
  let renders = 0;
  let deleted = 0;
  let cleared = 0;
  globalThis.__schedulingRenderer = { render: () => renders++, delete: () => deleted++, clearGcode: () => cleared++, setLightTheme: () => {} };
  globalThis.document = { documentElement: { dataset: { theme: 'light' } } };
  globalThis.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId; };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  try {
    const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
    for (let i = 0; i < 100; i++) mod.requestRender();
    assert.equal(frames.size, 1);
    assert.equal(renders, 0);
    const [[id, callback]] = frames;
    frames.delete(id);
    callback();
    assert.equal(renders, 1);
    mod.requestRender();
    mod.render();
    assert.equal(frames.size, 0);
    assert.equal(renders, 2);
    mod.requestRender();
    const oldFrame = [...frames.keys()][0];
    mod.clearGcode();
    assert.equal(cleared, 1);
    assert.equal(deleted, 0, 'clearing toolpaths preserves the initialized native viewer');
    assert.equal(frames.has(oldFrame), false, 'the pre-reset render is canceled');
    assert.equal(frames.size, 1, 'one replacement frame renders the cleared viewer');
    mod.disposePreview();
    assert.equal(frames.size, 0);
    assert.equal(deleted, 1);
    mod.requestRender();
    assert.equal(frames.size, 0);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

const evaluate = tag => import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${tag}`);

test('a moving camera is drawn without lighting, unless lighting is already off', async () => {
  const lighting = [];
  globalThis.__schedulingRenderer = { setLightingEnabled: value => lighting.push(value) };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const mod = await evaluate('moving');
    mod.setCameraMoving(true);
    mod.setCameraMoving(true);
    mod.setLightingEnabled(true); // a preference change mid-drag must not bring the lighting back
    mod.setCameraMoving(false);
    assert.deepEqual(lighting, [false, false, true]);
    mod.setLightingEnabled(false);
    lighting.length = 0;
    mod.setCameraMoving(true);
    mod.setCameraMoving(false);
    assert.deepEqual(lighting, []);
  } finally {
    delete globalThis.__schedulingRenderer;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
});

test('clearing a large result releases the whole module', async () => {
  const calls = [];
  globalThis.window = {};
  globalThis.__schedulingRenderer = {
    loadParsedGcode: () => JSON.stringify({ layers: 1, moves: 2 }),
    clearGcode: () => calls.push('clear'), delete: () => calls.push('delete')
  };
  globalThis.__releasedModule = { FS: { writeFile() {}, unlink() {} }, PThread: { terminateRuntime: () => calls.push('runtime') } };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.requestAnimationFrame = () => 1;
  try {
    const releasing = js.replace('let previewModule = null;', 'let previewModule = globalThis.__releasedModule;');
    const mod = await import(`data:text/javascript;base64,${Buffer.from(releasing).toString('base64')}#release`);
    await mod.loadGcode(new Uint8Array(1024));
    assert.equal(mod.clearGcode(), false);
    assert.deepEqual(calls.splice(0), ['clear']);
    await mod.loadGcode(new Uint8Array(65 * MiB));
    assert.equal(mod.clearGcode(), true);
    assert.deepEqual(calls, ['delete', 'runtime']);
    assert.equal(mod.getPreviewInstance(), null);
  } finally {
    for (const key of ['window', '__schedulingRenderer', '__releasedModule', 'cancelAnimationFrame', 'requestAnimationFrame']) delete globalThis[key];
  }
});

const canvas = { width: 8, height: 8, id: '' };

test('a viewer that starts during a camera move starts without lighting', () => withFreshModule('starting', async (mod, calls) => {
  const starting = mod.initPreview(canvas);
  mod.setCameraMoving(true);
  await starting;
  assert.deepEqual(calls.splice(0), ['lighting false']);
  // Releasing the module ends the move with it.
  await mod.loadGcode(new Uint8Array(65 * MiB));
  assert.equal(mod.clearGcode(), true);
  calls.length = 0;
  await mod.initPreview(canvas);
  assert.deepEqual(calls, ['lighting true']);
}));

test('the packet is kept for another load only up to the size the module stays warm for', () => withFreshModule('keeping', async (mod, calls, parses) => {
  await mod.initPreview(canvas);
  const small = new Uint8Array(1024), large = new Uint8Array(65 * MiB);
  await mod.loadGcode(small);
  await mod.loadGcode(small);
  assert.deepEqual(parses.splice(0), [1024]);
  await mod.loadGcode(large);
  await mod.loadGcode(large);
  assert.deepEqual(parses, [65 * MiB, 65 * MiB]);
}));

test('a small file opened over a large one drops the module, and the next viewer loads the file', () => withFreshModule('replacing', async (mod, calls, parses) => {
  const drawn = () => calls.splice(0).filter(call => !call.startsWith('lighting'));
  await mod.initPreview(canvas);
  mod.setBedPolygon([[0, 0], [1, 0], [1, 1]]);
  await mod.loadGcode(new Uint8Array(65 * MiB));
  drawn();
  await mod.loadGcode(new Uint8Array(66 * MiB));
  assert.deepEqual(drawn(), ['load', 'bed'], 'another large file fits the memory already grown');
  const small = new Uint8Array(1024);
  await mod.loadGcode(small);
  assert.deepEqual(drawn(), ['delete', 'runtime']);
  assert.equal(mod.getPreviewInstance(), null, 'the view makes the next viewer, as it made the first');
  await mod.initPreview(canvas);
  parses.length = 0;
  await mod.loadGcode(small);
  assert.deepEqual(drawn(), ['load', 'bed']);
  assert.deepEqual(parses, [], 'the small file was not parsed again');
  // The memory a large file grew goes too when the viewer was removed before the small file came.
  await mod.loadGcode(new Uint8Array(65 * MiB));
  mod.disposePreview();
  drawn();
  await mod.loadGcode(small);
  assert.deepEqual(drawn(), ['runtime']);
}));

test('a large packet parsed before there is a viewer is not kept', () => withFreshModule('no-viewer', async (mod, calls, parses) => {
  const small = new Uint8Array(1024), large = new Uint8Array(65 * MiB);
  await mod.loadGcode(small);
  await mod.loadGcode(small);
  assert.deepEqual(parses.splice(0), [1024]);
  await mod.loadGcode(large);
  await mod.loadGcode(large);
  assert.deepEqual(parses, [65 * MiB, 65 * MiB]);
}));
