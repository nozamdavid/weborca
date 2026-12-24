/**
 * What comes back with a backup: the selected presets, the edits and the calibration. The real stores, autosave and engine.
 * autosave-recovery.test.mjs covers several tabs and failing storage.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { strFromU8, strToU8, unzipSync, zipSync } from '../../app/node_modules/fflate/esm/index.mjs';
import { boxStl,loadBoxes, realEngine, removeStores, startStores } from './lib/storeHarness.mjs';
import { memoryIndexedDB } from './lib/memoryIndexedDB.mjs';

const PLA = 'Generic PLA @System';
const PETG = 'Generic PETG @System';
const STANDARD = '0.20mm Standard @Voron';
const V24 = 'Voron 2.4 300 0.4 nozzle';
const V01 = 'Voron 0.1 0.2 nozzle';
const process = (id, name, walls) => ({ id, name, kind: 'process', inherits: STANDARD, values: { wall_loops: walls } });
const filament = (id, name, temperature) => ({ id, name, kind: 'filament', inherits: PLA, values: { nozzle_temperature: temperature } });
const DRAFT = process('draft', 'Draft', '5');
const HOT = filament('hot', 'Hot', '235');

let core;
after(async () => { core?.dispose(); await removeStores(); });

const native = async (...keys) => { const config = await core.call('getConfig', {}); return keys.map(key => config[key]); };

/** A tab with an empty plate and these user presets. */
async function openTab(presets = [], indexedDB = memoryIndexedDB()) {
  core ??= await realEngine();
  for (const { id } of await core.listObjects()) await core.deleteObject(id);
  const stores = await startStores({}, core, { orca_user_presets: { version: 3, updatedAt: 1, presets, cloud: { accounts: {} } } }, indexedDB);
  const app = stores.useAppStore.getState;
  stores.useAppStore.setState({ userPresets: await stores.loadUserPresets(), modelFile: null });
  await stores.useHistoryStore.getState().initHistory();
  globalThis.window = { addEventListener() {} };
  await stores.initializeAutosaveSession();
  delete globalThis.window;
  return { ...stores, app, indexedDB };
}

/** Selects Draft and Hot, makes a backup and closes the tab. */
async function backUp({ withBox, filaments = 1 }) {
  const tab = await openTab([DRAFT, HOT]);
  if (withBox) await loadBoxes(tab, [20]);
  await tab.app().selectUserPreset('process', 'Draft');
  await tab.app().selectUserPreset('filament', 'Hot', 0);
  if (filaments > 1) await tab.app().addFilamentSlot(PETG);
  await tab.app().applyOptionChange('layer_height', '0.14', 'print');
  assert.equal(await tab.writeAutosave(), true);
  await tab.endAutosaveSession();
  const [[key, record]] = tab.indexedDB.records;
  assert.equal(!!record.bytes, withBox);
  return { indexedDB: tab.indexedDB, key, record };
}

for (const withBox of [true, false]) {
  const kind = withBox ? 'a project' : 'settings alone';

  test(`${kind}: the presets of a backup come back by their ids, whatever they are called now`, async () => {
    const { indexedDB, key } = await backUp({ withBox });
    const others = [process('other', 'Draft', '9'), filament('other hot', 'Hot', '249')];
    const { app, restoreAutosave, loadUserPresets } = await openTab(
      [...others, { ...DRAFT, name: 'Quick' }, { ...HOT, name: 'Very hot' }], indexedDB);
    assert.equal(await restoreAutosave(key), true);
    assert.deepEqual([app().selectedProcess, app().selectedFilaments], ['Quick', ['Very hot']]);
    assert.deepEqual([app().selectedUserPresets.process.id, app().selectedUserPresets.filaments[0].id], ['draft', 'hot']);
    assert.deepEqual(await native('wall_loops', 'nozzle_temperature', 'layer_height'), ['5', '235', '0.14']);
    assert.deepEqual(app().currentConfig, await core.call('getConfig', {}));
    // Only the edit is one, and Save puts it in the preset it was made on.
    const edits = Object.keys(app().currentConfig).filter(name => app().currentConfig[name] !== app().presetConfig[name]);
    assert.deepEqual(edits, ['layer_height']);
    await app().saveCurrentUserPreset('process', app().selectedProcess);
    const saved = await loadUserPresets();
    assert.equal(saved.find(({ id }) => id === 'draft').values.layer_height, '0.14');
    assert.deepEqual(saved.filter(({ id }) => id.startsWith('other')).map(({ values }) => values), others.map(({ values }) => values));
  });

  test(`${kind}: a preset that is gone comes back as edits of the one it was based on`, async () => {
    const { indexedDB, key } = await backUp({ withBox, filaments: 2 });
    const { app, restoreAutosave } = await openTab([], indexedDB);
    assert.equal(await restoreAutosave(key), true);
    assert.deepEqual([app().selectedProcess, app().selectedFilaments, app().selectedUserPresets.process], [STANDARD, [PLA, PETG], undefined]);
    const [walls, temperatures] = await native('wall_loops', 'nozzle_temperature');
    assert.deepEqual([walls, temperatures.split(',')[0]], ['5', '235']);
    assert.deepEqual([app().processOverrides.wall_loops, app().filamentOverrides.nozzle_temperature], ['5', temperatures]);
    assert.deepEqual(app().currentConfig, await core.call('getConfig', {}));
  });

  /** Restores a backup as earlier releases made it, with only the names of the presets. */
  const restoreEarlier = async (presets, filaments) => {
    const { indexedDB, key, record } = await backUp({ withBox, filaments });
    delete record.calibration;
    delete record.setup.presets;
    delete record.setup.calibrationChanges;
    const tab = await openTab(presets, indexedDB);
    assert.equal(await tab.restoreAutosave(key), true);
    assert.deepEqual(tab.app().currentConfig, await core.call('getConfig', {}));
    return tab;
  };

  test(`${kind}: a backup of an earlier release still opens`, async () => {
    const { app } = await restoreEarlier([DRAFT, HOT]);
    assert.deepEqual([app().selectedProcess, app().selectedFilaments], ['Draft', ['Hot']]);
    assert.deepEqual(await native('wall_loops', 'nozzle_temperature', 'layer_height'), ['5', '235', '0.14']);
  });

  test(`${kind}: a backup of an earlier release does not take another preset for its own because of the name`, async () => {
    // The other Draft sets nothing itself, so Save would fill it with the values of the backup.
    const { app } = await restoreEarlier([{ ...process('other', 'Draft'), values: {} }, filament('other hot', 'Hot', '249')], 2);
    assert.deepEqual([app().selectedProcess, app().selectedFilaments], [STANDARD, [PLA, PETG]]);
    assert.deepEqual([app().selectedUserPresets.process, ...app().selectedUserPresets.filaments], [undefined, undefined, undefined]);
    const [walls, temperatures, layerHeight] = await native('wall_loops', 'nozzle_temperature', 'layer_height');
    assert.deepEqual([walls, temperatures.split(',')[0], layerHeight], ['5', '235', '0.14']);
    // A preset that is still the same stays selected.
    const { app: half } = await restoreEarlier([DRAFT, filament('other hot', 'Hot', '249')]);
    assert.deepEqual([half().selectedProcess, half().selectedFilaments], ['Draft', [PLA]]);
    assert.deepEqual(await native('wall_loops', 'nozzle_temperature'), ['5', '235']);
  });
}

test('presets that are renamed while a backup opens come back with their new names', async t => {
  const { indexedDB, key } = await backUp({ withBox: true });
  const tab = await openTab([DRAFT, HOT], indexedDB);
  const others = [process('other', 'Draft', '9'), filament('other hot', 'Hot', '249')];
  const { call } = core;
  let refreshed;
  t.mock.method(core, 'call', async (op, args) => {
    const result = await call(op, args);
    if (op === 'openProject') refreshed ??= tab.app().applyUserPresets([...others, { ...DRAFT, name: 'Quick' }, { ...HOT, name: 'Very hot' }]);
    return result;
  });
  assert.equal(await tab.restoreAutosave(key), true);
  await refreshed;
  const { selectedProcess, selectedFilaments, selectedUserPresets } = tab.app();
  assert.deepEqual([selectedProcess, selectedFilaments, selectedUserPresets.process.id], ['Quick', ['Very hot'], 'draft']);
  assert.deepEqual(await native('wall_loops', 'nozzle_temperature'), ['5', '235']);
});

/** What can have happened to a user preset since the backup. `base` and `values` are those of another preset. */
const LATER = {
  unchanged: preset => [preset],
  'other values': (preset, _, values) => [{ ...preset, values }],
  'another base': (preset, base) => [{ ...preset, inherits: base }],
  renamed: preset => [{ ...preset, name: 'New' }],
  'renamed, and another one has the name': (preset, base, values) => [{ ...preset, name: 'New' }, { ...preset, id: 'other', inherits: base, values }],
  deleted: () => [],
  'deleted, and another one has the name': (preset, base, values) => [{ ...preset, id: 'other', inherits: base, values }]
};
for (const withBox of [true, false]) for (const earlier of [false, true]) {
  test(`${withBox ? 'a project' : 'settings alone'} of ${earlier ? 'an earlier' : 'this'} release comes back for its own printer, whatever happened to the presets`, async () => {
    const MINE = { id: 'mine', name: 'Mine', kind: 'printer', inherits: V24, values: { printable_height: '222' } };
    const tab = await openTab([MINE, DRAFT, HOT]);
    if (withBox) await loadBoxes(tab, [20]);
    for (const [kind, name] of [['printer', 'Mine'], ['process', 'Draft'], ['filament', 'Hot']]) await tab.app().selectUserPreset(kind, name, 0);
    await tab.app().applyOptionChange('layer_height', '0.14', 'print');
    assert.equal(await tab.writeAutosave(), true);
    const record = [...tab.indexedDB.records.values()][0];
    if (earlier) for (const [part, key] of [[record, 'calibration'], [record.setup, 'presets'], [record.setup, 'calibrationChanges']]) delete part[key];

    const names = () => [tab.app().selectedPrinter, tab.app().selectedProcess, ...tab.app().selectedFilaments];
    const ids = () => { const { printer, process, filaments } = tab.app().selectedUserPresets; return [printer, process, ...filaments].map(user => user?.id); };
    const values = () => native('printer_settings_id', 'nozzle_diameter', 'printable_area', 'printable_height', 'wall_loops', 'nozzle_temperature', 'layer_height');
    const [saved, bound] = [await values(), [names(), ids()]];
    assert.deepEqual(saved, [V24, '0.4', '0x0,300x0,300x300,0x300', '222', '5', '235', '0.14']);

    const [results, expected] = [{}, {}];
    for (const [place, [preset, base, other]] of [
      [MINE, V01, { nozzle_diameter: '0.6' }], [DRAFT, '0.12mm Fine @Voron', { wall_loops: '9' }], [HOT, PETG, { nozzle_temperature: '249' }]
    ].entries()) for (const [change, later] of Object.entries(LATER)) {
      const title = `${preset.kind} ${change}`;
      await tab.app().applyUserPresets([MINE, DRAFT, HOT].flatMap(own => own === preset ? later(preset, base, other) : [own]));
      tab.indexedDB.records.set(title, structuredClone(record));
      const done = await tab.restoreAutosave(title).catch(err => err.message);
      tab.useAppStore.setState({ sessionRecovery: 'restored' }); // As the dialog does.
      results[title] = [done, names(), ids(), await values(), (await core.listObjects()).length];
      // Without its id a preset is only the same while nothing about it has changed. A printer with another bed or nozzle is another one.
      const stays = earlier ? change === 'unchanged' : !change.startsWith('deleted') && (preset !== MINE || !/^(other|another)/.test(change));
      const [ownNames, ownIds] = structuredClone(bound);
      if (!stays) [ownNames[place], ownIds[place]] = [preset.inherits, undefined];
      else if (change.startsWith('renamed')) ownNames[place] = 'New';
      expected[title] = [true, ownNames, ownIds, saved, withBox ? 1 : 0];
    }
    await tab.endAutosaveSession();
    assert.deepEqual(results, expected);
  });
}

for (const withBox of [true, false]) {
  test(`${withBox ? 'a project' : 'settings alone'}: a user preset whose system preset is gone comes back as edits`, async () => {
    const { indexedDB, key, record } = await backUp({ withBox });
    const GONE = '0.20mm Gone @Voron';
    record.setup.presets.process.user.system = GONE;
    const { app, restoreAutosave } = await openTab([{ ...DRAFT, inherits: GONE }, HOT], indexedDB);
    assert.equal(await restoreAutosave(key), true);
    assert.deepEqual([app().selectedUserPresets.process, app().selectedFilaments], [undefined, ['Hot']]);
    assert.deepEqual(await native('wall_loops', 'nozzle_temperature', 'layer_height'), ['5', '235', '0.14']);
    assert.deepEqual(app().currentConfig, await core.call('getConfig', {}));
  });
}

test('settings alone: presets that fit only the printer of the user stay, and the next start begins with them', async () => {
  const presets = [{ id: 'wide', name: 'Wide', kind: 'printer', inherits: V24, values: { nozzle_diameter: '0.6' } },
    ...[DRAFT, HOT].map(preset => ({ ...preset, values: { ...preset.values, compatible_printers: '"Wide"' } }))];
  const { indexedDB, ...first } = await openTab(presets);
  for (const { kind, name } of presets) await first.app().selectUserPreset(kind, name, 0);
  const names = ({ app }) => [app().selectedPrinter, app().selectedProcess, ...app().selectedFilaments];
  assert.deepEqual(names(first), ['Wide', 'Draft', 'Hot']);
  assert.equal(await first.writeAutosave(), true);
  await first.endAutosaveSession();

  const tab = await openTab(presets, indexedDB);
  assert.equal(await tab.restoreAutosave([...indexedDB.records.keys()][0]), true);
  assert.deepEqual(names(tab), ['Wide', 'Draft', 'Hot']);
  assert.deepEqual(globalThis.__app.toasts, []);
  const { printer, process, filaments } = JSON.parse(localStorage.getItem('orca.lastSetup'));
  assert.deepEqual([printer, process, ...filaments], ['Wide', 'Draft', 'Hot']);
});

test('settings alone: the plates are those of the printer in the backup', async () => {
  const tab = await openTab();
  await tab.app().choosePrinter(V01);
  await tab.app().applyOptionChange('printable_area', '0x0,100x0,100x100,0x100', 'printer');
  assert.equal(await tab.writeAutosave(), true);
  await tab.endAutosaveSession();
  const { restoreAutosave, usePlatesStore } = await openTab([], tab.indexedDB);
  await usePlatesStore.getState().fetchPlates();
  assert.equal(usePlatesStore.getState().plates[0].size[0], 300);
  assert.equal(await restoreAutosave([...tab.indexedDB.records][0][0]), true);
  const [{ size }] = await core.call('listPlates', {});
  assert.deepEqual([size[0], usePlatesStore.getState().plates[0].size], [100, size]);
});

test('settings alone: each plate gets its prime tower back', async () => {
  const { indexedDB, ...first } = await openTab();
  await first.usePlatesStore.getState().addPlate();
  await first.app().applyOptionChange('wipe_tower_x', '111,165', 'print');
  await first.app().applyOptionChange('wipe_tower_y', '222,250', 'print');
  const settings = await core.call('getConfig', {});
  assert.deepEqual([settings.wipe_tower_x, settings.wipe_tower_y], ['111,165', '222,250']);
  assert.equal(await first.writeAutosave(), true);
  await first.endAutosaveSession();

  const { app, restoreAutosave, usePlatesStore } = await openTab([], indexedDB);
  assert.equal(await restoreAutosave([...indexedDB.records.keys()][0]), true);
  assert.equal(usePlatesStore.getState().plates.length, 2);
  assert.deepEqual(await core.call('getConfig', {}), settings);
  assert.deepEqual(app().currentConfig, settings);
});

test('a project of the desktop app that brings its own printer comes back', async () => {
  // Only a new engine does not know the printer yet.
  const openNewTab = async indexedDB => { core?.dispose(); core = undefined; return openTab([], indexedDB); };
  const FILE = 'Metadata/project_settings.config';
  const source = await openTab();
  await loadBoxes(source, [20]);
  await core.call('saveProject', { path: '/out/desktop.3mf' });
  const files = unzipSync((await core.readFile('/out/desktop.3mf')).slice());
  for (const base of ['', 'Gone One 0.4 nozzle']) {
    files[FILE] = strToU8(JSON.stringify({ ...JSON.parse(strFromU8(files[FILE])), printer_settings_id: 'Mine', printable_height: '222', inherits_group: ['', '', base] }));
    const tab = await openNewTab();
    assert.equal(await tab.app().openProjectFile(new File([zipSync(files)], 'desktop.3mf')), true);
    assert.match(tab.app().selectedPrinter, /^Mine/);
    await tab.app().applyOptionChange('wall_loops', '7', 'print');
    assert.equal(await tab.writeAutosave(), true);
    await tab.endAutosaveSession();

    const { app, restoreAutosave } = await openNewTab(tab.indexedDB);
    assert.equal(await restoreAutosave([...tab.indexedDB.records.keys()][0]), true);
    assert.match(app().selectedPrinter, /^Mine/);
    assert.deepEqual(await native('printable_height', 'wall_loops'), ['222', '7']);
  }
  core.dispose();
  core = undefined;
});

test('settings alone: a printer that is deleted as Restore starts comes back as edits of the system printer', async t => {
  const BIG = { id: 'big', name: 'Big', kind: 'printer', inherits: V24, values: { printable_height: '333' } };
  const { indexedDB, ...first } = await openTab([BIG]);
  await first.app().selectUserPreset('printer', 'Big');
  assert.equal(await first.writeAutosave(), true);
  await first.endAutosaveSession();
  const [key] = indexedDB.records.keys();

  const tab = await openTab([BIG], indexedDB);
  const { call } = core, resume = Promise.withResolvers();
  t.mock.method(core, 'call', async (...args) => { await resume.promise; return call(...args); });
  // An edit takes its time, the list without the printer waits behind it, and Restore behind both.
  const earlier = [tab.app().applyOptionChange('wall_loops', '9', 'print'), tab.app().applyUserPresets([])];
  const { pending } = tab.useChanges.getState();
  const restoring = tab.restoreAutosave(key);
  while (tab.useChanges.getState().pending === pending) await new Promise(setImmediate);
  resume.resolve();
  assert.equal(await restoring, true);
  await Promise.all(earlier);
  assert.deepEqual([tab.app().selectedPrinter, tab.app().selectedUserPresets.printer], [V24, undefined]);
  assert.deepEqual(await native('printable_height', 'wall_loops'), ['333', '3']);
});

test('an import that still chooses its filaments is not backed up, also not by force', async t => {
  t.mock.method(console, 'warn', () => {});
  const source = await openTab();
  await loadBoxes(source, [20]);
  await source.app().addFilamentSlot(PETG);
  await source.app().setSlotColor(1, '#23BB77');
  await core.call('saveProject', { path: '/out/two-colours.3mf' });
  const file = new File([(await core.readFile('/out/two-colours.3mf')).slice()], 'two-colours.3mf');

  const { call } = core;
  for (const engineStops of [false, true]) {
    const tab = await openTab();
    await loadBoxes(tab, [20]);
    assert.equal(await tab.writeAutosave(), true);
    const saved = () => [...tab.indexedDB.records.values()][0];
    const good = saved();
    await tab.app().applyOptionChange('wall_loops', '8', 'print');
    const paused = Promise.withResolvers(), resume = Promise.withResolvers();
    const pause = t.mock.method(core, 'call', async (op, args) => {
      const result = await call(op, args);
      if (op === 'selectPresets') { paused.resolve(); await resume.promise; }
      return result;
    });
    const loading = tab.app().importModelFile(file);
    await paused.promise;
    assert.equal(await tab.writeAutosave(), false);
    // The page that shows a crash waits for the import, and then makes its backup.
    const afterCrash = tab.changesSettled().then(() => tab.writeAutosave()).catch(() => false);
    if (engineStops) pause.mock.mockImplementation(async () => { throw new Error('The slicing engine stopped'); });
    resume.resolve();
    await loading.catch(() => {});
    assert.equal(await afterCrash, !engineStops);
    if (engineStops) assert.equal(saved(), good, 'the last good backup stays');
    else assert.deepEqual([saved().objects, saved().setup.filaments.length], [2, 2]);
    pause.mock.restore();
    await tab.endAutosaveSession();
  }
});

/** Puts a temperature tower on the plate. The app's model has a block of 10 mm for each temperature as well. */
const addTower = tab => tab.withCalibrationProjectSafety('Temperature tower', async () => {
  await core.writeFile('/models/tower.stl', boxStl(30, 30, 90));
  await core.call('setupCalibration', { mode: 6, start: 230, end: 190, step: 5, extruder_id: 0, meshes: { 'temperature_tower.drc': '/models/tower.stl' } });
  await tab.usePlateStore.getState().refreshObjects();
  await tab.useObjectListStore.getState().refreshTree();
});

test('a backup whose calibration cannot be read leaves the last one, and the next change tries again', async t => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab();
  await addTower(tab);
  await tab.writeAutosave();
  const saved = () => [...tab.indexedDB.records.values()][0];
  const good = saved();
  assert.equal(good.calibration.mode, 6);

  const { call } = core;
  const failing = t.mock.method(core, 'call', async (op, args) => {
    if (op === 'getCalibration') throw new Error('one read failed');
    return call(op, args);
  });
  await tab.app().applyOptionChange('wall_loops', '5', 'print');
  await assert.rejects(tab.writeAutosave(), /one read failed/);
  assert.equal(saved(), good);
  failing.mock.restore();
  await tab.app().applyOptionChange('wall_loops', '6', 'print');
  assert.equal(await tab.writeAutosave(), true);
  assert.deepEqual([saved().calibration.mode, saved().setup.options.wall_loops], [6, '6']);

  // The tower is deleted as soon as the engine has written it.
  const [{ id }] = await core.listObjects();
  t.mock.method(core, 'call', async (op, args) => {
    const result = await call(op, args);
    if (op === 'saveProject') await call('deleteObject', { objectId: id });
    return result;
  });
  await tab.app().applyOptionChange('wall_loops', '7', 'print');
  assert.equal(await tab.writeAutosave(), true);
  assert.deepEqual([saved().calibration?.mode, saved().setup.options.wall_loops], [6, '7']);
  await tab.endAutosaveSession();
});

test('a temperature tower keeps its temperatures and what goes back when it ends', async () => {
  const tab = await openTab();
  const [layerHeight] = await native('layer_height');
  await tab.app().applyOptionChange('wall_loops', '7', 'print');
  await addTower(tab);
  const changes = tab.app().calibrationChanges;
  assert.ok(Object.keys(changes).length > 0);
  await tab.writeAutosave();
  await tab.endAutosaveSession();

  const { app, restoreAutosave, usePlateStore, usePlatesStore } = await openTab([], tab.indexedDB);
  assert.equal(await restoreAutosave([...tab.indexedDB.records.keys()][0]), true);
  assert.deepEqual(app().calibrationChanges, changes);
  assert.equal(await usePlatesStore.getState().slicePlate(0), true);
  const temperatures = [...new Set(new TextDecoder().decode(app().sliceResult.gcode).match(/^M104 S\d+/gm))];
  for (const temperature of [230, 225, 220, 215, 210, 205, 200, 195, 190]) assert.ok(temperatures.includes(`M104 S${temperature}`), `${temperature} in ${temperatures}`);

  await usePlateStore.getState().deleteAll();
  assert.deepEqual(app().calibrationChanges, {});
  assert.deepEqual(await native('layer_height', 'wall_loops'), [layerHeight, '7']);
});

test('a backup that does not open leaves the open project and its settings as they are', async () => {
  const damaged = { savedAt: 1, objects: 1, bytes: new Blob(['no project']), setup: { vendor: 'Voron', printer: 'Voron 2.4 300 0.4 nozzle',
    process: STANDARD, filaments: [PLA], options: { wall_loops: '9' }, presetConfig: {} } };
  // The brand of this printer cannot be loaded.
  const unknown = { savedAt: 2, objects: 0, setup: { ...damaged.setup, vendor: 'Gone', printer: 'Gone One 0.4 nozzle' } };
  // A temperature tower whose settings are for another printer than its project file.
  const source = await openTab();
  await addTower(source);
  await source.writeAutosave();
  await source.endAutosaveSession();
  const [mixed] = source.indexedDB.records.values();
  mixed.setup.presets.printer = { name: V01 };
  // Nothing is wrong with this one, but the open project cannot be closed.
  const busy = { savedAt: 3, objects: 0, setup: { ...damaged.setup, printer: V01, process: '0.10mm Standard 0.2 nozzle @Voron' } };
  for (const [key, record] of Object.entries({ damaged, unknown, mixed, busy })) {
    const tab = await openTab([DRAFT, HOT]);
    await loadBoxes(tab, [20]);
    await tab.app().selectUserPreset('process', 'Draft');
    await tab.app().applyOptionChange('nozzle_temperature', '241', 'filament', undefined, 0);
    if (key === 'busy') tab.useAppStore.setState({ isSlicing: true });
    tab.indexedDB.records.set(key, record);
    const state = async () => {
      const { selectedPrinter, selectedProcess, selectedFilaments, currentConfig, modelFile } = tab.app();
      const { canUndo, past } = tab.useHistoryStore.getState();
      return { selectedPrinter, selectedProcess, selectedFilaments, currentConfig, modelFile, canUndo, steps: past.length,
        native: await core.call('getConfig', {}), objects: (await core.listObjects()).map(({ name }) => name), calibration: await core.call('getCalibration', {}) };
    };
    const before = await state();
    assert.deepEqual([before.canUndo, before.native], [true, before.currentConfig]);
    await assert.rejects(tab.restoreAutosave(key));
    assert.deepEqual(await state(), before, key);
    assert.ok(tab.indexedDB.records.has(key), 'the backup is still on offer');
  }
});
