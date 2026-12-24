import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const modulePath = process.env.ORCA_ENGINE_MODULE
  ? path.resolve(process.env.ORCA_ENGINE_MODULE)
  : path.join(
      repoRoot,
      'wasm',
      'build',
      'orca-wasm64',
      'wasm',
      'engine',
      'orca_engine.mjs'
    );

const bundleDir = path.join(repoRoot, 'wasm', 'build', 'tests-node');

describe('Engine getPresetConfig', () => {
  let core;

  before(async () => {
    const resJsonPath = path.join(bundleDir, 'resources.json');
    const voronJsonPath = path.join(bundleDir, 'profiles', 'Voron.json');
    const bblJsonPath = path.join(bundleDir, 'profiles', 'BBL.json');
    const orcaFilJsonPath = path.join(bundleDir, 'profiles', 'OrcaFilamentLibrary.json');

    const mod = await import(modulePath);
    const moduleFactory = mod.createOrcaEngine || mod.default;

    core = await createEngineCore({
      moduleFactory,
      threads: 4
    });

    if (fs.existsSync(resJsonPath)) await core.addVendorBundle(JSON.parse(fs.readFileSync(resJsonPath, 'utf8')));
    if (fs.existsSync(orcaFilJsonPath)) await core.addVendorBundle(JSON.parse(fs.readFileSync(orcaFilJsonPath, 'utf8')));
    if (fs.existsSync(voronJsonPath)) await core.addVendorBundle(JSON.parse(fs.readFileSync(voronJsonPath, 'utf8')));
    if (fs.existsSync(bblJsonPath)) await core.addVendorBundle(JSON.parse(fs.readFileSync(bblJsonPath, 'utf8')));

    await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
    await core.call('loadVendors', {});
  });

  after(() => {
    if (core) {
      core.dispose();
    }
  });

  test('returns one preset without selecting it', async () => {
    const before = await core.call('getConfig', {});
    const a = await core.call('getPresetConfig', { kind: 'process', name: '0.20mm Standard @Voron' });
    const b = await core.call('getPresetConfig', { kind: 'process', name: '0.12mm Fine @Voron' });
    assert.equal(a.layer_height, '0.2');
    assert.equal(b.layer_height, '0.12');
    assert.notEqual(a.layer_height, b.layer_height);
    assert.deepEqual(await core.call('getConfig', {}), before);
  });

  test('renamed system filament resolves without fallback and selects its canonical name', async () => {
    const old = 'Printalot ABS @System';
    const canonical = 'PrintaLot ABS @System';
    assert.deepEqual(await core.call('resolvePreset', { kind: 'filament', name: old }), { name: canonical });
    assert.deepEqual(await core.call('getPresetConfig', { kind: 'filament', name: old }),
      await core.call('getPresetConfig', { kind: 'filament', name: canonical }));
    const selected = await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle',
      process: '0.20mm Standard @Voron', filaments: [old] });
    assert.deepEqual(selected.filaments, [canonical]);
    await assert.rejects(core.call('resolvePreset', { kind: 'filament', name: 'No such preset' }), /Unknown preset/);
  });

  test('normalizes and applies an imported printer hardened steel nozzle type', async () => {
    // Snapmaker U1 (0.4 nozzle) - Timelapse.orca_printer uses these values.
    const normalized = await core.call('normalizeOptions', {
      options: {
        nozzle_type: 'hardened_steel',
        nozzle_volume_type: ['standard', 'standard', 'standard', 'standard']
      }
    });
    assert.deepEqual(normalized.errors, []);
    assert.equal(normalized.options.nozzle_type, 'hardened_steel');
    assert.equal(normalized.options.nozzle_volume_type, 'Standard,Standard,Standard,Standard');
    const applied = await core.call('setOptions', { options: normalized.options });
    assert.deepEqual(applied.errors, []);
    const cfg = await core.call('getConfig', {});
    assert.equal(cfg.nozzle_type, 'hardened_steel');
    assert.equal(cfg.nozzle_volume_type, 'Standard,Standard,Standard,Standard');
  });

  test('unknown names and kinds are errors', async () => {
    await assert.rejects(core.call('getPresetConfig', { kind: 'process', name: 'No such preset' }), /Unknown process preset/);
    await assert.rejects(core.call('getPresetConfig', { kind: 'nope', name: 'x' }), /Unknown preset kind/);
  });

  test('one variant of a value stored once can be read, changed and reset', async () => {
    const key = 'outer_wall_speed';
    await core.call('selectPresets', { printer: 'Bambu Lab H2D 0.4 nozzle', process: '0.20mm Standard @BBL H2D',
      filaments: ['Bambu PLA Basic @BBL H2D'] });
    const [, second] = (await core.call('getConfig', {}))[key].split(',');
    await core.call('setOption', { key, value: '25' });
    assert.equal((await core.call('getOption', { key, layoutIndex: 1 })).value, '25');
    await assert.rejects(core.call('getOption', { key, layoutIndex: 2 }), /Invalid layout index/);
    assert.equal((await core.call('setOption', { key, value: '55', layoutIndex: 1 })).success, true);
    assert.equal((await core.call('getConfig', {}))[key], '25,55');
    await core.call('setOption', { key, value: '25' });
    await core.call('resetOptions', { key, layoutIndex: 1 });
    assert.equal((await core.call('getConfig', {}))[key], `25,${second}`);
    // A batch that changes the nozzle count and the speeds is judged by the printer it makes.
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C'] });
    assert.deepEqual((await core.call('setOptions', { options: { nozzle_diameter: '0.4,0.4', [key]: '40,50' } })).errors, []);
    assert.equal((await core.call('getConfig', {}))[key], '40,50');
    await core.call('resetOptions', {});
  });

  // Desktop saves a preset with one value per nozzle variant: an X1 Carbon holds 2, an H2D 7.
  test('a system preset\'s own values, normalized with its name, are accepted and change nothing', async () => {
    const identity = ['inherits', 'printer_settings_id', 'print_settings_id', 'compatible_printers', 'compatible_printers_condition'];
    for (const [printer, first, filament] of [
      ['Bambu Lab X1 Carbon 0.4 nozzle', '0.20mm Standard @BBL X1C', 'Bambu PLA Basic @BBL X1C'],
      ['Bambu Lab H2D 0.4 nozzle', '0.20mm Standard @BBL H2D', 'Bambu PLA Basic @BBL H2D'],
      ['Voron 2.4 300 0.4 nozzle', '0.20mm Standard @Voron', 'Generic PLA @System'],
    ]) {
      await core.call('selectPresets', { printer, process: first, filaments: [filament] });
      const processes = (await core.call('listPresets', { kind: 'process', compatibleOnly: true })).filter(p => p.isSystem && p.isCompatible);
      assert.ok(processes.length > 3, printer);
      for (const [kind, name] of [['printer', printer], ...processes.map(p => ['process', p.name])]) {
        await core.call('selectPresets', { printer, process: kind === 'process' ? name : first, filaments: [filament] });
        const before = await core.call('getConfig', {});
        const own = await core.call('getPresetConfig', { kind, name });
        for (const key of identity) delete own[key];
        const { options } = await core.call('normalizeOptions', { options: own, preset: { kind, name } });
        assert.deepEqual((await core.call('setOptions', { options })).errors.filter(e => e.fatal), [], name);
        assert.deepEqual(await core.call('getConfig', {}), before, name);
      }
    }
  });

  test('each H2D extruder prints with the value of its own nozzle variant', async () => {
    const printer = 'Bambu Lab H2D 0.4 nozzle', name = '0.20mm Standard @BBL H2D';
    const filament = 'Bambu PLA Basic @BBL H2D';
    await core.call('selectPresets', { printer, process: name, filaments: [filament, filament] });
    core.writeFile('/models/cube.obj', fs.readFileSync(path.join(repoRoot, 'tests/data/20mm_cube.obj')));
    await core.call('loadModel', { path: '/models/cube.obj' });
    await core.call('cloneObject', { objectId: (await core.call('listObjects'))[0].id });
    const objects = await core.call('listObjects');
    for (const [i, object] of objects.entries())
      await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [100 + 100 * i, 100, 10] });
    const right = (await core.call('getObjectTree', {})).objects.find(o => o.id === objects[1].id);
    await core.call('setVolumeExtruder', { objectId: right.id, volumeId: right.volumes[0].id, extruder: 2 });
    const { options } = await core.call('normalizeOptions', {
      options: { outer_wall_speed: '60,61,62,70,71,72,73' }, preset: { kind: 'process', name },
    });
    assert.equal(options.outer_wall_speed, '60,70');
    await core.call('setOptions', { options: { ...options, slow_down_for_layer_cooling: '0,0',
      enable_prime_tower: '0', filament_map_mode: 'Manual', filament_map: '1,2' } });
    await core.call('slice', { threads: 4, outPath: '/out/h2d.gcode' });
    let tool, type, layer = 0;
    const speeds = {};
    for (const line of new TextDecoder().decode(core.readFile('/out/h2d.gcode')).split('\n')) {
      tool = /^(T[01])\b/.exec(line)?.[1] ?? tool;
      if (line.startsWith('; FEATURE: ')) type = line.slice(11);
      if (line === '; CHANGE_LAYER') layer++;
      const feed = /^G1 F(\d+)$/.exec(line)?.[1];
      if (feed && type === 'Outer wall' && layer > 3) (speeds[tool] ??= new Set()).add(feed / 60);
    }
    assert.ok(speeds.T0.has(60) && !speeds.T0.has(70), `left ${[...speeds.T0]}`);
    assert.ok(speeds.T1.has(70) && !speeds.T1.has(60), `right ${[...speeds.T1]}`);
  });
});
