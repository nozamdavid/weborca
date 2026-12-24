// Every printer slices with its own presets, as on the desktop. What is set out of range in the web, and
// what no print can be made with, is still refused by name. One printer for each cause.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';
import { unzipSync, zipSync, strFromU8, strToU8 } from '../../app/node_modules/fflate/esm/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const modulePath = process.env.ORCA_ENGINE_MODULE
  ? path.resolve(process.env.ORCA_ENGINE_MODULE)
  : path.join(repoRoot, 'wasm', 'build', 'orca-wasm64', 'wasm', 'engine', 'orca_engine.mjs');
const bundleDir = path.join(repoRoot, 'wasm', 'build', 'tests-node');

// Ships retraction_distances_when_cut below its range, a setting the user cannot see.
const HIDDEN = 'Anycubic Kobra 3 V2 0.4 nozzle';
// Ships exhaust fan speeds of 255 %.
const FAN = 'Cubicon xCeler-I 0.4 nozzle';
// Ships firmware retraction together with wiping.
const FIRMWARE = 'VIRTU E3 - 0.4 nozzle';
// Absolute extruder addressing and no layer change code.
const ABSOLUTE = 'Artillery Sidewinder X3 Pro 0.4 nozzle';
// No default bed type, and a filament with no temperature for the Cool Plate.
const PLATE = 'Artillery M1 Pro 0.4 nozzle';
// Its ABS counts Z shrinkage from 0 instead of 100, which would stretch the print some 450 times.
const SHRINKAGE = 'Prusa CORE One INDX 4T HF 0.4 nozzle';

describe('printers with their own presets', () => {
  let core;
  const call = (op, args = {}) => core.call(op, args);

  before(async () => {
    const resources = path.join(bundleDir, 'resources.json');
    const vendors = ['OrcaFilamentLibrary', 'Voron', 'Anycubic', 'Artillery', 'Cubicon', 'RH3D', 'Prusa'];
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

  // The printer with its default process and filament, as choosing it in the web does.
  async function select(printer, slots = 1, material) {
    const compatible = await call('getCompatiblePresets', { printer });
    const own = await call('getPresetConfig', { kind: 'printer', name: printer });
    const preset = own.config ?? own;
    const pick = (list, wanted) => {
      const names = list.map(entry => entry.name ?? entry);
      return names.includes(wanted) ? wanted : names[0];
    };
    const filament = pick(compatible.compatibleFilaments,
      material ?? String(preset.default_filament_profile ?? '').split(';')[0].replaceAll('"', ''));
    await call('selectPresets', {
      printer, process: pick(compatible.compatibleProcesses, preset.default_print_profile),
      filaments: Array(slots).fill(filament),
    });
  }

  async function cube() {
    for (const object of (await call('getObjectTree')).objects) await call('deleteObject', { objectId: object.id });
    await call('addModel', { path: '/models/cube.obj' });
    const object = (await call('getObjectTree')).objects.at(-1);
    const instanceId = (await call('listObjects')).at(-1).instances[0].id;
    const area = (await call('getConfig')).printable_area.split(',').map(point => point.split('x').map(Number));
    const centre = axis => (Math.min(...area.map(p => p[axis])) + Math.max(...area.map(p => p[axis]))) / 2;
    await call('setInstanceTransform', { objectId: object.id, instanceId, offset: [centre(0), centre(1), 0] });
  }

  async function slice() {
    await call('slice', { outPath: '/out/printer.gcode', threads: 4, plateIndex: 0 });
    return new TextDecoder().decode(core.readFile('/out/printer.gcode'));
  }

  const set = async options => assert.deepEqual((await call('setOptions', { options })).errors, []);
  const refuses = key => assert.rejects(slice(), new RegExp(`Config validation failed:[\\s\\S]*${key}`));

  // Saves the scene, changes settings in the file as another program might have, and opens it.
  async function reopenWith(changes) {
    await call('saveProject', { path: '/out/printer.3mf' });
    const archive = unzipSync(core.readFile('/out/printer.3mf'));
    const file = 'Metadata/project_settings.config';
    const settings = { ...JSON.parse(strFromU8(archive[file])), ...changes };
    // Settings missing from these lists (process, each filament, printer) are taken from the presets.
    settings.different_settings_to_system = [].concat(settings.filament_settings_id, '', '')
      .map((_, i) => [settings.different_settings_to_system?.[i], ...Object.keys(changes)].filter(Boolean).join(';'));
    core.writeFile('/models/changed.3mf', zipSync({ ...archive, [file]: strToU8(JSON.stringify(settings)) }));
    const opened = await call('openProject', { path: '/models/changed.3mf' });
    // The web selects the project's presets again and replays what differs from them.
    const values = await call('getConfig');
    await call('selectPresets', opened.selectedPresets);
    const presets = await call('getConfig');
    await set(Object.fromEntries(Object.entries(values).filter(([key, value]) =>
      value !== presets[key] && key in changes)));
    return opened;
  }

  for (const [cause, printer] of [['a hidden value out of range', HIDDEN], ['fan speeds out of range', FAN],
    ['firmware retraction with wiping', FIRMWARE], ['absolute extruder addressing', ABSOLUTE],
    ['no default bed type', PLATE]]) {
    test(`a printer with ${cause} slices`, async () => {
      await select(printer);
      await cube();
      assert.match(await slice(), /\nG1 [^\n]*E/);
    });
  }

  test('a printer without a choice of plates starts on the High Temp Plate, as on the desktop', async () => {
    await select('Voron 2.4 300 0.4 nozzle', 1, 'Generic PLA @System');
    assert.equal((await call('getConfig')).curr_bed_type, 'High Temp Plate');
    await cube();
    assert.match(await slice(), /START_PRINT\b[^\n]*BED(_TEMP)?=55\b|\nM190 S55\b/);
  });

  test('relative extruder addressing gets a reset only where the printer has no layer change code', async () => {
    await select('Voron 2.4 300 0.4 nozzle');
    await set({ before_layer_change_gcode: '', layer_change_gcode: '', use_relative_e_distances: '1' });
    assert.equal((await call('getConfig')).before_layer_change_gcode, 'G92 E0');
    await set({ use_relative_e_distances: '0' });
    assert.equal((await call('getConfig')).before_layer_change_gcode, '');
    await select(ABSOLUTE);
    assert.equal((await call('getConfig')).before_layer_change_gcode, '');
  });

  test('a value set out of range is refused by name', async () => {
    await select(HIDDEN);
    await cube();
    await set({ retraction_distances_when_cut: '5' });
    await refuses('retraction_distances_when_cut');
    await set({ retraction_distances_when_cut: '12' });
    await slice();

    await select(FAN);
    await cube();
    await set({ complete_print_exhaust_fan_speed: '300' });
    await refuses('complete_print_exhaust_fan_speed');
  });

  test('a slot keeps its preset value while another slot is set', async () => {
    await select(FAN, 2);
    await cube();
    await call('setOption', { key: 'complete_print_exhaust_fan_speed', value: '60', filamentIndex: 1 });
    await slice();
    await call('setOption', { key: 'complete_print_exhaust_fan_speed', value: '130', filamentIndex: 1 });
    await refuses('complete_print_exhaust_fan_speed');
  });

  test('an opened project slices with its own out of range value, which is warned about', async () => {
    await select(FAN);
    await cube();
    const opened = await reopenWith({ complete_print_exhaust_fan_speed: ['180'] });
    assert.ok(opened.warnings.some(warning => warning.key === 'complete_print_exhaust_fan_speed'));
    assert.equal((await call('getConfig')).complete_print_exhaust_fan_speed, '180');
    await slice();
    // Undo saves and reopens the scene, then selects the presets and sets the values again: a value
    // typed before it stays typed.
    await set({ complete_print_exhaust_fan_speed: '190' });
    await call('saveProject', { path: '/out/undo.3mf' });
    const again = await call('openProject', { path: '/out/undo.3mf' });
    await call('selectPresets', again.selectedPresets);
    await set({ complete_print_exhaust_fan_speed: '190' });
    await refuses('complete_print_exhaust_fan_speed');
  });

  test('a shrinkage that would stretch the print is refused, also from a preset', async () => {
    await select(SHRINKAGE, 1, 'Generic ABS @Prusa CORE One INDX');
    await cube();
    await refuses('filament_shrinkage_compensation_z');
    await set({ filament_shrinkage_compensation_z: '99.78%' });
    await slice();
  });

  test('wiping set over the firmware retraction of a project is refused', async () => {
    await select('Voron 2.4 300 0.4 nozzle');
    await cube();
    await reopenWith({ use_firmware_retraction: '1', wipe: ['0'] });
    await slice();
    await set({ wipe: '1' });
    await refuses('use_firmware_retraction');
  });

  test('values no print can be made with are refused wherever they come from', async () => {
    for (const [key, value] of [['layer_height', '0'], ['nozzle_diameter', ['0']], ['wall_loops', '-1']]) {
      await select('Voron 2.4 300 0.4 nozzle');
      await cube();
      await reopenWith({ [key]: value });
      await refuses(key);
    }
  });
});
