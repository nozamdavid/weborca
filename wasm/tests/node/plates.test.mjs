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

function parseGcodeBounds(gcodeText) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let layerCount = 0;
  for (const line of gcodeText.split('\n')) {
    if (line.includes(';LAYER_CHANGE')) layerCount++;
    if (!line.startsWith('G1 ')) continue;
    const xMatch = line.match(/X([0-9.]+)/);
    const yMatch = line.match(/Y([0-9.]+)/);
    const zMatch = line.match(/Z([0-9.]+)/);
    if (xMatch) {
      const v = parseFloat(xMatch[1]);
      if (v < minX) minX = v;
      if (v > maxX) maxX = v;
    }
    if (yMatch) {
      const v = parseFloat(yMatch[1]);
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    }
    if (zMatch) {
      const v = parseFloat(zMatch[1]);
      if (v < minZ) minZ = v;
      if (v > maxZ) maxZ = v;
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ, layerCount };
}

describe('Orca WASM Engine Multiple Plates Test Suite', () => {
  let core;

  before(async () => {
    fs.mkdirSync(scratchDir, { recursive: true });

    const resJsonPath = path.join(bundleDir, 'resources.json');
    const voronJsonPath = path.join(bundleDir, 'profiles', 'Voron.json');
    const orcaFilJsonPath = path.join(bundleDir, 'profiles', 'OrcaFilamentLibrary.json');
    const bblJsonPath = path.join(bundleDir, 'profiles', 'BBL.json');

    if (
      !fs.existsSync(resJsonPath) ||
      !fs.existsSync(voronJsonPath) ||
      !fs.existsSync(orcaFilJsonPath) ||
      !fs.existsSync(bblJsonPath)
    ) {
      const packScript = path.join(repoRoot, 'wasm', 'web', 'tools', 'pack_profiles.mjs');
      execFileSync(
        process.execPath,
        [packScript, repoRoot, bundleDir, 'Voron', 'OrcaFilamentLibrary', 'BBL'],
        { stdio: 'inherit' }
      );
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

    const cubeBytes = fs.readFileSync(path.join(repoRoot, 'tests', 'data', '20mm_cube.obj'));
    core.writeFile('/models/cube.obj', cubeBytes);
  });

  after(() => {
    if (core) {
      core.dispose();
    }
  });

  test('per-plate slicing preserves disabled instance printability and enabled-only G-code', async () => {
    await core.call('loadModel', { path: '/models/cube.obj' });
    await core.call('addModel', { path: '/models/cube.obj' });
    const objects = await core.call('listObjects');
    for (let i = 0; i < 2; ++i) await core.call('setInstanceTransform', {
      objectId: objects[i].id, instanceId: objects[i].instances[0].id, offset: [80 + i * 100, 80, 10]
    });
    await core.call('saveProject', { path: '/out/disabled.3mf' });
    const archive = unzipSync(core.readFile('/out/disabled.3mf'));
    const modelPath = '3D/3dmodel.model';
    let count = 0;
    archive[modelPath] = strToU8(strFromU8(archive[modelPath]).replace(/<item\b[^>]*>/g,
      item => ++count === 2 ? item.replace(/printable="1"/, 'printable="0"') : item));
    assert.equal(count, 2);
    core.writeFile('/out/disabled.3mf', zipSync(archive));
    await core.call('openProject', { path: '/out/disabled.3mf' });
    const enabledOnly = await core.slice({ outPath: '/out/enabled-only.gcode', threads: 1 });
    const plate = await core.slice({ plateIndex: 0, outPath: '/out/disabled-plate.gcode', threads: 1 });
    const expected = path.join(scratchDir, 'enabled-only.gcode');
    const actual = path.join(scratchDir, 'disabled-plate.gcode');
    fs.writeFileSync(expected, enabledOnly.gcode);
    fs.writeFileSync(actual, plate.gcode);
    execFileSync('bash', [path.join(repoRoot, 'wasm/spike/compare_gcode.sh'), expected, actual], { stdio: 'inherit' });
    const controller = new AbortController();
    await assert.rejects(core.slice({ plateIndex: 0, outPath: '/out/disabled-canceled.gcode', threads: 1,
      signal: controller.signal, onProgress: () => controller.abort()
    }), error => error.name === 'AbortError');
    await core.call('saveProject', { path: '/out/after-disabled-slice.3mf' });
    const after = strFromU8(unzipSync(core.readFile('/out/after-disabled-slice.3mf'))[modelPath]);
    assert.deepEqual(after.match(/<item\b[^>]*>/g).map(item => item.match(/printable="(\d)"/)[1]), ['1', '0']);
  });

  test('listPlates returns initial plate 1 with origin at (0, 0, 0)', async () => {
    const plates = await core.call('listPlates', {});
    assert.ok(Array.isArray(plates), 'listPlates must return an array');
    assert.ok(plates.length >= 1, 'must have at least one plate');
    assert.equal(plates[0].index, 0);
    assert.deepEqual(plates[0].origin, [0, 0, 0]);
  });

  test('addPlate adds a second plate with desktop grid layout origin', async () => {
    const plates = await core.call('addPlate', { name: 'Plate 2' });
    assert.ok(Array.isArray(plates));
    assert.equal(plates.length, 2, 'should have 2 plates now');
    assert.equal(plates[1].index, 1);
    assert.equal(plates[1].name, 'Plate 2');

    // On Voron 300 (width=300, depth=300, stride_x = 300 * 1.2 = 360)
    // 2 plates => cols = 2, row = 0, col = 1 => origin = [360, 0, 0]
    assert.equal(plates[1].origin[0], 360);
    assert.equal(plates[1].origin[1], 0);
    assert.equal(plates[1].origin[2], 0);
  });

  test('moving instance onto plate 2 assigns instance to plate 2 by position', async () => {
    // Load a single cube
    await core.call('loadModel', { path: '/models/cube.obj' });
    const objects = await core.call('listObjects', {});
    const objId = objects[0].id;
    const inst1Id = objects[0].instances[0].id;

    // Duplicate instance
    const dupRes = await core.call('duplicateInstance', { objectId: objId, instanceId: inst1Id });
    const inst2Id = dupRes.instanceId;

    // Move instance 2 to plate 2's bed center (plate 2 origin is [360, 0, 0], bed center is [150, 150])
    // So world offset = [360 + 150, 150, 10]
    await core.call('setInstanceTransform', {
      objectId: objId,
      instanceId: inst2Id,
      offset: [510.0, 150.0, 10.0]
    });

    const plates = await core.call('listPlates', {});
    assert.equal(plates.length, 2);

    // Plate 0 should contain instance 1, Plate 1 should contain instance 2
    const plate0Insts = plates[0].instances.map((i) => i.instanceId);
    const plate1Insts = plates[1].instances.map((i) => i.instanceId);

    assert.ok(plate0Insts.includes(inst1Id), 'Plate 0 must contain instance 1');
    assert.ok(!plate0Insts.includes(inst2Id), 'Plate 0 must not contain instance 2');
    assert.ok(plate1Insts.includes(inst2Id), 'Plate 1 must contain instance 2');
  });

  test('current-plate arrange preserves other plates and locked orientation', async () => {
    const objects = await core.call('listObjects', {});
    const objectId = objects[0].id;
    const [first, second] = objects[0].instances;
    await core.call('setInstanceTransform', {
      objectId, instanceId: first.id, rotation: [0, 0, 0.37]
    });
    const before = (await core.call('listObjects', {}))[0].instances;
    await core.call('arrange', {
      useBed: true, plateIndex: 0, allowRotations: true,
      lockedOrientations: [first.id], spacing: 6
    });
    const after = (await core.call('listObjects', {}))[0].instances;
    assert.deepEqual(after.find(i => i.id === second.id), before.find(i => i.id === second.id),
      'other plate instance must retain every transform');
    const oldRotation = before.find(i => i.id === first.id).rotation;
    after.find(i => i.id === first.id).rotation.forEach((angle, axis) => {
      assert.ok(Math.abs(angle - oldRotation[axis]) < 1e-12, 'locked instance must retain orientation');
    });
    const plates = await core.call('listPlates', {});
    assert.ok(plates[0].instances.some(i => i.instanceId === first.id));
    assert.ok(plates[1].instances.some(i => i.instanceId === second.id));
  });

  test('slice plateIndex 1 slices only plate 2 instances in bed coordinates', async () => {
    const sliceRes = await core.call('slice', {
      outPath: '/out/plate2.gcode',
      plateIndex: 1,
      threads: 4
    });

    assert.ok(sliceRes, 'slice must return a result');
    assert.ok(sliceRes.layers > 0, 'plate 2 slice must produce layers');
    assert.ok(sliceRes.gcodeBytes > 0, 'plate 2 slice must produce gcode');

    const gcodeBytes = core.readFile('/out/plate2.gcode');
    const gcodeText = new TextDecoder().decode(gcodeBytes);
    const bounds = parseGcodeBounds(gcodeText);

    // Cube (20mm, corner at 0) was placed at world [510, 150]. With plate origin [360, 0],
    // in G-code (bed coordinates) X is shifted back to ~[150, 170] mm, NOT [510, 530] mm!
    assert.ok(bounds.minX >= 148 && bounds.minX <= 153, `minX should be ~150, was ${bounds.minX}`);
    assert.ok(bounds.maxX >= 167 && bounds.maxX <= 172, `maxX should be ~170, was ${bounds.maxX}`);
    assert.ok(bounds.minY >= 148 && bounds.minY <= 153, `minY should be ~150, was ${bounds.minY}`);
    assert.ok(bounds.maxY >= 167 && bounds.maxY <= 172, `maxY should be ~170, was ${bounds.maxY}`);
  });

  test('setPlateConfig sets per-plate overrides', async () => {
    await core.call('setPlateConfig', {
      plateIndex: 1,
      config: {
        curr_bed_type: 'Textured PEI Plate',
        spiral_mode: '1'
      }
    });

    const plates = await core.call('listPlates', {});
    assert.equal(plates[1].config.curr_bed_type, 'Textured PEI Plate');
    assert.equal(plates[1].config.spiral_mode, '1');
  });

  test('deletePlate removes plate and handles instances', async () => {
    // Delete plate 1
    const plates = await core.call('deletePlate', {
      plateIndex: 1,
      deleteObjects: false
    });

    assert.equal(plates.length, 1, 'should have 1 plate remaining');
    assert.equal(plates[0].index, 0);

    // Cannot delete the only remaining plate
    await assert.rejects(
      async () => {
        await core.call('deletePlate', { plateIndex: 0 });
      },
      /Cannot delete the only plate/
    );
  });

  test('openProject and saveProject round-trip multiple plates', async () => {
    // Add plate 2 again with custom config
    await core.call('addPlate', {
      name: 'Plate 2 BBL',
      config: { curr_bed_type: 'Textured PEI Plate' }
    });

    const objects = await core.call('listObjects', {});
    const objId = objects[0].id;
    const inst1Id = objects[0].instances[0].id;
    const inst2Id = objects[0].instances[1].id;

    // Place instance 1 on Plate 1 (origin [0, 0, 0]), instance 2 on Plate 2 (origin [360, 0, 0])
    await core.call('setInstanceTransform', {
      objectId: objId,
      instanceId: inst2Id,
      offset: [510.0, 150.0, 10.0]
    });

    const platesBefore = await core.call('listPlates', {});
    assert.equal(platesBefore.length, 2);
    assert.equal(platesBefore[0].instances.length, 1, 'Plate 0 must have exactly 1 instance before save');
    assert.equal(platesBefore[1].instances.length, 1, 'Plate 1 must have exactly 1 instance before save');
    assert.equal(platesBefore[0].instances[0].instanceId, inst1Id);
    assert.equal(platesBefore[1].instances[0].instanceId, inst2Id);

    // Save project
    await core.call('saveProject', { path: '/out/multi_plates.3mf' });

    // Open project
    const opened = await core.call('openProject', { path: '/out/multi_plates.3mf' });
    assert.ok(opened.plates, 'openProject must return plates');
    assert.equal(opened.plates.length, 2, 'openProject must restore 2 plates');
    assert.equal(opened.plates[0].index, 0);
    assert.equal(opened.plates[1].index, 1);
    assert.equal(opened.plates[1].name, 'Plate 2 BBL');
    assert.equal(opened.plates[1].config.curr_bed_type, 'Textured PEI Plate');
    assert.equal(opened.plates[0].instances.length, 1, 'openProject must restore exactly 1 instance on Plate 0');
    assert.equal(opened.plates[1].instances.length, 1, 'openProject must restore exactly 1 instance on Plate 1');

    // Confirm spatial assignment survives after openProject
    const platesAfter = await core.call('listPlates', {});
    assert.equal(platesAfter.length, 2);
    assert.equal(platesAfter[0].instances.length, 1);
    assert.equal(platesAfter[1].instances.length, 1);
    assert.equal(platesAfter[0].instances[0].instanceIndex, 0);
    assert.equal(platesAfter[1].instances[0].instanceIndex, 1);
    assert.equal(platesAfter[1].config.curr_bed_type, 'Textured PEI Plate');
  });

  test('default invalid BBL tower coordinates auto-place inside printable region and slice successfully', async () => {
    await core.call('selectPresets', {
      printer: 'Bambu Lab X1 Carbon 0.4 nozzle',
      process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C', 'Bambu PLA Matte @BBL X1C']
    });

    const badgePath = path.join(repoRoot, 'resources', 'handy_models', 'OrcaBadge.3mf');
    const badgeBytes = fs.readFileSync(badgePath);
    await core.loadModel('OrcaBadge.3mf', badgeBytes);
    await core.call('arrange', {});

    const sliceRes = await core.call('slice', {
      outPath: '/out/bbl_autotower.gcode',
      threads: 4
    });

    assert.ok(sliceRes, 'slice must return a result');
    assert.ok(sliceRes.layers > 0, 'must produce layers');
    assert.ok(sliceRes.gcodeBytes > 0, 'must produce gcode');

    const gcodeBytes = core.readFile('/out/bbl_autotower.gcode');
    const gcodeText = new TextDecoder().decode(gcodeBytes);

    const matchX = gcodeText.match(/;\s*wipe_tower_x\s*=\s*([0-9.]+)/);
    const matchY = gcodeText.match(/;\s*wipe_tower_y\s*=\s*([0-9.]+)/);
    assert.ok(matchX, 'gcode must include wipe_tower_x');
    assert.ok(matchY, 'gcode must include wipe_tower_y');

    const towerX = parseFloat(matchX[1]);
    const towerY = parseFloat(matchY[1]);

    assert.ok(towerX > 15.0, `tower X (${towerX}) must be adjusted away from invalid preset boundary (15)`);
    assert.ok(towerX < 250.0, `tower X (${towerX}) must lie within printable bed width`);
    assert.ok(towerY > 28.0, `tower Y (${towerY}) must clear exclusion area`);
    assert.ok(towerY < 220.0, `tower Y (${towerY}) must be adjusted away from bed margin boundary (220)`);
  });

  test('genuine two-tool BBL slice with default tower placement extrudes both filaments and wipe tower', async () => {
    await core.call('selectPresets', {
      printer: 'Bambu Lab X1 Carbon 0.4 nozzle',
      process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C', 'Bambu PLA Matte @BBL X1C']
    });

    const badgePath = path.join(repoRoot, 'resources', 'handy_models', 'OrcaBadge.3mf');
    const badgeBytes = fs.readFileSync(badgePath);
    await core.loadModel('OrcaBadge.3mf', badgeBytes);

    // OrcaBadge volumes default to extruders 1, 3, 4. Reassign volumes with extruders outside
    // the configured two-filament preset range to extruder 2 so that both extruder 1 and 2
    // are actively used by the model geometry.
    const tree = await core.call('getObjectTree', {});
    for (const obj of tree.objects) {
      for (const vol of obj.volumes) {
        if (vol.extruder !== 1 && vol.extruder !== 2) {
          await core.call('setVolumeExtruder', { objectId: obj.id, volumeId: vol.id, extruder: 2 });
        }
      }
    }

    await core.call('arrange', {});

    const sliceRes = await core.call('slice', {
      outPath: '/out/bbl_two_tool.gcode',
      threads: 4
    });

    assert.ok(sliceRes, 'slice must return a result');
    assert.ok(sliceRes.layers > 0, 'must produce layers');

    const gcodeBytes = core.readFile('/out/bbl_two_tool.gcode');
    const gcodeText = new TextDecoder().decode(gcodeBytes);

    const t0Matches = (gcodeText.match(/^T0/gm) || []).length;
    const t1Matches = (gcodeText.match(/^T1/gm) || []).length;
    assert.ok(t0Matches > 0, 'must emit T0 commands');
    assert.ok(t1Matches > 0, 'must emit T1 commands');

    const hasTower = gcodeText.includes('; Wipe tower') || gcodeText.includes('; WIPE_TOWER') || gcodeText.includes('CP TOOLCHANGE WIPE');
    assert.ok(hasTower, 'must contain wipe tower extrusion moves');
  });
  test('flush matrix changes physical purge extrusion in a two-tool slice', async () => {
    await core.call('setOptions', { options: { flush_volumes_matrix: '0,60,60,0' } });
    const low = await core.call('slice', { outPath: '/out/flush_low.gcode', threads: 4 });
    await core.call('setOptions', { options: { flush_volumes_matrix: '0,600,600,0' } });
    const high = await core.call('slice', { outPath: '/out/flush_high.gcode', threads: 4 });
    assert.ok(high.filamentMm > low.filamentMm, 'larger purge matrix must increase extruded filament');
    const commands = path => new TextDecoder().decode(core.readFile(path)).split('\n').filter(line => /^[GMT]\d/.test(line)).join('\n');
    assert.notEqual(commands('/out/flush_low.gcode'), commands('/out/flush_high.gcode'),
      'machine commands must change, not just the config footer');
  });

  test('wipe tower preview honors per-plate prime tower overrides', async () => {
    await core.call('listPlates', {});
    const enabled = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    assert.equal(enabled.enabled, true);
    assert.ok(enabled.width > 0 && enabled.depth > 0 && enabled.height > 0);
    await core.call('setPlateConfig', { plateIndex: 0, config: { enable_prime_tower: '0' } });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, false);
  });

  test('duplicate plate copies only its instances and settings across a grid-column change', async () => {
    await core.call('loadModel', { path: '/models/cube.obj' });
    let plates = await core.call('listPlates');
    while (plates.length < 4) plates = await core.call('addPlate');
    const source = plates[2];
    const object = (await core.call('listObjects'))[0];
    await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [source.origin[0] + 100, source.origin[1] + 120, 10] });
    await core.call('duplicateInstance', { objectId: object.id, instanceId: object.instances[0].id });
    const instances = (await core.call('listObjects'))[0].instances;
    const other = plates[0];
    await core.call('setInstanceTransform', { objectId: object.id, instanceId: instances[1].id, offset: [other.origin[0] + 100, other.origin[1] + 120, 10] });
    await core.call('setPlateConfig', { plateIndex: 2, name: 'Source', config: { enable_prime_tower: '0' } });
    const before = await core.call('listPlates');
    const count = before.length;
    const result = await core.call('duplicatePlate', { plateIndex: 2 });
    assert.equal(result.length, count + 1);
    const target = result.at(-1);
    assert.equal(target.name, 'Source (copy)');
    assert.equal(target.config.enable_prime_tower, '0');
    assert.equal(target.instances.length, 1);
    assert.equal(result[2].instances.length, 1);
    assert.equal(result[0].instances.length, 1);
    const copied = (await core.call('listObjects')).find(o => o.id === target.instances[0].objectId);
    assert.notEqual(copied.id, object.id);
    assert.equal(copied.instances.length, 1);
    assert.equal(copied.instances[0].offset[0] - target.origin[0], 100);
    assert.equal(copied.instances[0].offset[1] - target.origin[1], 120);
  });

  test('wipe tower preview requires multiple used filaments on the active plate', async () => {
    await core.call('selectPresets', {
      printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C', 'Bambu PLA Matte @BBL X1C']
    });
    await core.call('setOptions', { options: { enable_prime_tower: '1' } });
    for (const object of await core.call('listObjects')) await core.call('deleteObject', { objectId: object.id });
    await core.call('listPlates');
    await core.call('setPlateConfig', { plateIndex: 0, config: { enable_prime_tower: '1' } });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, false, 'empty plate');
    await core.call('loadModel', { path: '/models/cube.obj' });
    const object = (await core.call('listObjects'))[0];
    await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [100, 100, 10] });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, false, 'single material despite two configured slots');
    const part = await core.call('addVolume', { objectId: object.id, type: 'part', shape: 'cube', size: [10, 10, 10] });
    await core.call('setVolumeExtruder', { objectId: object.id, volumeId: part.volumeId, extruder: 2 });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, true, 'two-material model');
    let plates = await core.call('listPlates');
    if (plates.length < 2) plates = await core.call('addPlate');
    const origin = plates[1].origin;
    await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [origin[0] + 100, origin[1] + 100, 10] });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, false, 'multicolor model on another plate');
    await core.call('setPlateConfig', { plateIndex: 1, config: { enable_prime_tower: '1' } });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 1 })).enabled, true);
    await core.call('setPlateConfig', { plateIndex: 1, config: { enable_prime_tower: '0' } });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 1 })).enabled, false, 'disabled tower');
  });

  test('deletePlate parks its objects off the plates and renumbers per-plate data', async () => {
    let plates = await core.call('listPlates');
    while (plates.length > 1) plates = await core.call('deletePlate', { plateIndex: plates.length - 1, deleteObjects: true });
    await core.call('loadModel', { path: '/models/cube.obj' });
    await core.call('addPlate');
    plates = await core.call('addPlate');
    const [{ id: objectId, instances: [first] }] = await core.call('listObjects');
    const ids = [first.id];
    for (let i = 1; i < 3; i++) ids.push((await core.call('duplicateInstance', { objectId, instanceId: first.id })).instanceId);
    for (const [i, instanceId] of ids.entries()) {
      await core.call('setInstanceTransform', { objectId, instanceId, offset: [plates[i].origin[0] + 100, plates[i].origin[1] + 100, 10] });
      await core.call('setLayerEvents', { plateIndex: i, events: [{ printZ: i + 1, type: 'pause' }] });
    }
    await core.call('setOptions', { options: { wipe_tower_x: '50,60,70' } });

    plates = await core.call('deletePlate', { plateIndex: 1, deleteObjects: false });

    const eventZ = async plateIndex => (await core.call('getLayerEvents', { plateIndex })).events.map(event => event.printZ);
    assert.deepEqual([await eventZ(0), await eventZ(1), await eventZ(2)], [[1], [3], []]);
    assert.equal((await core.call('getConfig')).wipe_tower_x, '50,70');

    const instances = (await core.call('listObjects'))[0].instances;
    const onPlate = ({ offset }, plate) => offset[0] >= plate.origin[0] && offset[0] <= plate.origin[0] + 256 &&
      offset[1] >= plate.origin[1] && offset[1] <= plate.origin[1] + 256;
    const parked = instances.find(instance => instance.id === ids[1]);
    assert.ok(plates.every(plate => !onPlate(parked, plate)), `deleted plate's object is off every plate: ${parked.offset}`);
    for (const [index, id] of [[0, ids[0]], [1, ids[2]]]) {
      const { offset } = instances.find(instance => instance.id === id);
      assert.deepEqual([offset[0] - plates[index].origin[0], offset[1] - plates[index].origin[1]], [100, 100]);
    }
  });

  test('deleting a plate leaves the other towers where they were', async () => {
    let plates = await core.call('listPlates');
    while (plates.length < 3) plates = await core.call('addPlate');
    while (plates.length > 3) plates = await core.call('deletePlate', { plateIndex: plates.length - 1, deleteObjects: true });
    // The third plate has no position of its own and prints its tower where the first one does.
    await core.call('setOptions', { options: { wipe_tower_x: '110,200', wipe_tower_y: '113,160' } });
    await core.call('deletePlate', { plateIndex: 0, deleteObjects: true });
    const config = await core.call('getConfig');
    assert.deepEqual([config.wipe_tower_x, config.wipe_tower_y], ['200,110', '160,113']);
  });

  // Empties the project down to one plate holding one cube at (100, 100).
  async function oneCube() {
    let plates = await core.call('listPlates');
    while (plates.length > 1) plates = await core.call('deletePlate', { plateIndex: plates.length - 1, deleteObjects: true });
    await core.call('loadModel', { path: '/models/cube.obj' });
    const [{ id: objectId, instances: [{ id }] }] = await core.call('listObjects');
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [100, 100, 10] });
    return { objectId, id };
  }

  async function cubeOn(objectId, sourceId, plate, x = 100, y = 100) {
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: sourceId });
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [plate.origin[0] + x, plate.origin[1] + y, 10] });
  }

  const members = async () => (await core.call('listPlates')).map(plate => plate.instances.length);

  test('an object off every plate stays off every plate', async () => {
    const { objectId, id } = await oneCube();
    await cubeOn(objectId, id, (await core.call('addPlate'))[1]);
    await core.call('deletePlate', { plateIndex: 1 });
    assert.deepEqual(await members(), [1]);
    await core.call('addPlate');
    assert.deepEqual(await members(), [1, 0]);
    await core.call('duplicatePlate', { plateIndex: 0 });
    assert.deepEqual(await members(), [1, 0, 1]);
    await core.call('saveProject', { path: '/out/parked.3mf' });
    await core.call('openProject', { path: '/out/parked.3mf' });
    assert.deepEqual(await members(), [1, 0, 1]);
    assert.equal((await core.call('listObjects')).reduce((count, object) => count + object.instances.length, 0), 3);
  });

  test('deleting a plate with its objects keeps the others on their plates', async () => {
    const { objectId, id } = await oneCube();
    await core.call('addPlate');
    for (const plate of (await core.call('addPlate')).slice(1)) await cubeOn(objectId, id, plate);
    const plates = await core.call('deletePlate', { plateIndex: 0, deleteObjects: true });
    assert.deepEqual(plates.map(plate => plate.instances.length), [1, 1]);
    const [{ instances }] = await core.call('listObjects');
    for (const plate of plates) {
      const { offset } = instances.find(instance => instance.id === plate.instances[0].instanceId);
      assert.deepEqual([Math.round(offset[0] - plate.origin[0]), Math.round(offset[1] - plate.origin[1])], [100, 100]);
    }
  });

  test('a bed centred on the origin keeps each instance on its own plate', async () => {
    const { printable_area } = await core.call('getConfig');
    await core.call('setOptions', { options: { printable_area: '-150x-150,150x-150,150x150,-150x150' } });
    const { objectId, id } = await oneCube();
    await cubeOn(objectId, id, (await core.call('addPlate'))[1], -100, 0);
    assert.deepEqual(await members(), [1, 1]);
    await core.call('setOptions', { options: { printable_area } });
  });

  test('a smooth timelapse prints a tower with one filament, and preview, copies and slicing see it', async () => {
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1', timelapse_type: '1', prime_tower_width: '20',
      prime_tower_brim_width: '0', wipe_tower_x: '110', wipe_tower_y: '113', wipe_tower_rotation_angle: '0' } });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [120, 100, 10] });
    const tower = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    assert.equal(tower.enabled, true);
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    const [x, y] = (await core.call('listObjects'))[0].instances.find(i => i.id === instanceId).offset;
    assert.ok(x + 10 <= tower.x || x - 10 >= tower.x + tower.width || y + 10 <= tower.y || y - 10 >= tower.y + tower.depth,
      `copy at ${x},${y} stands on the tower`);
    // Off the bed, the tower is brought back before slicing, as the preview shows it.
    await core.call('setOptions', { options: { wipe_tower_x: '300' } });
    const moved = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    await core.call('slice', { plateIndex: 0, outPath: '/out/smooth.gcode', threads: 2 });
    const [, sliced] = /^; wipe_tower_x = ([\d.]+)/m.exec(new TextDecoder().decode(core.readFile('/out/smooth.gcode')));
    assert.equal(Number(sliced), Math.round(moved.x * 1000) / 1000);
  });

  test('a taller copy on another plate leaves the prime tower of this plate where it stands', async () => {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1', timelapse_type: '1', prime_tower_width: '20',
      prime_tower_brim_width: '0', wipe_tower_x: '205', wipe_tower_y: '248', wipe_tower_rotation_angle: '0' } });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [215, 211, 10] });
    const alone = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    const second = (await core.call('addPlate'))[1];
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [second.origin[0] + 130, second.origin[1] + 130, 60], scale: [1, 1, 6] });
    assert.deepEqual(await core.call('getWipeTowerPreview', { plateIndex: 0 }), alone);
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 1 })).height, 120);
  });

  test('the preview shows a tower for a second filament that a feature or a height range prints', async () => {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C', 'Bambu PLA Matte @BBL X1C'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1' } });
    const { objectId } = await oneCube();
    const enabled = async () => (await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled;
    assert.equal(await enabled(), false);
    for (const key of ['outer_wall_filament_id', 'sparse_infill_filament_id', 'top_surface_filament_id', 'support_filament']) {
      await core.call('setOptions', { options: { [key]: '2', enable_support: key === 'support_filament' ? '1' : '0' } });
      assert.equal(await enabled(), true, key);
      await core.call('setOptions', { options: { [key]: '0', enable_support: '0' } });
      assert.equal(await enabled(), false, `${key} back to the object's filament`);
    }
    await core.call('setLayerRanges', { objectId, ranges: [{ minZ: 3, maxZ: 7, config: { extruder: '2' } }] });
    assert.equal(await enabled(), true, 'height range');
  });

  test('a smooth timelapse with one filament slices again and again on a single extruder printer', async () => {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1', timelapse_type: '1' } });
    for (let n = 0; n < 8; n++) {
      const { objectId, id } = await oneCube();
      await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [110 + n, 130, 10] });
      assert.equal((await core.slice({ plateIndex: 0, outPath: '/out/timelapse.gcode', threads: 2 })).layers, 100);
    }
  });

  test('a slice without a plate index does not read the plates of an earlier model', async () => {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1' } });
    const { objectId } = await oneCube();
    for (let n = 0; n < 30; n++) await core.call('cloneObject', { objectId });
    await core.call('arrange', {});
    await core.call('listPlates'); // the plate now lists all of them
    await core.call('loadModel', { path: '/models/cube.obj' });
    assert.equal((await core.slice({ outPath: '/out/stale.gcode', threads: 2 })).layers, 100);
  });

  async function twoFilaments(options, more = []) {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C', 'Bambu PLA Matte @BBL X1C', ...more] });
    await core.call('setOptions', { options: { enable_prime_tower: '1', prime_tower_width: '25', prime_tower_brim_width: '2',
      wipe_tower_wall_type: 'rectangle', wipe_tower_x: '35', wipe_tower_y: '100', curr_bed_type: 'Textured PEI Plate',
      brim_type: 'no_brim', ...options } });
  }
  const offTower = (tower, [x, y], half) =>
    x + half <= tower.x || x - half >= tower.x + tower.width || y + half <= tower.y || y - half >= tower.y + tower.depth;

  test('overlapping modifiers show the tower they need, and a copy stays off it', async () => {
    await twoFilaments({ sparse_infill_density: '0%' });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [42, 84, 6], scale: 0.6 });
    // The second modifier prints infill with filament 2 only where the first one gives it infill to print.
    for (const [x, options] of [[8, { sparse_infill_density: '35%' }], [13, { sparse_infill_filament_id: '2' }]]) {
      const { volumeId } = await core.call('addVolume', { objectId, type: 'modifier', shape: 'cube', size: [18, 24, 24], offset: [x, 10, 10] });
      await core.call('setObjectConfig', { objectId, volumeId, options });
    }
    const tower = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    assert.equal(tower.enabled, true);
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    const { offset } = (await core.call('listObjects'))[0].instances.find(instance => instance.id === instanceId);
    assert.ok(offTower(tower, offset, 6), `copy at ${offset} stands on the tower`);
  });

  test('printing by object, preview and print agree that copies of one object get no tower', async () => {
    await twoFilaments({ outer_wall_filament_id: '2', print_sequence: 'by object' });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 130, 6], scale: 0.6 });
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    for (const scale of [0.6, 0.7]) {
      await core.call('setInstanceTransform', { objectId, instanceId, offset: [188, 130, 10 * scale], scale });
      assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, false, `copy at ${scale}`);
      await core.call('slice', { plateIndex: 0, outPath: '/out/sequential.gcode', threads: 2 });
      assert.match(new TextDecoder().decode(core.readFile('/out/sequential.gcode')), /^; enable_prime_tower = 0/m, `copy at ${scale}`);
    }
    await core.call('setOptions', { options: { print_sequence: 'by layer' } });
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, true);
  });

  async function previewShowsWhatPrints(name) {
    const { enabled } = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    await core.call('slice', { plateIndex: 0, outPath: '/out/agree.gcode', threads: 2 });
    assert.match(new TextDecoder().decode(core.readFile('/out/agree.gcode')), /^; FEATURE: Prime tower/m, `${name}: printed`);
    assert.equal(enabled, true, `${name}: previewed`);
  }

  test('the preview measures a copy with the shrinkage compensation it prints with', async () => {
    await twoFilaments({ filament_shrinkage_compensation_z: '98%,98%' });
    const { objectId, id } = await oneCube();
    await core.call('setLayerRanges', { objectId, ranges: [{ minZ: 12.1, maxZ: 15, config: { outer_wall_filament_id: '2' } }] });
    // 12 mm tall, and 12.24 mm as sliced, so the range reaches it.
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 130, 6], scale: 0.6 });
    await previewShowsWhatPrints('a height range just above the copy');
  });

  test('the preview sees a filament that only the taller copy of a part reaches', async () => {
    await twoFilaments({});
    const { objectId, id } = await oneCube();
    await core.call('setLayerRanges', { objectId, ranges: [{ minZ: 14, maxZ: 18, config: { outer_wall_filament_id: '2' } }] });
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 130, 6], scale: 0.6 });
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [188, 130, 10], scale: 1 });
    // The preview alone: a tower is refused at the slice for copies of different height under height ranges.
    assert.equal((await core.call('getWipeTowerPreview', { plateIndex: 0 })).enabled, true);
  });

  // One part of two boxes above each other, 0 to 3 and 9 to 20 mm high.
  function gappedPart() {
    const cube = fs.readFileSync(path.join(repoRoot, 'tests/data/20mm_cube.obj'), 'utf8').trim().split('\n');
    const box = (bottom, top, first) => cube.map((line) => {
      const [kind, ...values] = line.trim().split(/\s+/);
      if (kind === 'v') return `v ${values[0]} ${values[1]} ${Number(values[2]) ? top : bottom}`;
      return kind === 'f' ? `f ${values.map((index) => Number(index) + first).join(' ')}` : '';
    }).join('\n');
    return strToU8(`${box(0, 3, 0)}\n${box(9, 20, 8)}\n`);
  }

  for (const [order, mirrored] of [['first', 0], ['second', 1]]) {
    test(`the preview sees a filament that only the ${order} copy, mirrored in Z, of a part reaches`, async () => {
      await twoFilaments({});
      await oneCube();
      core.writeFile('/models/gapped.obj', gappedPart());
      await core.call('loadModel', { path: '/models/gapped.obj' });
      const [{ id: objectId, instances: [{ id }] }] = await core.call('listObjects');
      // Turned over, the part has material where it has its gap the right way up.
      await core.call('setLayerRanges', { objectId, ranges: [{ minZ: 3, maxZ: 4, config: { outer_wall_filament_id: '2' } }] });
      const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
      const copies = [id, instanceId];
      for (const [index, x] of [105, 188].entries())
        await core.call('setInstanceTransform', { objectId, instanceId: copies[index], offset: [x, 130, 0], scale: 0.6 });
      await core.call('mirrorInstance', { objectId, instanceId: copies[mirrored], axis: 2 });
      await previewShowsWhatPrints(`the ${order} copy mirrored`);
    });
  }

  test('a repeated or edited slice compensates shrinkage as a first slice does', async () => {
    // The tower's filament shrinks unlike the others, so the copy is compensated only when no tower is asked for.
    const load = async (outerWall) => {
      await twoFilaments({ wipe_tower_filament: '3', filament_shrinkage_compensation_z: '98%,98%,100%',
        outer_wall_filament_id: outerWall }, ['Bambu PLA Basic @BBL X1C']);
      const { objectId, id } = await oneCube();
      await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 130, 6], scale: 0.6 });
      return objectId;
    };
    const slice = async () => {
      const { layers, filamentMm } = await core.call('slice', { plateIndex: 0, outPath: '/out/repeat.gcode', threads: 2 });
      return { layers, filamentMm };
    };
    await load('2');
    const fresh = await slice();
    assert.deepEqual(await slice(), fresh, 'sliced again');

    await load('1');
    await slice();
    await core.call('setOptions', { options: { outer_wall_filament_id: '2' } });
    assert.deepEqual(await slice(), fresh, 'sliced after an edit');

    // Compensated, the copy would reach this range, and the second filament would call for a tower.
    const objectId = await load('1');
    await core.call('setLayerRanges', { objectId, ranges: [{ minZ: 12.1, maxZ: 15, config: { outer_wall_filament_id: '2' } }] });
    const first = await slice();
    for (const again of [2, 3]) assert.deepEqual(await slice(), first, `slice ${again} with a range above the copy`);
  });

  test('the preview leaves out the copies the slice leaves out', async () => {
    // By object, a tower prints for one copy only.
    await twoFilaments({ outer_wall_filament_id: '2', print_sequence: 'by object' });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 130, 6], scale: 0.6 });
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    // Turned by 45 degrees at the bed's corner, the box around the copy reaches the bed and the copy does not.
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [-6, -14.5, 6], rotation: [0, 0, Math.PI / 4], scale: 0.6 });
    await previewShowsWhatPrints('a copy beside the corner');
  });

  test('a copy off the plate does not move the tower of the slice from where the preview shows it', async () => {
    await twoFilaments({ outer_wall_filament_id: '2', print_sequence: 'by object', wipe_tower_x: '105', wipe_tower_y: '250' });
    const { objectId, id } = await oneCube();
    await core.call('setInstanceTransform', { objectId, instanceId: id, offset: [105, 60, 6], scale: 0.6 });
    const { instanceId } = await core.call('duplicateInstance', { objectId, instanceId: id });
    // Beside the bed's corner, and tall: a tower sized for it would need more room at the bed's far edge.
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [-6, -14.5, 90], rotation: [0, 0, Math.PI / 4], scale: [0.6, 0.6, 9] });
    const tower = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    await core.call('slice', { plateIndex: 0, outPath: '/out/placed.gcode', threads: 2 });
    const gcode = new TextDecoder().decode(core.readFile('/out/placed.gcode'));
    for (const axis of ['x', 'y'])
      assert.ok(Math.abs(Number(gcode.match(new RegExp(`^; wipe_tower_${axis} = ([\\d.]+)`, 'm'))[1]) - tower[axis]) < 0.01,
        `${axis}: previewed ${tower[axis]}, sliced ${gcode.match(new RegExp(`^; wipe_tower_${axis} = .*$`, 'm'))[0]}`);
  });

  test('merging after an object was deleted goes by the plates as they are', async () => {
    const { objectId } = await oneCube();
    const second = (await core.call('addPlate'))[1];
    const ids = [];
    for (const x of [80, 130]) {
      await core.call('addModel', { path: '/models/cube.obj' });
      const object = (await core.call('listObjects')).at(-1);
      await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id,
        offset: [second.origin[0] + x, second.origin[1] + 100, 10] });
      ids.push(object.id);
    }
    await core.call('listPlates');
    await core.call('deleteObject', { objectId });
    await core.call('mergeObjects', { objectIds: ids });
    assert.deepEqual(await members(), [0, 1]);
  });

  // Random edits of objects and plates. Afterwards each plate must preview and slice as in a project made anew with
  // the same layout. ORCA_RANDOM_SEQUENCES=200 makes it a long run.
  test('random edits of objects and plates leave nothing stale', async () => {
    let seed = Number(process.env.ORCA_RANDOM_SEED || 1);
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = (list) => list[Math.floor(random() * list.length)];
    const spots = [70, 130, 190].flatMap(x => [60, 120, 180].map(y => [x, y]));
    const origin = (index, count) => {
      const root = Math.sqrt(count), columns = root > Math.round(root) ? Math.round(root) + 1 : Math.round(root);
      return [(index % columns) * 307.2, -Math.floor(index / columns) * 307.2];
    };
    const objects = () => core.call('listObjects');
    const trap = /out of bounds|unreachable|table index|null function|Aborted/;
    // One added cube on one plate. loadModel would place its mesh otherwise than addModel does.
    const addedCube = async () => {
      const { objectId } = await oneCube();
      await core.call('addModel', { path: '/models/cube.obj' });
      await core.call('deleteObject', { objectId });
    };

    async function print(count) {
      const found = [];
      for (let plate = 0; plate < count; plate++) {
        const tower = await core.call('getWipeTowerPreview', { plateIndex: plate });
        let moves;
        try {
          await core.call('slice', { plateIndex: plate, outPath: '/out/random.gcode', threads: 2 });
          moves = new TextDecoder().decode(core.readFile('/out/random.gcode')).split('\n').filter(line => /^G[0-3] /.test(line));
        } catch (error) {
          assert.doesNotMatch(error.message, trap);
          moves = 'refused'; // an empty plate, say
        }
        found.push({ tower, moves });
      }
      return found;
    }

    for (let run = Number(process.env.ORCA_RANDOM_SEQUENCES || 2); run > 0; run--) {
      const steps = [`seed ${seed}`];
      await twoFilaments({ prime_tower_width: '60', wipe_tower_x: '35', wipe_tower_y: '250' });
      await addedCube();
      let plates = 1;
      const place = async (plate, object, instance) => {
        const [x, y] = pick(spots), [dx, dy] = origin(plate, plates);
        await core.call('setInstanceTransform', { objectId: object.id, instanceId: instance.id, offset: [dx + x, dy + y, 10],
          scale: [1, 1, pick([1, 1, 3, 8])] });
      };
      const add = async () => {
        await core.call('addModel', { path: '/models/cube.obj' });
        const object = (await objects()).at(-1);
        if (random() < 0.5)
          await core.call('setObjectConfig', { objectId: object.id, options: { outer_wall_filament_id: '2' } });
        await place(Math.floor(random() * plates), object, object.instances[0]);
      };

      for (let step = 0; step < 16; step++) {
        const list = await objects();
        if (!list.length) { await add(); continue; }
        const object = pick(list), instance = pick(object.instances), plate = Math.floor(random() * plates);
        const kind = pick(['add', 'clone', 'duplicate', 'delete', 'deleteObject', 'move', 'move', 'addPlate', 'duplicatePlate',
          'deletePlate', 'deletePlate', 'slice']);
        steps.push(`${kind} ${plate}`);
        if (kind === 'add') await add();
        else if (kind === 'clone') await core.call('cloneObject', { objectId: object.id });
        else if (kind === 'duplicate') await core.call('duplicateInstance', { objectId: object.id, instanceId: instance.id });
        else if (kind === 'delete') await core.call('deleteInstances', { instances: [{ objectId: object.id, instanceId: instance.id }] });
        else if (kind === 'deleteObject') await core.call('deleteObject', { objectId: object.id });
        else if (kind === 'move') await place(plate, object, instance);
        else if (kind === 'addPlate' && plates < 4) plates = (await core.call('addPlate')).length;
        else if (kind === 'duplicatePlate' && plates < 4) plates = (await core.call('duplicatePlate', { plateIndex: plate })).length;
        else if (kind === 'deletePlate' && plates > 1)
          plates = (await core.call('deletePlate', { plateIndex: plate, deleteObjects: random() < 0.7 })).length;
        else if (kind === 'slice') {
          try { await core.call('slice', { plateIndex: plate, outPath: '/out/random.gcode', threads: 2 }); }
          catch (error) { assert.doesNotMatch(error.message, trap, steps.join(', ')); }
        }
      }
      if (!(await objects()).length) await add();

      const live = await print(plates);
      const members = async () => {
        const list = await objects();
        const index = new Map(list.flatMap((o, i) => o.instances.map((instance, j) => [`${o.id}/${instance.id}`, `${i}/${j}`])));
        return (await core.call('listPlates')).map(p => p.instances.map(ref => index.get(`${ref.objectId}/${ref.instanceId}`)));
      };
      const layout = await objects(), membership = await members();
      const settings = (await core.call('getObjectTree')).objects.map(o => o.config?.outer_wall_filament_id);
      const { wipe_tower_x, wipe_tower_y } = await core.call('getConfig');

      // The same layout from nothing.
      await twoFilaments({ prime_tower_width: '60' });
      await addedCube();
      while ((await core.call('listPlates')).length < plates) await core.call('addPlate');
      for (const [i, source] of layout.entries()) {
        if (i) await core.call('addModel', { path: '/models/cube.obj' });
        const object = (await objects())[i];
        if (settings[i]) await core.call('setObjectConfig', { objectId: object.id, options: { outer_wall_filament_id: settings[i] } });
        const ids = [object.instances[0].id];
        while (ids.length < source.instances.length)
          ids.push((await core.call('duplicateInstance', { objectId: object.id, instanceId: ids[0] })).instanceId);
        for (const [j, { offset, scale }] of source.instances.entries())
          await core.call('setInstanceTransform', { objectId: object.id, instanceId: ids[j], offset, scale });
      }
      await core.call('setOptions', { options: { wipe_tower_x, wipe_tower_y } });
      assert.deepEqual(await members(), membership, steps.join(', '));
      assert.deepEqual(await print(plates), live, steps.join(', '));
    }
  });

  // Two objects on the first plate, one of them with a second copy on the second plate, beside a third object.
  // Removing the first plate's objects shifts the indices, and placing the towers must not use the old ones.
  // Last in the file: an old index traps a thread, and the engine answers nothing afterwards.
  test('deleting a plate with its objects reads no old index when it places the towers', { timeout: 60_000 }, async () => {
    await core.call('resetOptions');
    await core.call('selectPresets', { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C',
      filaments: ['Bambu PLA Basic @BBL X1C'] });
    await core.call('setOptions', { options: { enable_prime_tower: '1', timelapse_type: '1' } });
    // The old index reads past a vector, which traps or not by what lies there: a few rounds of it.
    for (let round = 0; round < 8; round++) {
      await oneCube();
      await core.call('addModel', { path: '/models/cube.obj' });
      await core.call('addModel', { path: '/models/cube.obj' });
      const plates = await core.call('addPlate');
      const [cap, hinge, base] = await core.call('listObjects');
      const { instanceId: copy } = await core.call('duplicateInstance', { objectId: hinge.id, instanceId: hinge.instances[0].id });
      for (const [object, plate, x] of [[cap, 0, 65], [hinge, 0, 115], [base, 1, 160]])
        await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id,
          offset: [plates[plate].origin[0] + x, 110, 0] });
      await core.call('setInstanceTransform', { objectId: hinge.id, instanceId: copy,
        offset: [plates[1].origin[0] + 75, 110, 0], scale: [1, 1, 1.5] });
      await core.call('listPlates');
      const left = await core.call('deletePlate', { plateIndex: 0, deleteObjects: true });
      assert.deepEqual(left.map(plate => plate.instances.length), [2]);
    }
  });

});
