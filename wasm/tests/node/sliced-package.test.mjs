/** Opening a sliced package, a 3MF with G-code and no models (wasm/app/src/shell/slicedPackage.ts). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { strFromU8, strToU8, zipSync } from '../../app/node_modules/fflate/esm/index.mjs';
import { removeStores, startStores } from './lib/storeHarness.mjs';

after(removeStores);

const MODEL = '3D/3dmodel.model';
const md5 = bytes => createHash('md5').update(bytes).digest('hex').toUpperCase();
const model = build => strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter">\n <resources>\n </resources>\n ${build}\n</model>\n`);

/** What desktop and Bambu Studio write: the G-code and its checksum for each sliced plate, and a model file without objects. */
const packageFiles = (plates = { 1: 'G1 X1\n' }) => Object.assign({ '[Content_Types].xml': strToU8('<Types/>'), [MODEL]: model('<build/>') },
  ...Object.entries(plates).map(([plate, gcode]) => ({
    [`Metadata/plate_${plate}.png`]: new Uint8Array(8),
    [`Metadata/plate_${plate}.gcode`]: strToU8(gcode),
    [`Metadata/plate_${plate}.gcode.md5`]: strToU8(md5(gcode)),
  })), { 'Metadata/slice_info.config': strToU8('<config/>') });
const packageFile = (files = packageFiles(), name = 'part.gcode.3mf') => new File([zipSync(files)], name);

const ways = {
  'Open project': (stores, file) => stores.requestOpenProject(file),
  'a download': (stores, file) => stores.requestOpenProject(async () => file),
  Import: (stores, file) => stores.useAppStore.getState().requestImportFile(file),
};
const engineReads = stores => stores.engine.calls.filter(([op]) => ['openProject', 'loadModel', 'addModel'].includes(op)).length;

test('a sliced package opens like a G-code file, after one question', async () => {
  for (const [way, open] of Object.entries(ways)) {
    const stores = await startStores();
    const app = stores.useAppStore.getState;
    stores.app.prefs.rememberRecentFiles = true;
    const file = packageFile();

    stores.app.confirm = false;
    await open(stores, file);
    assert.equal(app().modelFile.name, 'cube.stl', way);
    assert.equal(app().sliceResult, null, way);

    stores.app.confirm = true;
    stores.app.confirms = 0;
    // Prepare is not shown afterwards, because the G-code is in Preview.
    assert.ok(!await open(stores, file), way);
    assert.equal(stores.app.confirms, 1, way);
    assert.equal(strFromU8(app().sliceResult.gcode), 'G1 X1\n', way);
    assert.equal(app().modelFile.name, 'part.gcode', way);
    assert.equal(app().isModelLoading, false, way);
    assert.equal(engineReads(stores), 0, way);
    // The recent file is the package. From there it opens as a project does.
    assert.deepEqual(stores.app.recents, [{ name: 'part.gcode.3mf', type: 'project', size: file.size }], way);
  }
});

test('of several sliced plates the first is shown, and the user is told which', async () => {
  const stores = await startStores();
  await stores.requestOpenProject(packageFile(packageFiles({ 10: 'G1 X10\n', 2: 'G1 X2\n', 3: 'G1 X3\n' })));
  assert.equal(strFromU8(stores.useAppStore.getState().sliceResult.gcode), 'G1 X2\n');
  assert.equal(stores.useAppStore.getState().modelFile.name, 'part_plate_2.gcode');
  assert.match(stores.app.toasts.at(-1)[0], /plate 2.* 3 sliced plates/);
});

test('a plate whose paths leave the bed is still marked after opening the package', async () => {
  const info = (...outside) => strToU8(`<config>\n${outside.map((value, i) =>
    `  <plate>\n    <metadata key="index" value="${i + 1}"/>\n    <metadata key="outside" value="${value}"/>\n  </plate>`).join('\n')}\n</config>`);
  // The first sliced plate is shown, here the second one.
  for (const [plates, marked] of [[[false, true, false], true], [[true, false, true], false], [[], false]]) {
    const stores = await startStores();
    await stores.requestOpenProject(packageFile({ ...packageFiles({ 2: 'G1 X2\n', 3: 'G1 X3\n' }), 'Metadata/slice_info.config': info(...plates) }));
    const { sliceResult } = stores.useAppStore.getState();
    assert.equal(strFromU8(sliceResult.gcode), 'G1 X2\n');
    assert.equal(!!sliceResult.toolpathOutside, marked);
    assert.deepEqual(sliceResult.warnings, marked ? ['A G-code path goes beyond plate boundaries.'] : []);
  }
});

test('a damaged package is reported and leaves the open project alone', async () => {
  const whole = zipSync(packageFiles({ 1: 'G1 X1 Y1\n'.repeat(500) }));
  const flipped = whole.slice();
  // Stored plainly, a changed byte only shows in the checksum.
  const plain = zipSync(packageFiles(), { level: 0 });
  plain[Buffer.from(plain).indexOf('G1 X1') + 1] ^= 1;
  flipped[Buffer.from(flipped).indexOf('Metadata/plate_1.gcode') + 40] ^= 0xff;
  for (const [damage, bytes] of Object.entries({ cut: whole.slice(0, whole.length - 200), flipped, plain, empty: zipSync(packageFiles({ 1: '' })) })) {
    for (const [way, open] of Object.entries(ways)) {
      const stores = await startStores();
      assert.ok(!await open(stores, new File([bytes], 'part.gcode.3mf')), `${damage}, ${way}`);
      assert.match(stores.app.toasts.at(-1)[0], /part\.gcode\.3mf.*damaged/, `${damage}, ${way}`);
      assert.equal(stores.useAppStore.getState().modelFile.name, 'cube.stl', `${damage}, ${way}`);
      assert.equal(stores.useAppStore.getState().isModelLoading, false, `${damage}, ${way}`);
      assert.equal(engineReads(stores), 0, `${damage}, ${way}`);
    }
  }
});

test('a package that claims a huge G-code is refused before it is unpacked', async () => {
  const bytes = zipSync(packageFiles());
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < bytes.length - 46; i++) {
    if (view.getUint32(i, true) === 0x02014b50 && strFromU8(bytes.subarray(i + 46, i + 68)) === 'Metadata/plate_1.gcode' &&
      view.getUint16(i + 28, true) === 22) view.setUint32(i + 24, 600 * 1024 * 1024, true);
  }
  const stores = await startStores();
  await stores.requestOpenProject(new File([bytes], 'part.gcode.3mf'));
  assert.match(stores.app.toasts.at(-1)[0], /plate 1 is larger than 512 MB/);
  assert.equal(stores.useAppStore.getState().modelFile.name, 'cube.stl');
});

test('a 3MF with models goes to the engine, also when it holds G-code', async () => {
  const project = { ...packageFiles(), [MODEL]: model('<build>\n  <item objectid="1"/>\n </build>') };
  for (const files of [project, { [MODEL]: project[MODEL] }]) {
    const stores = await startStores();
    assert.equal(await stores.requestOpenProject(packageFile(files, 'part.3mf')), true);
    assert.equal(stores.app.confirms, 1);
    assert.equal(engineReads(stores), 1);
    await stores.useAppStore.getState().requestImportFile(packageFile(files, 'part.3mf'));
    assert.equal(engineReads(stores), 2);
    assert.equal(stores.useAppStore.getState().sliceResult, null);
  }
});
