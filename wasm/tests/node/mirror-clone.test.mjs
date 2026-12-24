import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
const scratchDir = path.join(bundleDir, 'scratch');


/** A wedge: 20 mm square footprint, tapering from 20 mm high at x=0 to 0 at x=20 (not mirror-symmetric). */
const WEDGE = `v 0 0 0
v 20 0 0
v 20 20 0
v 0 20 0
v 0 0 20
v 0 20 20
f 1 3 2
f 1 4 3
f 1 2 5
f 4 6 3
f 1 5 6
f 1 6 4
f 2 3 6
f 2 6 5
f 3 6 4
`;

const usedFilament = (gcode) => parseFloat(new TextDecoder().decode(gcode).match(/filament used \[mm\]\s*=\s*([0-9.]+)/)?.[1] ?? '0');

describe('Orca WASM engine: mirror, clone and arrange', () => {
  let core;
  before(async () => {
    fs.mkdirSync(scratchDir, { recursive: true });

    const resJsonPath = path.join(bundleDir, 'resources.json');
    const voronJsonPath = path.join(bundleDir, 'profiles', 'Voron.json');
    const orcaFilJsonPath = path.join(bundleDir, 'profiles', 'OrcaFilamentLibrary.json');

    if (!fs.existsSync(resJsonPath) || !fs.existsSync(voronJsonPath) || !fs.existsSync(orcaFilJsonPath)) {
      const packScript = path.join(repoRoot, 'wasm', 'web', 'tools', 'pack_profiles.mjs');
      execFileSync(process.execPath, [packScript, repoRoot, bundleDir, 'Voron', 'OrcaFilamentLibrary'], {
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

    await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
    await core.call('loadVendors', {});
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle',
      process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System']
    });

    // Write test cube into MEMFS
    const cubeBytes = fs.readFileSync(path.join(repoRoot, 'tests', 'data', '20mm_cube.obj'));
    core.writeFile('/models/cube.obj', cubeBytes);
    core.writeFile('/models/wedge.obj', new TextEncoder().encode(WEDGE));
  });

  after(() => {
    if (core) {
      core.dispose();
    }
  });


  const only = async () => (await core.call('listObjects', {}))[0];

  const handed = (instance) => instance.mirror[0] * instance.mirror[1] * instance.mirror[2];

  test('mirrorInstance reflects the instance, keeps size and bed contact, and a second call restores it', async () => {
    await core.call('addModel', { path: '/models/wedge.obj' });
    const added = await only();
    // An imported model is centred on the origin; setting its transform drops it onto the bed.
    await core.call('setInstanceTransform', { objectId: added.id, instanceId: added.instances[0].id, offset: [0, 0, 0] });
    const before = await only();
    assert.equal(handed(before.instances[0]), 1);
    const ids = { objectId: before.id, instanceId: before.instances[0].id };

    for (const axis of [0, 1, 2]) {
      await core.call('mirrorInstance', { ...ids, axis });
      const mirrored = await only();
      assert.equal(handed(mirrored.instances[0]), -1, `axis ${axis} makes it left-handed`);
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(mirrored.size[i] - before.size[i]) < 1e-6, 'the size is unchanged');
      assert.ok(Math.abs(mirrored.instances[0].offset[2] - before.instances[0].offset[2]) < 1e-6, `still on the bed: axis ${axis} ${JSON.stringify(before.instances[0])} vs ${JSON.stringify(mirrored.instances[0])}`);
      assert.ok(mirrored.instances[0].scale.every((v) => v > 0), 'the scale stays positive');
      await core.call('mirrorInstance', { ...ids, axis });
      assert.equal(handed((await only()).instances[0]), 1, `axis ${axis} twice is a no-op`);
    }
  });

  test('a mirror survives a later scale change and slices to the same volume', async () => {
    const obj = await only();
    const ids = { objectId: obj.id, instanceId: obj.instances[0].id };
    // Keep the instance inside the 300 mm Voron bed for slicing.
    await core.call('setInstanceTransform', { ...ids, offset: [150, 150, obj.instances[0].offset[2]] });
    await core.call('slice', { outPath: '/out/plain.gcode', threads: 4 });
    const plain = usedFilament(core.readFile('/out/plain.gcode'));
    assert.ok(plain > 0);

    await core.call('mirrorInstance', { ...ids, axis: 0 });
    const now = await only();
    await core.call('setInstanceTransform', { ...ids, rotation: now.instances[0].rotation, scale: [1, 1, 1] });
    assert.equal(handed((await only()).instances[0]), -1, `setting the scale keeps the mirror: before ${JSON.stringify(now.instances[0])} after ${JSON.stringify((await only()).instances[0])}`);
    await core.call('slice', { outPath: '/out/mirrored.gcode', threads: 4 });
    const mirrored = usedFilament(core.readFile('/out/mirrored.gcode'));
    assert.ok(Math.abs(mirrored - plain) / plain < 0.02, `mirrored ${mirrored} vs plain ${plain}`);
    await core.call('mirrorInstance', { ...ids, axis: 0 });
  });

  test('cloneObject makes an independent copy with the same size and a new id', async () => {
    const before = await core.call('listObjects', {});
    const source = before[0];
    const res = await core.call('cloneObject', { objectId: source.id });
    assert.ok(res.objectId > 0 && res.objectId !== source.id);
    const after = await core.call('listObjects', {});
    assert.equal(after.length, before.length + 1);
    const copy = after.find((o) => o.id === res.objectId);
    assert.deepEqual(copy.size.map((v) => Math.round(v * 1000)), source.size.map((v) => Math.round(v * 1000)));
    assert.deepEqual(copy.instances[0].mirror, source.instances[0].mirror, 'the mirror is copied');

    await core.call('setInstanceTransform', { objectId: copy.id, instanceId: copy.instances[0].id, offset: [100, 100, 0] });
    const moved = (await core.call('listObjects', {})).find((o) => o.id === source.id);
    assert.deepEqual(moved.instances[0].offset, source.instances[0].offset, 'the original did not move');
    await assert.rejects(core.call('cloneObject', { objectId: 999999 }), /not found/i);
  });

  test('arrange honours the requested spacing', async () => {
    const gap = async (spacing) => {
      await core.call('arrange', { useBed: true, spacing, allowRotations: false });
      const [a, b] = await core.call('listObjects', {});
      const dx = Math.abs(a.instances[0].offset[0] - b.instances[0].offset[0]);
      const dy = Math.abs(a.instances[0].offset[1] - b.instances[0].offset[1]);
      return Math.max(dx - a.size[0], dy - a.size[1]);
    };
    const tight = await gap(1);
    const wide = await gap(40);
    assert.ok(wide > tight + 20, `a 40 mm spacing leaves a larger gap (${wide}) than 1 mm (${tight})`);
    assert.ok(wide >= 39, `the gap is at least the requested spacing (${wide})`);
  });

  test('moveObject reorders the list and keeps ids', async () => {
    const ids = async () => (await core.call('listObjects', {})).map((o) => o.id);
    for (let i = 0; i < 3; i++) await core.call('addModel', { path: '/models/wedge.obj' });
    const [a, b, c] = (await ids()).slice(-3);
    assert.deepEqual((await ids()).slice(-3), [a, b, c]);
    assert.equal((await core.call('moveObject', { objectId: c, toIndex: (await ids()).indexOf(a) })).index, (await ids()).indexOf(c));
    assert.deepEqual((await ids()).slice(-3), [c, a, b]);
    await core.call('moveObject', { objectId: c, toIndex: 999 });
    assert.deepEqual((await ids()).slice(-3), [a, b, c]);
    await assert.rejects(core.call('moveObject', { objectId: 123456789, toIndex: 0 }), /Object not found/);
  });

  test('duplicate, clone and paste never put a copy on top of another object', async () => {
    for (const object of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: object.id });
    await core.call('addModel', { path: '/models/wedge.obj' });
    const [{ id: objectId, instances: [{ id: instanceId }] }] = await core.call('listObjects', {});
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [150, 150, 10] });
    await core.call('duplicateInstance', { objectId, instanceId });
    await core.call('cloneObject', { objectId });
    await core.call('copySelection', { instances: [{ objectId, instanceId }] });
    await core.call('pasteSelection', { offset: [0, 0, 0] });

    const offsets = async () => (await core.call('listObjects', {})).flatMap((o) => o.instances.map((i) => i.offset));
    const placed = await offsets();
    assert.equal(placed.length, 5);
    for (const [i, a] of placed.entries()) {
      assert.ok(a[0] >= 10 && a[0] <= 290 && a[1] >= 10 && a[1] <= 290, `copy stays on the 300 mm bed: ${a}`);
      for (const b of placed.slice(i + 1))
        assert.ok(Math.abs(a[0] - b[0]) >= 20 || Math.abs(a[1] - b[1]) >= 20, `copies do not overlap: ${a} ${b}`);
    }

    // On a full plate the copy waits above the plate.
    await core.call('setOptions', { options: { printable_area: '0x0,30x0,30x30,0x30' } });
    for (const object of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: object.id });
    await core.call('addModel', { path: '/models/wedge.obj' });
    const [only] = await core.call('listObjects', {});
    await core.call('setInstanceTransform', { objectId: only.id, instanceId: only.instances[0].id, offset: [15, 15, 10] });
    await core.call('duplicateInstance', { objectId: only.id, instanceId: only.instances[0].id });
    const [first, second] = await offsets();
    assert.deepEqual(first.slice(0, 2), [15, 15]);
    assert.ok(second[1] - 10 > 30, `the copy is off the full plate: ${second}`);
  });

  // Offsets of a 20 mm wedge at (x, y) and of its duplicate.
  async function wedgeAndCopy(options, x = 150, y = 150) {
    await core.call('resetOptions');
    for (const object of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: object.id });
    await core.call('setOptions', { options });
    await core.call('addModel', { path: '/models/wedge.obj' });
    const [{ id: objectId, instances: [{ id: instanceId }] }] = await core.call('listObjects', {});
    await core.call('setInstanceTransform', { objectId, instanceId, offset: [x, y, 10] });
    await core.call('duplicateInstance', { objectId, instanceId });
    return (await core.call('listObjects', {}))[0].instances.map((i) => i.offset);
  }

  test('a copy keeps clear of brims, excluded regions, the edge of a round bed and other objects printed one by one', async () => {
    const between = ([a, b]) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) - 20;

    const brim = await wedgeAndCopy({ brim_type: 'outer_only', brim_width: '5', brim_object_gap: '0' });
    assert.ok(between(brim) >= 11 - 1e-6, `both brims and 1 mm stay free: ${brim}`);

    // A frame around the bed, as on the Anycubic Kobra 3, leaves the middle free.
    const framed = await wedgeAndCopy({ bed_exclude_area: '0x0,300x0,300x300,0x300,0x0,2x2,2x298,298x298,298x2,2x2' });
    assert.ok(between(framed) <= 1 + 1e-6 && framed[1][1] < 288, `beside the original: ${framed}`);

    const circle = Array.from({ length: 64 }, (_, i) => `${150 + 100 * Math.cos(i * Math.PI / 32)}x${150 + 100 * Math.sin(i * Math.PI / 32)}`);
    const [, round] = await wedgeAndCopy({ printable_area: circle.join(',') }, 290, 150);
    for (const dx of [-10, 10])
      for (const dy of [-10, 10])
        assert.ok(Math.hypot(round[0] + dx - 150, round[1] + dy - 150) <= 100.01, `inside the circle: ${round}`);

    // A T-shaped bed: no corner of the bed or of the plate offers a spot, its middle does.
    const [, stem] = await wedgeAndCopy({ printable_area: '0x0,100x0,100x10,50x10,50x100,20x100,20x10,0x10' }, 130, 50);
    assert.ok(stem[0] >= 30 && stem[0] <= 40 && stem[1] >= 20 && stem[1] <= 90, `in the stem: ${stem}`);

    const sequential = await wedgeAndCopy({ print_sequence: 'by object' });
    const radius = Number((await core.call('getConfig')).extruder_clearance_radius);
    assert.ok(between(sequential) >= radius - 1e-6, `the extruder clears the other copy: ${sequential}`);
    await core.call('slice', { plateIndex: 0, outPath: '/out/sequential.gcode' });
    await core.call('resetOptions');
  });

  test('a copy keeps clear of the prime tower', async () => {
    await core.call('selectPresets', {
      printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron',
      filaments: ['Generic PLA @System', 'Generic PLA @System']
    });
    for (const object of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: object.id });
    await core.call('setOptions', { options: { enable_prime_tower: '1', wipe_tower_x: '145', wipe_tower_y: '162' } });
    for (const x of [150, 60]) {
      await core.call('addModel', { path: '/models/wedge.obj' });
      const object = (await core.call('listObjects', {})).at(-1);
      await core.call('setInstanceTransform', { objectId: object.id, instanceId: object.instances[0].id, offset: [x, 150, 10] });
    }
    const { objects: [source, other] } = await core.call('getObjectTree', {});
    await core.call('setVolumeExtruder', { objectId: other.id, volumeId: other.volumes[0].id, extruder: 2 });
    const tower = await core.call('getWipeTowerPreview', { plateIndex: 0 });
    assert.equal(tower.enabled, true);
    await core.call('duplicateInstance', { objectId: source.id, instanceId: source.instances[0].id });
    const [x, y] = (await core.call('listObjects', {}))[0].instances[1].offset;
    const reaches = tower.brim + 10;
    assert.ok(x + reaches <= tower.x || x - reaches >= tower.x + tower.width || y + reaches <= tower.y || y - reaches >= tower.y + tower.depth,
      `the copy at ${x}, ${y} is off the tower ${JSON.stringify(tower)}`);
    await core.call('resetOptions');
  });

  test('the preview and slicing put the prime tower in one place', async () => {
    // The second configured corner is for another plate, and the first is past the back of the bed.
    await core.call('setOptions', { options: { enable_prime_tower: '1', wipe_tower_x: '145,200', wipe_tower_y: '295,162' } });
    await core.call('addPlate');
    const { origin } = (await core.call('addPlate')).at(-1);
    for (const [i, { id, instances }] of (await core.call('listObjects', {})).entries())
      for (const [k, instance] of instances.entries())
        await core.call('setInstanceTransform', { objectId: id, instanceId: instance.id,
          offset: [origin[0] + 60 + 40 * i, origin[1] + 100 + 40 * k, 10] });
    const tower = await core.call('getWipeTowerPreview', { plateIndex: 2 });
    await core.call('slice', { plateIndex: 2, outPath: '/out/tower.gcode' });
    const gcode = new TextDecoder().decode(await core.readFile('/out/tower.gcode'));
    // The settings block at the end lists every plate's corner.
    const sliced = (key) => Number([...gcode.matchAll(new RegExp(`^; ${key} = (.*)$`, 'gm'))].at(-1)[1].split(',')[2]);
    assert.ok(Math.abs(tower.x - sliced('wipe_tower_x')) < 0.01, `${tower.x} against ${sliced('wipe_tower_x')}`);
    assert.ok(Math.abs(tower.y - sliced('wipe_tower_y')) < 0.01, `${tower.y} against ${sliced('wipe_tower_y')}`);
    await core.call('resetOptions');
  });
});
