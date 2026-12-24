// Each filament slot prints with the settings of its own preset and its own edits, and keeps them
// through save and reopen.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';
import { unzipSync, strFromU8 } from '../../app/node_modules/fflate/esm/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const modulePath = process.env.ORCA_ENGINE_MODULE
  ? path.resolve(process.env.ORCA_ENGINE_MODULE)
  : path.join(repoRoot, 'wasm', 'build', 'orca-wasm64', 'wasm', 'engine', 'orca_engine.mjs');
const bundleDir = path.join(repoRoot, 'wasm', 'build', 'tests-node');

const X1C = ['Bambu Lab X1 Carbon 0.4 nozzle', '0.20mm Standard @BBL X1C'];
const H2D = ['Bambu Lab H2D 0.4 nozzle', '0.20mm Standard @BBL H2D'];
const VORON = ['Voron 2.4 300 0.4 nozzle', '0.20mm Standard @Voron'];

describe('filament slots', () => {
  let core;
  const call = (op, args = {}) => core.call(op, args);

  before(async () => {
    const resources = path.join(bundleDir, 'resources.json');
    const vendors = ['OrcaFilamentLibrary', 'Voron', 'BBL'];
    const profiles = vendors.map(vendor => path.join(bundleDir, 'profiles', `${vendor}.json`));
    if (![resources, ...profiles].every(file => fs.existsSync(file))) {
      execFileSync(process.execPath,
        [path.join(repoRoot, 'wasm', 'web', 'tools', 'pack_profiles.mjs'), repoRoot, bundleDir, ...vendors],
        { stdio: 'inherit' });
    }
    const mod = await import(modulePath);
    core = await createEngineCore({ moduleFactory: mod.createOrcaEngine || mod.default, threads: 4 });
    for (const file of [resources, ...profiles])
      await core.addVendorBundle(JSON.parse(fs.readFileSync(file, 'utf8')));
    await call('init', { resourcesDir: '/resources', dataDir: '/data' });
    await call('loadVendors', {});
    core.writeFile('/models/cube.obj', fs.readFileSync(path.join(repoRoot, 'tests', 'data', '20mm_cube.obj')));
  });

  after(() => core?.dispose());

  const select = async ([printer, process_], filaments, options = {}) => {
    await call('selectPresets', { printer, process: process_, filaments });
    await call('setOptions', { options: { curr_bed_type: 'Textured PEI Plate', ...options } });
  };
  const edit = (slot, key, value) => call('setOption', { key, value, filamentIndex: slot });
  const objects = async () => { const list = await call('listObjects'); return Array.isArray(list) ? list : list.objects ?? []; };

  // One cube for every given slot, side by side.
  async function cubes(...slots) {
    for (const object of await objects()) await call('deleteObject', { objectId: object.id });
    for (const [index, slot] of slots.entries()) {
      await call('addModel', { path: '/models/cube.obj' });
      const object = (await objects()).at(-1);
      const volume = (await call('getObjectTree')).objects.at(-1).volumes[0].id;
      await call('setVolumeExtruder', { objectId: object.id, volumeId: volume, extruder: slot + 1 });
      await call('setInstanceTransform', {
        objectId: object.id, instanceId: object.instances[0].id, offset: [70 + 60 * index, 128, 0] });
    }
  }

  async function slice() {
    await call('slice', { outPath: '/out/slots.gcode', threads: 4, plateIndex: 0 });
    const text = new TextDecoder().decode(core.readFile('/out/slots.gcode'));
    const setting = key => text.match(new RegExp(`^; ${key} = (.*)$`, 'm'))?.[1];
    const heating = [...new Set([...text.matchAll(/^M10[49] S(\d+)/gm)].map(match => Number(match[1])))];
    return { text, setting, heating };
  }

  // The commands of a print, without the object ids, the tool numbers and the usage summary.
  const commands = text => text.split('\n; CONFIG_BLOCK_END')[1]
    .split('\n')
    .filter(line => !/^; (filament (used|cost)|object ids|model label id)/.test(line))
    .map(line => line.replace(/unique label id: \d+/, 'unique label id').replace(/^M62[45] .*/, 'M624')
      .replace(/\bT\d\b/g, 'T').replace(/\bS\dA\b/g, 'SA').replace(/;VT\d/, ';VT'));

  async function save() {
    await call('saveProject', { path: '/out/slots.3mf' });
    return JSON.parse(strFromU8(unzipSync(core.readFile('/out/slots.3mf'))['Metadata/project_settings.config']));
  }

  test('a plain printer heats each slot to its own temperature', async () => {
    await select(VORON, ['Generic PLA @System', 'Generic PETG @System', 'Generic ABS @System']);
    for (const [slot, temperature] of [[1, 255], [2, 260], [0, 220]]) {
      await cubes(slot);
      const { heating, setting } = await slice();
      assert.equal(setting('filament_self_index'), '1,2,3');
      assert.ok(heating.includes(temperature), `slot ${slot + 1}: ${heating}`);
      assert.deepEqual(heating.filter(value => [220, 255, 260].includes(value) && value !== temperature), []);
    }
  });

  test('a slot prints exactly as its preset prints alone, on a printer with two filament variants', async () => {
    const filaments = ['Bambu PLA Basic @BBL X1C', 'Generic PETG', 'Bambu ABS @BBL X1C'];
    for (const slot of [1, 2]) {
      await select(X1C, filaments);
      await cubes(slot);
      const together = await slice();
      await select(X1C, [filaments[slot]]);
      await cubes(0);
      assert.deepEqual(commands(together.text), commands((await slice()).text), `slot ${slot + 1}`);
    }
  });

  test('two extruders with different nozzles give each slot the variant of its nozzle', async () => {
    const pla = 'Bambu PLA Basic @BBL H2D';
    await select(H2D, [pla]);
    await cubes(0);
    const columns = await save();
    const flow = Object.fromEntries(columns.filament_extruder_variant.map(
      (variant, column) => [variant, columns.filament_max_volumetric_speed[column]]));
    assert.notEqual(flow['Direct Drive Standard'], flow['Direct Drive High Flow']);

    for (const [map, expected] of [['1,2,1', ['Standard', null, 'Standard']], ['2,1,2', ['High Flow', null, 'High Flow']]]) {
      // A print kept from another manual map would hold on to it, so print something else first.
      await select(VORON, ['Generic PLA @System']);
      await cubes(0);
      await slice();
      await select(H2D, [pla, 'Generic PETG @BBL H2D', pla],
        { nozzle_volume_type: 'Standard,High Flow', filament_map_mode: 'Manual', filament_map: map });
      await cubes(0, 1, 2);
      const { setting } = await slice();
      assert.equal(setting('filament_map'), map);
      assert.equal(setting('filament_self_index'), '1,2,3');
      assert.equal(setting('nozzle_temperature'), '220,255,220');
      const speeds = setting('filament_max_volumetric_speed').split(',');
      for (const slot of [0, 2]) assert.equal(speeds[slot], flow[`Direct Drive ${expected[slot]}`], `map ${map} slot ${slot + 1}`);
    }
  });

  test('an edit reaches its slot and no other slot with the same preset', async () => {
    const pla = 'Bambu PLA Basic @BBL X1C';
    await select(X1C, [pla]);
    await cubes(0);
    const unedited = await save();

    await select(X1C, [pla, 'Generic PETG', pla]);
    await edit(2, 'nozzle_temperature', '231');
    await edit(2, 'filament_retraction_length', '1.3');
    await cubes(0);
    const first = await slice();
    await cubes(2);
    const third = await slice();
    assert.ok(!first.heating.includes(231), String(first.heating));
    assert.ok(third.heating.includes(231), String(third.heating));
    assert.equal(third.setting('filament_retraction_length').split(',')[2], '1.3');
    assert.equal(third.setting('filament_retraction_length').split(',')[0], unedited.filament_retraction_length[0]);

    // A project stores a column per variant (Generic PETG has one); the High Flow one keeps the
    // preset's own value.
    const stored = await save();
    assert.deepEqual(stored.filament_self_index, ['1', '1', '2', '3', '3']);
    assert.deepEqual(stored.filament_retraction_length.slice(3), ['1.3', unedited.filament_retraction_length[1]]);
    assert.deepEqual(stored.filament_retraction_length.slice(0, 2), unedited.filament_retraction_length);
  });

  test('reopening keeps the values of slots that share a preset', async () => {
    const filaments = ['Generic PLA', 'Generic PLA High Speed @BBL X1C', 'Generic PLA'];
    const keys = ['nozzle_temperature', 'filament_density', 'filament_max_volumetric_speed', 'filament_retraction_length'];
    const values = async () => { const config = await call('getConfig'); return keys.map(key => config[key]); };
    for (const edits of [
      { 0: ['223', '1.31'] },
      { 2: ['223', '1.31'] },
      { 0: ['223', '1.31'], 2: ['229', '1.33'] },
    ]) {
      await select(X1C, filaments);
      for (const [slot, [temperature, density]] of Object.entries(edits)) {
        await edit(Number(slot), 'nozzle_temperature', temperature);
        await edit(Number(slot), 'filament_density', density);
      }
      await cubes(2);
      const before = await slice();
      const expected = await values();
      await save();
      // As after a reload of the page: another printer in between.
      await select(VORON, ['Generic PLA @System']);
      await cubes(0);
      await slice();

      await call('openProject', { path: '/out/slots.3mf' });
      assert.deepEqual(await values(), expected, JSON.stringify(edits));
      const reopened = await slice();
      assert.deepEqual(commands(reopened.text), commands(before.text), JSON.stringify(edits));
      for (const key of keys) assert.equal(reopened.setting(key), before.setting(key), `${key} ${JSON.stringify(edits)}`);
    }
  });

  test('removing a slot keeps the filament of every height range', async () => {
    const pla = 'Generic PLA @System';
    await select(VORON, [pla, pla, pla]);
    await cubes(0);
    const [{ id }] = await objects();
    await call('setLayerRanges', { objectId: id, ranges: [1, 2, 3].map(slot => (
      { minZ: slot, maxZ: slot + 1, config: { extruder: String(slot) } })) });
    await call('removeFilamentSlot', {
      filamentIndex: 1, activeFilamentIndex: 0, selection: { printer: VORON[0], process: VORON[1], filaments: [pla, pla] },
      slots: [pla, pla].map(preset => ({ preset, values: {} })), baselineOverrides: {}, overrides: {},
    });
    const [object] = (await call('getObjectTree')).objects;
    assert.deepEqual(object.layerRanges.map(range => Number(range.config.extruder)), [1, 1, 2]);
  });
});
