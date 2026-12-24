import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync, strFromU8, strToU8 } from '../../app/node_modules/fflate/esm/browser.js';
import { createEngineCore } from '../../web/engine-core.js';
const root = process.cwd();
const objectLabels = bytes => [...new Set(new TextDecoder().decode(bytes).split('\n').filter(l => l.startsWith('; printing object ')))];
const mod = await import(path.resolve(process.env.ORCA_ENGINE_MODULE || 'wasm/build/orca-wasm64/wasm/engine/orca_engine.mjs'));
const core = await createEngineCore({ moduleFactory: mod.default || mod.createOrcaEngine, threads: 2 });
try {
  for (const file of ['resources.json', 'profiles/OrcaFilamentLibrary.json', 'profiles/Voron.json'])
    await core.addVendorBundle(JSON.parse(fs.readFileSync(path.join(root, 'wasm/build/web', file))));
  await core.call('init', { resourcesDir: '/resources', dataDir: '/data' });
  await core.call('loadVendors', {});
  await core.call('selectPresets', { printer: 'Voron 2.4 300 0.4 nozzle', process: '0.20mm Standard @Voron', filaments: ['Generic PLA @System'] });
  await core.call('setOptions', { options: { printable_area: '0x0,100x0,100x100,0x100', enable_prime_tower: '0', skirt_loops: '0' } });
  core.writeFile('/models/cube.obj', fs.readFileSync('tests/data/20mm_cube.obj'));
  await core.call('addModel', { path: '/models/cube.obj' });
  const [obj] = await core.call('listObjects', {});
  const inst = obj.instances[0].id;
  const move = (id, x, y, extra = {}) => core.call('setInstanceTransform', { objectId: obj.id, instanceId: id, offset: [x,y,0], ...extra });
  await move(inst, 40, 40);
  const baseline = await core.call('slice', { outPath: '/out/base.gcode', threads: 2, plateIndex: 0 });
  assert.ok(baseline);
  const baselineLabels = [...new Set(new TextDecoder().decode(core.readFile('/out/base.gcode')).split('\n').filter(l => l.startsWith('; printing object ')))];
  const copy = await core.call('duplicateInstance', { objectId: obj.id, instanceId: inst });
  await move(copy.instanceId, 150, 40);
  await core.call('slice', { outPath: '/out/mixed.gcode', threads: 2, plateIndex: 0 });
  const text = new TextDecoder().decode(core.readFile('/out/mixed.gcode'));
  // Object labels identify the actual emitted copies, independently of start/end G-code travel.
  assert.equal((text.match(/; printing object /g) || []).length > 0, true);
  assert.ok(!text.includes('copy 1'), 'outside copy must not appear in emitted object labels');
  console.log('PASS outside copy excluded');
  // Desktop refuses to slice while an object is laid over the plate boundary, and names it.
  const crossing = /laid over the boundary of plate[^]*\ncube\.obj\n/;
  const refuses = (args, message) => assert.rejects(core.call('slice', { outPath: '/out/check.gcode', threads: 2, ...args }), crossing, message);
  for (const [name, x, y, extra] of [
    ['crossing edge', 95, 40, {}],
    ['rotated scaled mirrored', 95, 40, { rotation: [0,0,0.7], scale: [2,1,1] }],
  ]) {
    if (name.includes('mirrored')) await core.call('mirrorInstance', { objectId: obj.id, instanceId: copy.instanceId, axis: 0 });
    await move(copy.instanceId, x, y, extra);
    await refuses({ plateIndex: 0 }, name);
    console.log('PASS', name);
  }
  await move(copy.instanceId, 70, 70);
  await core.call('slice', { outPath: '/out/transformed-inside.gcode', threads: 2, plateIndex: 0 });
  assert.equal(objectLabels(core.readFile('/out/transformed-inside.gcode')).length, 2, 'inside transformed mirrored copy still slices');
  console.log('PASS inside transformed mirrored copy retained');
  // The copy's double-precision extent is inside, but the scaled float
  // transform rounds its right edge from 300000017 to 300000032.
  await core.call('setOptions', { options: { printable_area: '0x0,300.000018x0,300.000018x100,0x100' } });
  await move(copy.instanceId, 290.000017, 40, { rotation: [0,0,0], scale: [1,1,1] });
  await core.call('slice', { outPath: '/out/float-edge.gcode', threads: 2, plateIndex: 0 });
  assert.equal(objectLabels(core.readFile('/out/float-edge.gcode')).length, 2, 'contact within 0.0001 mm of the edge is inside');
  await move(copy.instanceId, 290.0005, 40, { rotation: [0,0,0], scale: [1,1,1] });
  await refuses({ plateIndex: 0 }, '0.0005 mm over the edge crosses it');
  console.log('PASS edge tolerance matches BuildVolume::SceneEpsilon');
  await core.call('setOptions', { options: { printable_area: '0x50,50x0,100x50,50x100' } });
  await move(inst, 50, 50);
  await move(copy.instanceId, 85, 85, { rotation: [0,0,0], scale: [1,1,1] });
  await core.call('slice', { outPath: '/out/diamond.gcode', threads: 2, plateIndex: 0 });
  assert.equal(objectLabels(core.readFile('/out/diamond.gcode')).length, 1, 'actual polygon excludes corner');
  console.log('PASS actual nonrectangular polygon');
  for (const [name, polygon, inside, outside] of [
    ['concave notch', '0x0,100x0,100x100,60x100,60x40,40x40,40x100,0x100', [20,20], [50,60]],
    ['circular bed', Array.from({length:64}, (_,i) => `${50+50*Math.cos(i*Math.PI/32)}x${50+50*Math.sin(i*Math.PI/32)}`).join(','), [50,50], [98,98]],
  ]) {
    await core.call('setOptions', { options: { printable_area: polygon } });
    await move(inst, ...inside);
    await move(copy.instanceId, ...outside);
    await core.call('slice', { outPath: '/out/polygon.gcode', threads: 2, plateIndex: 0 });
    assert.equal(objectLabels(core.readFile('/out/polygon.gcode')).length, 1, name);
    console.log('PASS', name);
  }
  await core.call('setOptions', { options: { printable_area: '20x20,120x20,120x120,20x120' } });
  await move(inst, 50, 50);
  await move(copy.instanceId, 15, 50);
  await refuses({}, 'crossing the edge of a bed with a nonzero origin');
  await move(copy.instanceId, 5, 50);
  await core.call('slice', { outPath: '/out/origin.gcode', threads: 2 });
  assert.equal(objectLabels(core.readFile('/out/origin.gcode')).length, 1, 'nonzero bed origin');
  console.log('PASS nonzero polygon origin without plateIndex');
  await core.call('setOptions', { options: { printable_area: '0x0,100x0,100x100,0x100' } });
  await move(inst, 160, 40);
  await move(copy.instanceId, 270, 40);
  await core.call('slice', { outPath: '/out/second.gcode', threads: 2, plateIndex: 1 });
  assert.equal(objectLabels(core.readFile('/out/second.gcode')).length, 1, 'second plate origin');
  console.log('PASS second plate origin');
  await move(inst, 150, 40);
  await assert.rejects(core.call('slice', { outPath: '/out/empty.gcode', threads: 2 }), /[Nn]o.*[op]|[Ee]mpty|[Pp]rint validation/);
  await assert.rejects(core.call('slice', { outPath: '/out/mixed.gcode', threads: 2, plateIndex: 0 }), /The print is empty/);
  console.log('PASS all outside errors without plateIndex');
  await move(inst, 40, 40);
  await core.call('slice', { outPath: '/out/restored.gcode', threads: 2, plateIndex: 0 });
  assert.ok(new TextDecoder().decode(core.readFile('/out/restored.gcode')).includes('; printing object '), 'flags restored after failed slice');
  console.log('PASS flags restored after failure and other plate');
  const separate = await core.call('cloneObject', { objectId: obj.id });
  const separateObj = (await core.call('listObjects', {})).find(o => o.id === separate.objectId);
  for (const instance of separateObj.instances)
    await core.call('setInstanceTransform', { objectId: separateObj.id, instanceId: instance.id, offset: [180,40,0] });
  await core.call('slice', { outPath: '/out/separate.gcode', threads: 2, plateIndex: 0 });
  const labels = new TextDecoder().decode(core.readFile('/out/separate.gcode')).split('\n').filter(l => l.startsWith('; printing object '));
  assert.deepEqual([...new Set(labels)], baselineLabels, 'only inside object/instance emits G-code');
  await core.call('deleteObject', { objectId: separateObj.id });
  console.log('PASS separate outside object excluded');
  const controller = new AbortController();
  const canceled = core.call('slice', { outPath: '/out/canceled.gcode', threads: 2, plateIndex: 0 }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(canceled, /canceled/);
  await core.call('slice', { outPath: '/out/after-cancel.gcode', threads: 2, plateIndex: 0 });
  assert.equal(objectLabels(core.readFile('/out/after-cancel.gcode')).length, 1);
  console.log('PASS queued cancellation restores flags');
  // Persist an explicitly nonprintable inside copy using the native 3MF contract.
  await move(copy.instanceId, 65, 40);
  await core.call('saveProject', { path: '/out/states.3mf' });
  const archive = unzipSync(core.readFile('/out/states.3mf'));
  const model = '3D/3dmodel.model';
  let items = 0;
  archive[model] = strToU8(strFromU8(archive[model]).replace(/<item\b[^>]*>/g, item => ++items === 2 ? item.replace(/printable="1"/, 'printable="0"') : item));
  assert.equal(items, 2);
  core.writeFile('/models/states.3mf', zipSync(archive));
  await core.call('openProject', { path: '/models/states.3mf' });
  await core.call('slice', { outPath: '/out/nonprintable.gcode', threads: 2, plateIndex: 0 });
  assert.ok(!new TextDecoder().decode(core.readFile('/out/nonprintable.gcode')).includes('copy 1'));
  await core.call('saveProject', { path: '/out/restored.3mf' });
  const restored = strFromU8(unzipSync(core.readFile('/out/restored.3mf'))[model]);
  assert.equal((restored.match(/printable="0"/g) || []).length, 1);
  assert.equal((restored.match(/printable="1"/g) || []).length, 1);
  console.log('PASS explicit nonprintable excluded and serialized flags restored');

  // The check has to judge each part where it prints, so nothing may move it afterwards.
  await core.call('setOptions', { options: { printable_area: '0x0,100x0,100x100,0x100' } });
  const freshCube = async () => {
    for (const o of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: o.id });
    await core.call('addModel', { path: '/models/cube.obj' });
    const [cube] = await core.call('listObjects', {});
    await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [50, 50, 0] });
    return cube;
  };
  const height = async () => (await core.call('listObjects', {}))[0].instances[0].offset[2];
  const slices = async name => {
    const out = await core.call('slice', { outPath: '/out/sunk.gcode', threads: 2, plateIndex: 0 });
    assert.equal(out.layers, 100, name + ': the cube keeps its height');
    assert.equal(await height(), 10, name + ': nothing was lifted');
  };
  let cube = await freshCube();
  await core.call('addVolume', { objectId: cube.id, type: 'part', shape: 'cube', size: [20, 20, 20], offset: [48, 0, -26] });
  await slices('part entirely below the bed, past the edge');
  console.log('PASS part entirely below the bed takes no part');
  // Rotated 45 degrees, centre 5 mm under the bed: it ends at X 99 above Z 0 and at X 104 below.
  cube = await freshCube();
  const wedge = await core.call('addVolume', { objectId: cube.id, type: 'part', shape: 'cube', size: [20, 20, 20], offset: [40, 0, -15] });
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: wedge.volumeId, rotation: [0, Math.PI / 4, 0] });
  await slices('sunk part that only leaves the bed below Z 0');
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: wedge.volumeId, offset: [42, 0, -15] });
  await refuses({ plateIndex: 0 }, 'sunk part that crosses the edge above Z 0');
  console.log('PASS sunk parts are clipped at Z 0');
  // A 64-sided round bed: a corner between two vertices may pass the chord and stay in the circle.
  await core.call('setOptions', { options: { printable_area: Array.from({ length: 64 }, (_, i) => `${50 + 50 * Math.cos(i * Math.PI / 32)}x${50 + 50 * Math.sin(i * Math.PI / 32)}`).join(',') } });
  cube = await freshCube();
  const atRadius = r => core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id,
    offset: [40 + r * Math.cos(7 * Math.PI / 64), 40 + r * Math.sin(7 * Math.PI / 64), 0] });
  await atRadius(49.97);
  await slices('corner inside the circle, outside the chord');
  await atRadius(50.1);
  await assert.rejects(core.call('slice', { outPath: '/out/check.gcode', threads: 2, plateIndex: 0 }), crossing);
  console.log('PASS round bed is judged by its circle');
  // A loaded mesh that reaches below the bed lands on it; only a sunk object the user made stays down.
  await core.call('setOptions', { options: { printable_area: '0x0,100x0,100x100,0x100' } });
  core.writeFile('/models/low.obj', strToU8(fs.readFileSync('tests/data/20mm_cube.obj', 'utf8')
    .replace(/^v (\S+) (\S+) (\S+)/gm, (_, x, y, z) => `v ${x} ${y} ${z - 5}`)));
  await core.call('loadModel', { path: '/models/low.obj' });
  assert.equal((await core.call('slice', { outPath: '/out/low.gcode', threads: 2, plateIndex: 0 })).layers, 100);
  console.log('PASS loaded model lands on the bed');
  // Cut, split and merge seat a result that would end below the bed, as desktop does.
  const layers = async () => (await core.call('slice', { outPath: '/out/seated.gcode', threads: 2, plateIndex: 0 })).layers;
  const keepOnly = async keep => {
    for (const o of await core.call('listObjects', {}))
      if (!keep(o)) await core.call('deleteObject', { objectId: o.id });
  };
  cube = await freshCube();
  await core.call('cutObject', { objectId: cube.id, z: 5, flipLower: true });
  await keepOnly(o => o.size[2] < 10);
  assert.equal(await layers(), 25, 'flipped lower half');
  const addSunkPart = async () => {
    const owner = await freshCube();
    await core.call('addVolume', { objectId: owner.id, type: 'part', shape: 'cube', size: [20, 20, 20], offset: [25, 0, -10] });
    return owner;
  };
  cube = await addSunkPart();
  const { newObjectIds } = await core.call('splitObject', { objectId: cube.id });
  await keepOnly(o => o.id === newObjectIds[1]);
  assert.equal(await layers(), 100, 'split off sunk part');
  cube = await addSunkPart();
  await core.call('addModel', { path: '/models/cube.obj' });
  const [, added] = await core.call('listObjects', {});
  await core.call('setInstanceTransform', { objectId: added.id, instanceId: added.instances[0].id, offset: [20, 20, 0] });
  await core.call('mergeObjects',{ instances: (await core.call('listObjects', {}))
    .map(o => ({ objectId: o.id, instanceId: o.instances[0].id })) });
  assert.equal(await layers(), 150, 'merged with a sunk part');
  console.log('PASS cut, split and merge results are seated');
  // Scaling a part keeps the object on the bed, as desktop's scale tool does.
  cube = await freshCube();
  const [part] = (await core.call('getObjectTree', {})).objects[0].volumes;
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: part.id, scale: 2 });
  assert.equal(await layers(), 200, 'scaled part');
  console.log('PASS a scaled part stays on the bed');
  // A part added under the object lifts it, as desktop does when it adds emboss parts.
  core.writeFile('/fonts/DejaVuSans.ttf', fs.readFileSync('wasm/app/public/fonts/DejaVuSans.ttf'));
  cube = await freshCube();
  const [cx, cy] = (await core.call('listObjects', {}))[0].instances[0].offset;
  await core.call('addText', { objectId: cube.id, volumeType: 'part', text: 'I', fontPath: '/fonts/DejaVuSans.ttf',
    fontName: 'DejaVu Sans', size: 6, depth: 1, position: [cx, cy, 0], normal: [0, 0, -1] });
  assert.equal(await layers(), 105, 'text under the object');
  cube = await freshCube();
  await core.call('addSvg', { objectId: cube.id, volumeType: 'part', depth: 2, position: [0, 0, -11],
    svgText: '<svg width="5mm" height="5mm" viewBox="0 0 5 5"><rect width="5" height="5"/></svg>' });
  assert.equal(await layers(), 105, 'SVG under the object');
  console.log('PASS parts added under an object lift it');
  // The object fits, its brim does not: desktop reports the path. A kept G-code file still says so.
  const offBed = 'A G-code path goes beyond plate boundaries.';
  cube = await freshCube();
  const printed = () => core.call('slice', { outPath: '/out/brim.gcode', threads: 2, plateIndex: 0 });
  let out = await printed();
  assert.equal(out.toolpathOutside, false);
  await core.call('setOptions', { options: { brim_type: 'outer_only', brim_width: '5' } });
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [11, 50, 0] });
  for (const attempt of ['sliced', 'kept']) {
    out = await printed();
    assert.ok(out.toolpathOutside && out.warnings.includes(offBed), `${attempt}: ${out.warnings}`);
  }
  console.log('PASS a brim past the edge is reported');
  // The same check on the second plate, whose moves are in grid coordinates.
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [170, 50, 0] });
  out = await core.call('slice', { outPath: '/out/plate2.gcode', threads: 2, plateIndex: 1 });
  assert.ok(!out.toolpathOutside && !out.warnings.includes(offBed), `second plate: ${out.warnings}`);
  // Two objects through each other give desktop's conflict warning.
  cube = await freshCube();
  const other = await core.call('cloneObject', { objectId: cube.id });
  const [instance] = (await core.call('listObjects', {})).find(o => o.id === other.objectId).instances;
  await core.call('setInstanceTransform', { objectId: other.objectId, instanceId: instance.id, offset: [60, 50, 0] });
  out = await printed();
  assert.match(out.warnings.join('\n'), /Conflicts of G-code paths have been found at layer \d+, Z = [\d.]+mm\. Please separate the conflicted objects farther \(cube\.obj <-> cube\.obj\)\./);
  console.log('PASS conflicting paths are reported');

  // A bar across a round bed has every corner outside it and still reaches over it.
  const round = Array.from({ length: 64 }, (_, i) => `${50 + 50 * Math.cos(i * Math.PI / 32)}x${50 + 50 * Math.sin(i * Math.PI / 32)}`).join(',');
  await core.call('setOptions', { options: { printable_area: round, brim_type: 'no_brim' } });
  cube = await freshCube();
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [50, 50, 0], scale: [6, 0.5, 1] });
  await refuses({ plateIndex: 0 }, 'bar across a round bed');
  console.log('PASS a bar across a round bed is refused');
  // Covering the whole bed, with every corner and edge off it.
  cube = await freshCube();
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [50, 50, 0], scale: [8, 8, 1] });
  await refuses({ plateIndex: 0 }, 'cube over a whole round bed');
  // 16 vertices: a tangential bar reaches the circle halfway between two of them, outside the polygon.
  await core.call('setOptions', { options: { printable_area: Array.from({ length: 16 }, (_, i) => `${50 + 50 * Math.cos(i * Math.PI / 8)}x${50 + 50 * Math.sin(i * Math.PI / 8)}`).join(',') } });
  for (const sunk of [false, true]) {
    cube = await freshCube();
    const angle = Math.PI / 16;
    await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id,
      offset: [50 + 54.52 * Math.cos(angle), 50 + 54.52 * Math.sin(angle), 0], rotation: [0, 0, angle], scale: [0.5, 1.5, 1] });
    if (sunk) {
      const [volume] = (await core.call('getObjectTree', {})).objects[0].volumes;
      await core.call('setVolumeTransform', { objectId: cube.id, volumeId: volume.id, offset: [0, 0, -5] });
    }
    await refuses({ plateIndex: 0 }, `${sunk ? 'sunk ' : ''}bar tangent between two vertices`);
  }
  console.log('PASS a round bed is crossed between its vertices too');
  // A sunk object on a notched bed is judged by the same outline as a flat one, not by its hull.
  await core.call('setOptions', { options: { printable_area: '0x0,35x0,35x40,65x40,65x0,100x0,100x100,0x100' } });
  cube = await freshCube();
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: cube.instances[0].id, offset: [50, 37, 0] });
  const [volume] = (await core.call('getObjectTree', {})).objects[0].volumes;
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: volume.id, offset: [0, 0, -5] });
  await refuses({ plateIndex: 0 }, 'sunk cube in the notch');
  console.log('PASS a sunk object in a notch is refused');

  // A sunk object keeps its depth when it only moves sideways, turns or is mirrored.
  await core.call('setOptions', { options: { printable_area: '0x0,100x0,100x100,0x100' } });
  cube = await freshCube();
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: (await core.call('getObjectTree', {})).objects[0].volumes[0].id, offset: [0, 0, -5] });
  const [placed] = (await core.call('listObjects', {}))[0].instances;
  await core.call('setInstanceTransform', { objectId: cube.id, instanceId: placed.id, offset: [60, 50, placed.offset[2]], rotation: [0, 0, 0.5] });
  await core.call('mirrorInstance', { objectId: cube.id, instanceId: placed.id, axis: 0 });
  assert.equal(await height(), placed.offset[2], 'not lifted');
  assert.equal(await layers(), 75, 'still sunk');
  console.log('PASS moving a sunk object leaves it sunk');
  // An edit that buries an object seats it at once, so it belongs to a plate before any slice.
  cube = await freshCube();
  await core.call('setVolumeTransform', { objectId: cube.id, volumeId: (await core.call('getObjectTree', {})).objects[0].volumes[0].id, offset: [0, 0, -40] });
  assert.equal((await core.call('listPlates', {}))[0].instances.length, 1, 'on the plate');
  assert.equal(await height(), 50, 'seated');
  console.log('PASS a buried object is seated by the edit');
} finally { core.dispose(); }
