import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineCore } from '../../web/engine-core.js';
import { unzipSync, zipSync, strFromU8, strToU8 } from '../../app/node_modules/fflate/esm/index.mjs';
import { hashGcode } from '../lib/gcode_hash.mjs';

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
const scratchDir = path.join(bundleDir, 'scratch');

describe('Orca WASM Engine Project Operations Test Suite', () => {
  let core;

  before(async () => {
    fs.mkdirSync(scratchDir, { recursive: true });

    const resJsonPath = path.join(bundleDir, 'resources.json');
    const voronJsonPath = path.join(bundleDir, 'profiles', 'Voron.json');
    const orcaFilJsonPath = path.join(bundleDir, 'profiles', 'OrcaFilamentLibrary.json');
    const bblJsonPath = path.join(bundleDir, 'profiles', 'BBL.json');

    if (!fs.existsSync(resJsonPath) || !fs.existsSync(voronJsonPath) || !fs.existsSync(orcaFilJsonPath) || !fs.existsSync(bblJsonPath)) {
      const packScript = path.join(repoRoot, 'wasm', 'web', 'tools', 'pack_profiles.mjs');
      execFileSync(process.execPath, [packScript, repoRoot, bundleDir, 'Voron', 'OrcaFilamentLibrary', 'BBL'], {
        stdio: 'inherit'
      });
    }

    const mod = await import(modulePath);
    const moduleFactory = mod.createOrcaEngine || mod.default;

    core = await createEngineCore({
      moduleFactory,
      threads: 4
    });

    await core.addVendorBundle(JSON.parse(fs.readFileSync(resJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(orcaFilJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(voronJsonPath, 'utf8')));
    await core.addVendorBundle(JSON.parse(fs.readFileSync(bblJsonPath, 'utf8')));

    await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
    await core.call('loadVendors', {});
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle',
      process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System']
    });

    // Write OrcaBadge.3mf and 20mm_cube.obj into MEMFS
    const badgeBytes = fs.readFileSync(path.join(repoRoot, 'resources', 'handy_models', 'OrcaBadge.3mf'));
    core.writeFile('/models/OrcaBadge.3mf', badgeBytes);

    const cubeBytes = fs.readFileSync(path.join(repoRoot, 'tests', 'data', '20mm_cube.obj'));
    core.writeFile('/models/cube.obj', cubeBytes);
  });

  after(() => {
    if (core) {
      core.dispose();
    }
  });

  test('openProject on OrcaBadge.3mf returns objects, extruders, and plates', async () => {
    const res = await core.call('openProject', { path: '/models/OrcaBadge.3mf' });
    assert.ok(res, 'openProject must return a result');
    assert.ok(Array.isArray(res.objects), 'result must have objects array');
    assert.equal(res.objects.length, 3, 'OrcaBadge.3mf must have 3 objects');

    // Extruder assignments:
    // Object 0 (Horizontal): extruder 1
    // Object 1 (Vertical): extruder 2
    // Object 2 (Logo): extruder 2
    const extruders = res.objects.map((o) => o.extruder);
    assert.deepEqual(extruders, [1, 2, 2], 'Extruder assignments must be [1, 2, 2]');

    // Plates
    assert.ok(Array.isArray(res.plates), 'result must have plates array');
    assert.ok(res.plates.length >= 1, 'must have at least 1 plate');
    const plate0 = res.plates[0];
    assert.equal(plate0.index, 0, 'Plate index must be 0');
    assert.ok(Array.isArray(plate0.filamentMaps), 'plate must have filamentMaps');
    assert.deepEqual(plate0.filamentMaps, [1, 2, 3, 4], 'Plate filamentMaps must be [1, 2, 3, 4]');
    assert.ok(plate0.instances.length >= 3, 'Plate must reference at least 3 instances');
  });

  test('slicing after openProject on OrcaBadge.3mf succeeds', async () => {
    const sliceRes = await core.call('slice', {
      outPath: '/out/badge.gcode',
      threads: 4
    });
    assert.ok(sliceRes, 'slice must return a result');
    assert.ok(sliceRes.layers > 0, 'slice must produce at least 1 layer');
    assert.ok(sliceRes.gcodeBytes > 0, 'slice must produce gcode bytes');
  });

  test('saveProject then openProject round-trips object count, transforms, per-object config and selected presets', async () => {
    // Select specific presets
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle',
      process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System']
    });

    // Open OrcaBadge
    const open1 = await core.call('openProject', { path: '/models/OrcaBadge.3mf' });

    // Save project
    const saveRes = await core.call('saveProject', { path: '/out/roundtrip.3mf' });
    assert.ok(saveRes, 'saveProject must succeed');

    // Re-open saved project
    const open2 = await core.call('openProject', { path: '/out/roundtrip.3mf' });
    assert.equal(open2.objects.length, open1.objects.length, 'Object counts must match');
    assert.deepEqual(open2.selectedPresets, open1.selectedPresets, 'Selected presets must match');

    for (let i = 0; i < open1.objects.length; i++) {
      const o1 = open1.objects[i];
      const o2 = open2.objects[i];
      assert.equal(o2.name, o1.name, `Object ${i} name must match`);
      assert.equal(o2.instances, o1.instances, `Object ${i} instance count must match`);

      // Compare transforms
      assert.equal(o2.instancesDetail.length, o1.instancesDetail.length);
      for (let j = 0; j < o1.instancesDetail.length; j++) {
        const inst1 = o1.instancesDetail[j];
        const inst2 = o2.instancesDetail[j];
        for (let k = 0; k < 3; k++) {
          assert.ok(
            Math.abs(inst1.offset[k] - inst2.offset[k]) < 1e-3,
            `Offset mismatch at obj ${i} inst ${j} axis ${k}`
          );
        }
      }
    }

    // Verify per-object config was preserved
    assert.ok(open2.objects[0].config, 'Per-object config must be present');
    assert.equal(open2.objects[0].config.extruder, '1');
  });

  test('loadModel with .3mf path loads geometry correctly', async () => {
    const res = await core.call('loadModel', { path: '/models/OrcaBadge.3mf' });
    assert.ok(res, 'loadModel must succeed on .3mf');
    assert.ok(Array.isArray(res.objects), 'result must have objects array');
    assert.equal(res.objects.length, 3, 'OrcaBadge.3mf geometry must load 3 objects');
  });

  test('loadModel with .obj still works unchanged', async () => {
    const res = await core.call('loadModel', { path: '/models/cube.obj' });
    assert.ok(res, 'loadModel must succeed on .obj');
    assert.equal(res.objects.length, 1, 'cube.obj must load 1 object');
    assert.equal(res.objects[0].name, 'cube.obj');
  });
  test('global project overrides, notes and embedded bed artwork survive 3MF import', async () => {
    await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System'] });
    const options = {
      notes: 'Project notes survive refresh', wall_loops: '7',
      bed_custom_texture: 'data:image/svg+xml;base64,PHN2Zy8+',
      bed_custom_model: 'data:application/octet-stream;base64,dGVzdA=='
    };
    await core.call('setOptions', { options });
    await core.call('saveProject', { path: '/out/overrides.3mf' });
    await core.call('setOptions', { options: { notes: '', wall_loops: '3', bed_custom_texture: '', bed_custom_model: '' } });
    await core.call('openProject', { path: '/out/overrides.3mf' });
    const config = await core.call('getConfig', {});
    for (const [key, value] of Object.entries(options)) assert.equal(config[key], value, key + ' must survive project import');
  });

  test('legacy single-part filament assignments survive 3MF import', async () => {
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System', 'Generic PLA @System']
    });
    await core.call('loadModel', { path: '/models/cube.obj' });
    const { objects } = await core.call('getObjectTree', {});
    await core.call('setVolumeExtruder', {
      objectId: objects[0].id, volumeId: objects[0].volumes[0].id, extruder: 2
    });
    await core.call('saveProject', { path: '/out/legacy-part-color.3mf' });
    // Recreate older web exports with the assignment on the sole part.
    const legacy = execFileSync('python3', ['-c', `
import io, sys, zipfile, xml.etree.ElementTree as ET
source = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
output = io.BytesIO()
with zipfile.ZipFile(output, 'w') as target:
    for item in source.infolist():
        data = source.read(item.filename)
        if item.filename == 'Metadata/model_settings.config':
            root = ET.fromstring(data)
            obj = root.find('object')
            assignment = obj.find("metadata[@key='extruder']")
            assert assignment is not None and assignment.get('value') == '2'
            obj.remove(assignment)
            obj.find('part').append(assignment)
            data = ET.tostring(root, encoding='utf-8')
        target.writestr(item, data)
sys.stdout.buffer.write(output.getvalue())
`], { input: core.readFile('/out/legacy-part-color.3mf') });
    core.writeFile('/out/legacy-part-color.3mf', legacy);
    await core.call('openProject', { path: '/out/legacy-part-color.3mf' });
    const restored = await core.call('getObjectTree', {});
    assert.equal(restored.objects[0].config.extruder, '2');
    assert.equal(restored.objects[0].volumes[0].extruder, 2);
  });

  test('openProject keeps the bed type stored in the project', async () => {
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System']
    });
    await core.call('loadModel', { path: '/models/cube.obj' });
    await core.call('setOptions', { options: { curr_bed_type: 'Engineering Plate' } });
    await core.call('saveProject', { path: '/out/bed-type.3mf' });
    await core.call('openProject', { path: '/out/bed-type.3mf' });
    assert.equal((await core.call('getConfig')).curr_bed_type, 'Engineering Plate');
  });

  test('a saved Bambu project slices the same in a session without the BBL profiles', async () => {
    await core.call('selectPresets', {
      printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C', filaments: ['Bambu PLA Basic @BBL X1C']
    });
    await core.call('loadModel', { path: '/models/cube.obj' });
    const [{ id: objectId, instances: [{ id: instanceId }] }] = await core.call('listObjects');
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [128, 128, 10] });
    await core.call('saveProject', { path: '/out/bambu.3mf' });
    const sliceSaved = async (engine) => {
      await engine.call('openProject', { path: '/out/bambu.3mf' });
      await engine.call('slice', { outPath: '/out/bambu.gcode', threads: 2 });
      return hashGcode(Buffer.from(engine.readFile('/out/bambu.gcode')));
    };

    const mod = await import(modulePath);
    const fresh = await createEngineCore({ moduleFactory: mod.createOrcaEngine || mod.default, threads: 2 });
    try {
      for (const file of ['resources.json', 'profiles/OrcaFilamentLibrary.json', 'profiles/Voron.json'])
        await fresh.addVendorBundle(JSON.parse(fs.readFileSync(path.join(bundleDir, file), 'utf8')));
      await fresh.call('init', { resourcesDir: '/resources', dataDir: '/data' });
      await fresh.call('loadVendors', {});
      fresh.writeFile('/out/bambu.3mf', core.readFile('/out/bambu.3mf'));
      assert.equal(await sliceSaved(fresh), await sliceSaved(core));
    } finally {
      fresh.dispose();
    }
  });

  test('loading a brand leaves the open project as it is', async () => {
    const settings = {
      filament_colour: '#000000;#FFFFFF', enable_prime_tower: '1', wipe_tower_x: '200', wipe_tower_y: '60',
      flush_volumes_matrix: '0,111,222,0', flush_multiplier: '0.75', curr_bed_type: 'Engineering Plate'
    };
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System', 'Generic PLA @System']
    });
    await core.call('loadModel', { path: '/models/cube.obj' });
    await core.call('addModel', { path: '/models/cube.obj' });
    await core.call('arrange', {});
    const [, second] = (await core.call('getObjectTree')).objects;
    await core.call('setVolumeExtruder', { objectId: second.id, volumeId: second.volumes[0].id, extruder: 2 });
    assert.deepEqual((await core.call('setOptions', { options: settings })).errors, []);
    await core.call('saveProject', { path: '/out/keep.3mf' });

    // The same project with a filament preset that only this file has.
    const archive = unzipSync(core.readFile('/out/keep.3mf'));
    const entry = 'Metadata/project_settings.config';
    const project = JSON.parse(strFromU8(archive[entry]));
    project.filament_settings_id[0] = 'My PLA';
    // No system preset behind it, so it stays a preset of its own.
    project.inherits_group = ['', '', '', ''];
    // The first half of the values are the first filament's variants.
    project.nozzle_temperature.fill('231', 0, project.nozzle_temperature.length / 2);

    const mod = await import(modulePath);
    const fresh = await createEngineCore({ moduleFactory: mod.createOrcaEngine || mod.default, threads: 2 });
    const addBundle = (file) => fresh.addVendorBundle(JSON.parse(fs.readFileSync(path.join(bundleDir, file), 'utf8')));
    const state = async () => {
      const objects = await fresh.call('listObjects');
      const config = await fresh.call('getConfig');
      await fresh.call('slice', { outPath: '/out/keep.gcode', threads: 2 });
      return { objects, config, gcode: hashGcode(Buffer.from(fresh.readFile('/out/keep.gcode'))) };
    };
    const brandOf = async (name) =>
      (await fresh.call('listPresets', { kind: 'printer', compatibleOnly: false })).find((p) => p.name === name)?.bundle;
    try {
      await addBundle('resources.json');
      await addBundle('profiles/OrcaFilamentLibrary.json');
      await fresh.call('init', { resourcesDir: '/resources', dataDir: '/data' });
      await fresh.call('loadVendors', {});

      // The project's own brand arrives after it, so all its presets come from the file.
      fresh.writeFile('/out/keep.3mf', core.readFile('/out/keep.3mf'));
      await fresh.call('openProject', { path: '/out/keep.3mf' });
      let before = await state();
      assert.equal(before.config.flush_multiplier, '0.75');
      assert.equal(before.config.wipe_tower_x, '200');
      await addBundle('profiles/Voron.json');
      await fresh.call('loadVendors', {});
      assert.deepEqual(await state(), before);
      assert.equal(await brandOf('Voron 2.4 300 0.4 nozzle'), 'Voron');

      // Another brand is looked at, with a preset of the file's own selected; then it is looked at again.
      fresh.writeFile('/out/own.3mf', zipSync({ ...archive, [entry]: strToU8(JSON.stringify(project)) }));
      await fresh.call('openProject', { path: '/out/own.3mf' });
      before = await state();
      assert.match(before.config.filament_settings_id, /My PLA/);
      assert.match(before.config.nozzle_temperature, /^231,/);
      await addBundle('profiles/BBL.json');
      for (let i = 0; i < 2; i++) {
        await fresh.call('loadVendors', {});
        assert.deepEqual(await state(), before);
        assert.equal(await brandOf('Bambu Lab X1 Carbon 0.4 nozzle'), 'BBL');
      }
    } finally {
      fresh.dispose();
    }
  });

  test('a loaded brand replaces the library filament it has its own of, also while that one is selected', async () => {
    const mod = await import(modulePath);
    const fresh = await createEngineCore({ moduleFactory: mod.createOrcaEngine || mod.default, threads: 2 });
    const addBundle = (file) => fresh.addVendorBundle(JSON.parse(fs.readFileSync(path.join(bundleDir, file), 'utf8')));
    try {
      for (const file of ['resources.json', 'profiles/OrcaFilamentLibrary.json', 'profiles/Voron.json']) await addBundle(file);
      await fresh.call('init', { resourcesDir: '/resources', dataDir: '/data' });
      await fresh.call('loadVendors', {});
      await fresh.call('selectPresets', {
        printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System']
      });
      await fresh.call('setOptions', { options: { nozzle_temperature: '231' } });
      await addBundle('profiles/BBL.json');
      await fresh.call('loadVendors', {});
      const { compatibleFilaments } = await fresh.call('getCompatiblePresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle' });
      assert.ok(compatibleFilaments.includes('Generic PLA'), 'the brand\'s own');
      assert.ok(!compatibleFilaments.includes('Generic PLA @System'), 'not the library one as well');
      assert.match((await fresh.call('getConfig')).nozzle_temperature, /^231/, 'the unsaved value stays');
    } finally {
      fresh.dispose();
    }
  });

  // A 20 mm cube twice, or once with a second part, saved and given other heights in the file.
  const freshCube = async () => {
    for (const o of await core.call('listObjects')) await core.call('deleteObject', { objectId: o.id });
    await core.call('addModel', { path: '/models/cube.obj' });
    const [cube] = await core.call('listObjects');
    await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [130, 130, 10] });
    return cube;
  };
  const withHeights = async (heights, autoDrop = 1) => {
    const path = '/out/heights.3mf';
    await core.call('saveProject', { path });
    const archive = unzipSync(core.readFile(path));
    const model = '3D/3dmodel.model', settings = 'Metadata/model_settings.config';
    let item = 0;
    archive[model] = strToU8(strFromU8(archive[model]).replace(/<item [^>]+>/g, line =>
      line.replace(/transform="([^"]+)"/, (_, transform) => {
        const cells = transform.trim().split(/\s+/);
        cells[11] = heights[item++];
        return `transform="${cells.join(' ')}"`;
      })));
    assert.equal(item, heights.length);
    archive[settings] = strToU8(strFromU8(archive[settings]).replace('auto_drop="1"', `auto_drop="${autoDrop}"`));
    core.writeFile(path, zipSync(archive));
    return path;
  };
  const heights = async () => (await core.call('listObjects'))[0].instances.map(i => Math.round(i.offset[2] * 100) / 100);
  const members = async () => (await core.call('listPlates')).flatMap(p => p.instances.map(i => i.instanceIndex));

  test('each instance is seated by its own height and a buried one stays down', async () => {
    const cube = await freshCube();
    await core.call('duplicateInstance', { objectId: cube.id, instanceId: cube.instances[0].id });
    for (const [given, opened, onPlates] of [
      [[10, -30], [10, -30], [0]], [[-30, 10], [-30, 10], [1]], [[30, 10], [10, 10], [0, 1]], [[10, 30], [10, 10], [0, 1]],
    ]) {
      const path = await withHeights(given);
      await core.call('openProject', { path });
      assert.deepEqual(await heights(), opened, `opened ${given}`);
      assert.deepEqual(await members(), onPlates, `on plates ${given}`);
      // An import drops everything onto the bed.
      await core.call('loadModel', { path });
      assert.deepEqual(await heights(), [10, 10], `imported ${given}`);
    }
    // Removing the other instance leaves the buried one alone.
    await core.call('openProject', { path: await withHeights([10, -30]) });
    const [object] = await core.call('listObjects');
    await core.call('deleteInstances', { instances: [{ objectId: object.id, instanceId: object.instances[0].id }] });
    assert.deepEqual(await heights(), [-30]);
    assert.deepEqual(await members(), []);
  });

  test('an edit that buries one instance seats it at once, not when another plate goes', async () => {
    const cube = await freshCube();
    const { instanceId } = await core.call('duplicateInstance', { objectId: cube.id, instanceId: cube.instances[0].id });
    await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [80, 90, 10], rotation: [Math.PI / 2, 0, 0] });
    await core.call('setInstanceTransform', { objectId: cube.id, instanceId, offset: [180, 90, 10] });
    const [volume] = (await core.call('getObjectTree')).objects[0].volumes;
    await core.call('setVolumeTransform', { objectId: cube.id, volumeId: volume.id, offset: [0, 0, -40] });
    assert.deepEqual(await members(), [0, 1]);
    assert.equal((await heights())[1], 50);
  });

  test('opening a project keeps the height of an object with several parts', async () => {
    const cube = await freshCube();
    await core.call('addVolume', { objectId: cube.id, type: 'part', shape: 'cube', size: [20, 20, 20], offset: [30, 0, 0] });
    await core.call('openProject', { path: await withHeights([40]) });
    assert.deepEqual(await heights(), [40]);
    // Jobs that leave it where it is do not drop it either.
    const [object] = await core.call('listObjects');
    await core.call('renameObject', { objectId: object.id, name: 'raised' });
    assert.deepEqual(await heights(), [40]);
    await core.call('openProject', { path: await withHeights([-30]) });
    assert.deepEqual(await heights(), [-9.95]);
  });

  test('moving an object with auto-drop switched off does not drop it', async () => {
    await freshCube();
    await core.call('openProject', { path: await withHeights([30], 0) });
    const [object] = await core.call('listObjects');
    await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [131, 130, 30] });
    assert.deepEqual(await heights(), [30]);
  });

  test('each instance prints at its own height', async () => {
    const cube = await freshCube();
    const first = cube.instances[0].id;
    const { instanceId: second } = await core.call('duplicateInstance', { objectId: cube.id, instanceId: first });
    const move = (instanceId, offset, extra) => core.call('setInstanceTransform', { objectId: cube.id, instanceId, offset, ...extra });
    const layers = async plateIndex => (await core.slice({ plateIndex, outPath: '/out/heights.gcode', threads: 1 })).layers;
    // Twice as high as the first one: next to it, then on a plate of its own.
    await move(first, [80, 130, 10]);
    await move(second, [180, 130, 10], { scale: [1, 1, 2] });
    assert.equal(await layers(0), 200, 'on one plate');
    if ((await core.call('listPlates')).length < 2) await core.call('addPlate');
    await move(second, [490, 130, 20]);
    assert.equal(await layers(0), 100);
    assert.equal(await layers(1), 200, 'on two plates');
    // A first instance wholly below the bed leaves the other one as tall as it is.
    await move(second, [490, 130, 10], { scale: [1, 1, 1] });
    await core.call('openProject', { path: await withHeights([-30, 10]) });
    assert.equal(await layers(1), 100, 'with the first one buried');
  });

});
