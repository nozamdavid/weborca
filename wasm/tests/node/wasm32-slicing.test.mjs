import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';
import { hashGcode } from '../lib/gcode_hash.mjs';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '../../..');

async function sliceModel(modulePath, model, options) {
  const imported = await import(modulePath);
  const core = await createEngineCore({ moduleFactory: imported.createOrcaEngine || imported.default, threads: 4 });
  for (const name of ['resources.json', 'profiles/OrcaFilamentLibrary.json', 'profiles/Voron.json'])
    await core.addVendorBundle(JSON.parse(fs.readFileSync(path.join(root, 'wasm/build/tests-node', name), 'utf8')));
  await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
  await core.call('loadVendors', {});
  await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle',
    process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System'] });
  await core.call('setOptions', { options });
  await core.loadModel(model, fs.readFileSync(path.join(root, 'tests/data', model)));
  await core.call('arrange', {});
  const gcode = new TextDecoder().decode((await core.slice({ threads: 4 })).gcode);
  return { layers: gcode.split(';LAYER_CHANGE').length - 1, hash: hashGcode(gcode) };
}

// Each slice runs in its own process: worker threads left behind by a trap keep a process alive.
if (process.argv[2]) {
  fs.writeSync(1, JSON.stringify(await sliceModel(process.argv[2], process.argv[3], JSON.parse(process.argv[4]))));
  process.exit();
}

const engine = (arch, variable) => {
  const file = path.resolve(process.env[variable] || path.join(root, `wasm/build/orca-${arch}/wasm/engine/orca_engine.mjs`));
  // A path given explicitly must exist; only a missing default build is skipped.
  const skip = !process.env[variable] && !fs.existsSync(file) && `no ${arch} engine at ${file}; build it or set ${variable}`;
  const slice = (model, options = {}) => JSON.parse(execFileSync(process.execPath, [self, file, model, JSON.stringify(options)],
    { encoding: 'utf8', timeout: 60000 }).match(/\{.*\}$/)[0]);
  return { file, skip, slice };
};
const wasm32 = engine('wasm32', 'ORCA_ENGINE_WASM32_MODULE');
const wasm64 = engine('wasm64', 'ORCA_ENGINE_MODULE');

// Two 64-bit engines would agree in every comparison below.
test('the engine under test is a 32-bit build', { skip: wasm32.skip }, () =>
  assert.doesNotMatch(fs.readFileSync(wasm32.file, 'utf8'), /address:\s*["']i64["']/, `${wasm32.file} uses 64-bit memory`));

// Arachne meets a beading without insets in this model. A 32-bit size_t turned its
// last index into 4294967295 and the engine trapped with "memory access out of bounds".
test('wasm32 slices walls next to a beading without insets', { skip: wasm32.skip }, async t => {
  const result = wasm32.slice('A.obj');
  assert.ok(result.layers > 0);
  await t.test('with the same G-code as wasm64', { skip: wasm64.skip }, () => assert.deepEqual(result, wasm64.slice('A.obj')));
});

// The Lightning generator ordered points and seeded its random choices with a hash of type size_t.
test('wasm32 fills with Lightning infill as wasm64 does', { skip: wasm32.skip || wasm64.skip }, () => {
  const lightning = { sparse_infill_pattern: 'lightning' };
  assert.deepEqual(wasm32.slice('20mm_cube.obj', lightning), wasm64.slice('20mm_cube.obj', lightning));
  assert.notDeepEqual(wasm64.slice('20mm_cube.obj', lightning), wasm64.slice('20mm_cube.obj'), 'the option was applied');
});
