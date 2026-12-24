/** Choosing, switching, saving and restoring presets: the real stores over the real engine. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { startStores, loadStores, removeStores, realEngine, loadBoxes, boxStl, slicedResult } from './lib/storeHarness.mjs';

const V24 = 'Voron 2.4 300 0.4 nozzle';
const V01 = 'Voron 0.1 0.4 nozzle';
const X1C = 'Bambu Lab X1 Carbon 0.4 nozzle';
const H2D = 'Bambu Lab H2D 0.4 nozzle';
const PLA = 'Generic PLA @System';
const PETG = 'Generic PETG @System';
const STANDARD = '0.20mm Standard @Voron';

let core;
after(async () => { core?.dispose(); await removeStores(); });

/** The stores with a Voron 2.4 selected. `stored` is what the browser kept, `userPresets` the presets saved in it. */
async function start(stored = {}, userPresets = []) {
  core ??= await realEngine();
  for (const { id } of await core.call('listObjects', {})) await core.call('deleteObject', { objectId: id });
  const stores = await startStores({}, core, { ...stored,
    ...(userPresets.length && { orca_user_presets: { version: 2, updatedAt: 1, presets: userPresets, cloud: { accounts: {} } } }) });
  stores.useAppStore.setState({ userPresets: await stores.loadUserPresets(), modelFile: null });
  return { ...stores, app: stores.useAppStore.getState, side: globalThis.__app };
}

/** Starts the app like a page load. */
async function startup(stored, userPresets) {
  const stores = await start(stored, userPresets);
  stores.useAppStore.setState({ isEngineReady: false, selectedVendor: '', selectedPrinter: '', selectedProcess: '', selectedFilament: '',
    selectedFilaments: [], currentConfig: {}, presetConfig: {}, userPresets: [], vendors: [] });
  globalThis.window = { crossOriginIsolated: true };
  try { await stores.app().initApp(); } finally { delete globalThis.window; }
  return stores;
}

const slots = (config, key) => config[key].split(/[,;]/);
const native = () => core.call('getConfig', {});
/** The settings on screen are the ones the engine slices with. */
const assertInStep = async app => assert.deepEqual(app().currentConfig, await native());

const preset = (kind, name, inherits, values = {}) => ({ kind, name, inherits, values });

// ---- Switching the printer

/** Three filaments with their own colours, a process edit and a temperature edit on the second filament. */
async function edited() {
  const stores = await start();
  const { app } = stores;
  await app().addFilamentSlot(PETG);
  await app().addFilamentSlot(PLA);
  for (const [slot, colour] of ['#FF0000', '#00FF00', '#0000FF'].entries()) await app().setSlotColor(slot, colour);
  await app().applyOptionChange('wall_loops', '7', 'print');
  await app().applyOptionChange('nozzle_temperature', '261', 'filament', undefined, 1);
  assert.equal(app().engineError, null);
  return stores;
}

test('switching the printer asks about unsaved changes and transfers them', async () => {
  const { app, side, withPrinterProfileSelection } = await edited();
  assert.equal(await withPrinterProfileSelection({ printer: V01 }), true);
  assert.equal(side.questions.length, 1);
  assert.equal(app().engineError, null);
  assert.equal(app().selectedPrinter, V01);
  assert.deepEqual(app().selectedFilaments, [PLA, PETG, PLA]);
  assert.equal(app().currentConfig.filament_colour, '#FF0000;#00FF00;#0000FF');
  assert.equal(app().currentConfig.wall_loops, '7');
  assert.equal(slots(app().currentConfig, 'nozzle_temperature')[1], '261');
  assert.deepEqual(Object.keys(app().processOverrides), ['wall_loops']);
  await assertInStep(app);
});

test('discarding the changes keeps the filaments and starts from the new printer', async () => {
  const { app, side, withPrinterProfileSelection } = await edited();
  side.choose = 'alternative';
  await withPrinterProfileSelection({ printer: V01 });
  assert.deepEqual(app().selectedFilaments, [PLA, PETG, PLA]);
  assert.equal(app().currentConfig.filament_colour, '#FF0000;#00FF00;#0000FF');
  assert.equal(app().currentConfig.wall_loops, app().presetConfig.wall_loops);
  assert.notEqual(slots(app().currentConfig, 'nozzle_temperature')[1], '261');
  assert.deepEqual(app().processOverrides, {});
  await assertInStep(app);
});

test('cancelling keeps the printer and every setting', async () => {
  const { app, side, withPrinterProfileSelection } = await edited();
  const before = app();
  side.choose = false;
  assert.equal(await withPrinterProfileSelection({ printer: V01 }), false);
  assert.equal(app().selectedPrinter, V24);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  await assertInStep(app);
});

test('without changes there is no question, and another brand picks its own presets', async () => {
  const { app, side, withPrinterProfileSelection } = await start();
  await app().addFilamentSlot(PETG);
  await side.loadVendors(['BBL']);
  await withPrinterProfileSelection({ printer: X1C });
  assert.deepEqual(side.questions, []);
  assert.equal(app().engineError, null);
  assert.equal(app().selectedProcess, '0.20mm Standard @BBL X1C');
  assert.equal(app().selectedFilaments.length, 2);
  const compatible = (await core.call('listPresets', { kind: 'filament', compatibleOnly: true })).map(p => p.name);
  for (const name of app().selectedFilaments) assert.ok(compatible.includes(name), name);
  await assertInStep(app);
});

test('a printer chosen by the program starts from its presets', async () => {
  const { app, side } = await edited();
  await app().choosePrinter(V01);
  assert.deepEqual(side.questions, []);
  assert.deepEqual([app().processOverrides, app().filamentOverrides, app().printerOverrides], [{}, {}, {}]);
  assert.equal(app().currentConfig.wall_loops, app().presetConfig.wall_loops);
  await assertInStep(app);
});

const device = (id, name, filament) => ({ id, name: id, host_type: 'moonraker', print_host: '127.0.0.1', preset: name, vendor: 'Voron',
  filamentPresets: [filament], filamentColors: ['#123456'], filamentTypes: ['PLA'] });

/** Selects saved printers one right after the other. Returns the one selected in the end. */
async function pickDevices({ app, usePrinterConnectionStore }, ...ids) {
  for (const id of ids) usePrinterConnectionStore.getState().selectPrinter(id);
  await new Promise(resolve => setTimeout(resolve, 20));
  while (app().isSelectingPreset) await new Promise(resolve => setTimeout(resolve, 20));
  return usePrinterConnectionStore.getState().selectedPrinterId;
}

test('picking another saved printer asks about unsaved changes, and cancelling returns to the first', async () => {
  const stores = await start();
  const { app, side } = stores;
  stores.usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('b', V01, PETG)] });
  assert.equal(await pickDevices(stores, 'a'), 'a');
  await app().applyOptionChange('wall_loops', '7', 'print');
  side.choose = false;
  assert.equal(await pickDevices(stores, 'b'), 'a');
  assert.deepEqual([app().selectedPrinter, app().currentConfig.wall_loops], [V24, '7']);
  side.choose = true;
  assert.equal(await pickDevices(stores, 'b'), 'b');
  assert.deepEqual([app().selectedPrinter, app().selectedFilaments[0], app().currentConfig.wall_loops], [V01, PETG, '7']);
  assert.equal(side.questions.length, 2);
  await assertInStep(app);
});

test('a failed selection leaves the settings as they were', async () => {
  const { app } = await edited();
  const before = app();
  await app().choosePrinter('No such printer');
  assert.match(app().engineError, /Failed to select printer/);
  assert.equal(app().selectedPrinter, V24);
  assert.deepEqual(app().selectedFilaments, before.selectedFilaments);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  await assertInStep(app);
});

test('only changes that fit the new filament are transferred, and one message names the others', async () => {
  const spool = preset('filament', 'My ABS', PLA, { filament_type: 'ABS', nozzle_temperature: '250', compatible_printers: `"${V24}"` });
  const { app, side, withPrinterProfileSelection } = await start({}, [spool]);
  await app().addFilamentSlot(PETG);
  await app().selectUserPreset('filament', 'My ABS', 0);
  await app().applyOptionChange('nozzle_temperature', '270', 'filament', undefined, 0);
  await app().applyOptionChange('nozzle_temperature', '261', 'filament', undefined, 1);
  await app().applyOptionChange('printable_height', '180', 'printer');
  await withPrinterProfileSelection({ printer: V01 });
  // The user preset is for the other printer only, so its slot now holds PLA.
  assert.deepEqual(app().selectedFilaments, [PLA, PETG]);
  const plain = slots(app().presetConfig, 'nozzle_temperature')[0];
  assert.ok(Number(plain) < 250);
  assert.deepEqual(slots(app().currentConfig, 'nozzle_temperature'), [plain, '261']);
  assert.equal(slots(app().currentConfig, 'filament_type')[0], 'PLA');
  assert.equal(app().currentConfig.printable_height, app().presetConfig.printable_height);
  assert.equal(side.toasts.length, 1);
  assert.match(side.toasts[0][0], /: My ABS, Nozzle, printable height$/);
  await assertInStep(app);
});

test('a changed material type counts as a change and stays with its preset', async () => {
  const { app, side, withPrinterProfileSelection } = await start();
  await app().applyOptionChange('filament_type', 'ABS', 'filament', undefined, 0);
  await withPrinterProfileSelection({ printer: V01 });
  assert.equal(side.questions.length, 1);
  assert.equal(app().currentConfig.filament_type, 'ABS');
  side.choose = 'alternative';
  await withPrinterProfileSelection({ printer: V24 });
  assert.equal(app().currentConfig.filament_type, 'PLA');
  await assertInStep(app);
});

test('picking a saved printer keeps the slots that objects use', async () => {
  const stores = await start();
  const { app, usePrinterConnectionStore, useObjectListStore } = stores;
  usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('b', V01, PETG)] });
  await pickDevices(stores, 'a');
  await app().addFilamentSlot(PETG);
  await app().addFilamentSlot(PLA);
  await app().setSlotColor(2, '#113355');
  const [object] = await loadBoxes(stores, [10, 10, 5]);
  await useObjectListStore.getState().setObjectConfig(object.id, null, { extruder: '3' });
  await app().applyOptionChange('nozzle_temperature', '229', 'filament', undefined, 2);
  await app().applyOptionChange('flush_volumes_matrix', '0,111,112,222,0,224,225,226,0', 'filament', undefined, null);
  assert.equal(await pickDevices(stores, 'b'), 'b');
  assert.deepEqual([app().selectedPrinter, app().selectedFilaments], [V01, [PLA, PETG, PLA]]);
  assert.equal(app().currentConfig.filament_colour.split(';')[2], '#113355');
  assert.equal(slots(app().currentConfig, 'nozzle_temperature')[2], '229');
  assert.equal(app().currentConfig.flush_volumes_matrix, '0,111,112,222,0,224,225,226,0');
  const { objects } = await core.call('getObjectTree', {});
  assert.equal(objects[0].config.extruder, '3');
  await assertInStep(app);
});

test('another saved printer with the setup in use leaves the engine and the slice alone', async () => {
  const stores = await start();
  const { app, useAppStore } = stores;
  stores.usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('b', V24, PLA), device('c', V24, PETG)] });
  await pickDevices(stores, 'a');
  const { call } = core;
  const calls = [];
  core.call = (op, args) => { calls.push(op); return call(op, args); };
  try {
    useAppStore.setState(slicedResult());
    assert.equal(await pickDevices(stores, 'b'), 'b');
    assert.deepEqual(calls, []);
    assert.ok(app().sliceResult);
  } finally { core.call = call; }
  // The filaments of this one differ, which counts only while the plate is empty.
  await loadBoxes(stores, [10, 10, 5]);
  useAppStore.setState(slicedResult());
  assert.equal(await pickDevices(stores, 'c'), 'c');
  assert.ok(app().sliceResult);
  await stores.requestNewProject();
  useAppStore.setState(slicedResult());
  await pickDevices(stores, 'a');
  assert.ok(app().sliceResult);
  await pickDevices(stores, 'c');
  assert.deepEqual([app().selectedFilaments, app().sliceResult], [[PETG], null]);
});

test('one damaged user preset does not stop the others from being offered', async () => {
  const broken = preset('process', 'Broken', STANDARD, { layer_height: 'oops' });
  const loop = ['Loop A', 'Loop B'].map((name, i, names) => preset('process', name, names[1 - i]));
  const { app, withPrinterProfileSelection, compatibleUserPresets } = await start({},
    [broken, ...loop, preset('process', 'Good', STANDARD, { wall_loops: '5' })]);
  assert.deepEqual(await compatibleUserPresets('process', app()), ['Good']);
  await app().selectUserPreset('process', 'Good');
  await withPrinterProfileSelection({ printer: V01 });
  assert.deepEqual([app().selectedPrinter, app().selectedProcess, app().currentConfig.wall_loops], [V01, 'Good', '5']);
  await assertInStep(app);
});

test('a failed switch puts everything back, shows the error and saves nothing', async () => {
  const stores = await start({}, [preset('printer', 'Bad', X1C, { nozzle_diameter: 'oops' })]);
  const { app, side, useAppStore, usePrinterConnectionStore, withPrinterProfileSelection } = stores;
  usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('bad', 'Bad', PETG), { ...device('x', 'Not loaded', PETG), vendor: 'BBL' }] });
  await pickDevices(stores, 'a');
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('wall_loops', '8', 'print');
  const settings = ({ selectedVendor, selectedPrinter, selectedProcess, selectedFilaments, processes, filaments, currentConfig, presetConfig, processOverrides }) =>
    ({ selectedVendor, selectedPrinter, selectedProcess, selectedFilaments, processes, filaments, currentConfig, presetConfig, processOverrides });
  const before = settings(app());
  const stored = () => [localStorage.getItem('orca.lastSetup'), usePrinterConnectionStore.getState().printers];
  const saved = stored();
  const assertUnchanged = async () => {
    assert.ok(app().engineError);
    assert.deepEqual(settings(app()), before);
    assert.deepEqual(stored(), saved);
    await assertInStep(app);
    useAppStore.setState({ engineError: null });
  };
  await assert.rejects(withPrinterProfileSelection({ printer: 'Bad' }));
  await assertUnchanged();
  assert.equal(await pickDevices(stores, 'bad'), 'a');
  await assertUnchanged();
  // The profiles of the other brand cannot be downloaded.
  side.loadVendors = async () => { throw new Error('offline'); };
  assert.equal(await pickDevices(stores, 'x'), 'a');
  assert.match(app().engineError, /offline/);
  await assertUnchanged();
});

test('cancelling returns to the saved printer in use, also when that is none, and only the last pick counts', async () => {
  const stores = await start();
  const { app, side, usePrinterConnectionStore } = stores;
  usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('b', V01, PETG), device('c', V01, PLA)] });
  await app().applyOptionChange('wall_loops', '6', 'print');
  side.choose = false;
  assert.equal(await pickDevices(stores, 'b'), null);
  assert.equal(app().selectedPrinter, V24);
  side.choose = true;
  assert.equal(await pickDevices(stores, 'a'), 'a');
  side.choose = false;
  side.questions.length = 0;
  assert.equal(await pickDevices(stores, 'b', 'c'), 'a');
  assert.equal(side.questions.length, 1);
  assert.deepEqual([app().selectedPrinter, app().currentConfig.wall_loops], [V24, '6']);
});

test('the prime tower starts anew on another bed', async () => {
  const small = preset('printer', 'Small bed', V24, { printable_area: '0x0,120x0,120x120,0x120' });
  for (const printer of [V01, 'Small bed']) {
    const { app, withPrinterProfileSelection } = await start({}, [small]);
    const { wipe_tower_x: preset } = app().currentConfig;
    await app().applyOptionChange('wipe_tower_x', '280', 'print');
    await withPrinterProfileSelection({ printer });
    assert.equal(app().engineError, null);
    assert.equal(app().currentConfig.wipe_tower_x, preset);
    await assertInStep(app);
  }
});

/** Lets engine calls named `op` wait until the returned function is called. Its `reached` ends when the first one waits. */
function hold(op, once = false) {
  const { call } = core;
  let release, reach;
  const held = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { reach = resolve; });
  core.call = async (name, args) => {
    if (name === op) { if (once) core.call = call; reach(); await held; }
    return call(name, args);
  };
  return Object.assign(() => { core.call = call; release(); }, { reached });
}
const FINE = '0.12mm Fine @Voron';
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

test('a device whose spool is another material drops the changes made for the one before, and says so', async () => {
  const stores = await start();
  const { app, side } = stores;
  stores.usePrinterConnectionStore.setState({ printers: [{ ...device('b', V01, PLA), filamentTypes: ['ABS'] }] });
  await app().applyOptionChange('nozzle_temperature', '205', 'filament', undefined, 0);
  assert.equal(await pickDevices(stores, 'b'), 'b');
  assert.equal(app().currentConfig.filament_type, 'ABS');
  assert.equal(app().currentConfig.nozzle_temperature, app().presetConfig.nozzle_temperature);
  assert.match(side.toasts[0][0], /: Nozzle$/);
  await assertInStep(app);
});

test('an edit still on its way is part of the question, and of what a failed switch puts back', async () => {
  for (const printer of [V01, 'Bad']) {
    const { app, side, withPrinterProfileSelection } = await start({}, [preset('printer', 'Bad', V01, { nozzle_diameter: 'oops' })]);
    const release = hold('evaluateRules');
    const edit = app().applyOptionChange('wall_loops', '8', 'print');
    const picked = withPrinterProfileSelection({ printer }).catch(() => false);
    await tick();
    release();
    await edit;
    assert.equal(await picked, printer === V01);
    assert.equal(side.questions.length, 1);
    assert.deepEqual([app().selectedPrinter, app().currentConfig.wall_loops], [printer === V01 ? V01 : V24, '8']);
    await assertInStep(app);
  }
});

test('a selection comes after the edits made before it', async () => {
  for (const [key, value] of [['nozzle_temperature', '233'], ['filament_colour', '#AE32AA']]) {
    const { app } = await start();
    const release = hold('getConfig');
    const edit = app().applyOptionChange(key, value, 'filament', undefined, 0);
    const chosen = app().chooseProcess(FINE);
    await tick();
    release();
    await Promise.all([edit, chosen]);
    assert.deepEqual([app().selectedProcess, app().currentConfig[key], app().engineError], [FINE, value, null]);
    await assertInStep(app);
  }
});

test('everything that takes turns does what it was asked for, one after the other, when all of it is asked for at once', async () => {
  const draft = preset('process', 'Draft', STANDARD, { wall_loops: '8' });
  const stores = await start({}, [draft]);
  const { app, changeParent, withPrinterProfileSelection, useHistoryStore, useChanges, usePlateStore } = stores;
  await loadBoxes(stores, [20]);
  await core.call('saveProject', { path: '/out/one.3mf' });
  const file = new File([core.readFile('/out/one.3mf')], 'one.3mf');
  await app().selectUserPreset('process', 'Draft');
  await app().addFilamentSlot(PETG);
  const { objects } = usePlateStore.getState();
  const [box] = objects;
  const names = () => usePlateStore.getState().objects.map(({ name }) => name);
  // What is asked for, what to look at when it is done, and what is expected there.
  const all = [
    [() => app().applyOptionChange('wall_loops', '6', 'print'), () => app().currentConfig.wall_loops, '6'],
    [() => app().removeFilamentSlot(0), () => app().selectedFilaments, [PETG]],
    // Nothing is undone or redone while a project opens.
    [() => useHistoryStore.getState().undo(), () => app().isModelLoading, true, false],
    [() => app().applyUserPresets([...app().userPresets, preset('process', 'Other', FINE)]), () => app().userPresets.map(({ name }) => name), ['Draft', 'Other']],
    [() => usePlateStore.getState().setInstanceTransform(box.id, box.instances[0].id, { scale: [2, 2, 2] }), () => usePlateStore.getState().objects[0].instances[0].scale, [2, 2, 2]],
    // The project opened last wins.
    [() => app().openProjectFile(file), names, names(), false],
    [() => app().chooseProcess(FINE), () => [app().selectedProcess, app().currentConfig.wall_loops], [FINE, '3']],
    [() => changeParent(app().userPresets[0], FINE), () => app().userPresets[0].inherits, FINE, true],
    [() => withPrinterProfileSelection({ printer: V01 }), () => app().selectedPrinter, V01, true],
    // Presets are managed one at a time.
    [() => app().saveCurrentUserPreset('process', 'Copy'), () => app().userPresets.some(({ name }) => name === 'Copy'), false, /already in progress/],
    [() => useHistoryStore.getState().redo(), () => app().isModelLoading, true, false],
    [() => calibrate(stores), names, ['pa_pattern_100_500']],
    [() => app().setSlotColor(0, '#AE32AA'), () => app().currentConfig.filament_colour, '#AE32AA'],
    [() => app().openProjectFile(file), () => [names(), app().selectedProcess, app().selectedFilaments], [names(), STANDARD, [PLA]], true]];
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Something still waits')), 40000); });
  const ends = all.map(async ([action, look]) => {
    const answer = await (async () => action())().catch(error => error);
    return [answer, look()];
  });
  try {
    for (const [number, [answer, seen]] of (await Promise.race([Promise.all(ends), late])).entries()) {
      const [action, , expected, answers] = all[number];
      if (answers instanceof RegExp) assert.match(answer.message, answers);
      else assert.equal(answer, answers, `${action}`);
      assert.deepEqual(seen, expected, `${action}`);
    }
  } finally { clearTimeout(timer); }
  assert.deepEqual([useChanges.getState().pending, app().isModelLoading, app().isSelectingPreset], [0, false, false]);
  assert.deepEqual([app().selectedPrinter, app().selectedProcess, app().selectedFilaments, names(), app().engineError], [V01, STANDARD, [PLA], objects.map(({ name }) => name), null]);
  await assertInStep(app);
  assert.deepEqual(usePlateStore.getState().objects.map(({ id }) => id), (await core.call('listObjects', {})).map(({ id }) => id));
});

test('a pick takes the preset that was chosen, also when another one has its name by then, and ends when it is gone', async () => {
  const hot = (id, name, temperature) => ({ ...preset('filament', name, PLA, { nozzle_temperature: temperature }), id });
  const other = hot('other', 'Hot', '269');
  for (const [list, expected] of [[[hot('hot', 'Old hot', '235'), other], ['Old hot', 'hot', '235']], [[other], [PLA, undefined, '220']]]) {
    const { app, side } = await start({}, [hot('hot', 'Hot', '235')]);
    const release = hold('setOptions');
    // The list changes behind an edit, so the pick still sees the one before.
    const changes = [app().applyOptionChange('wall_loops', '8', 'print'), app().applyUserPresets(list), app().selectUserPreset('filament', 'Hot', 0)];
    release();
    await Promise.all(changes);
    const { selectedFilaments: [name], selectedUserPresets: { filaments: [user] }, currentConfig } = app();
    assert.deepEqual([name, user?.id, currentConfig.nozzle_temperature, currentConfig.wall_loops], [...expected, '8']);
    assert.deepEqual(side.toasts.map(([text]) => /does not exist any more.*: Hot$/.test(text)), user ? [] : [true]);
    assert.equal(app().engineError, null);
    await assertInStep(app);
  }
});

test('a printer that is renamed or deleted while its brand loads is still the one that was picked', async () => {
  const machine = (id, name, inherits) => ({ ...preset('printer', name, inherits), id });
  const other = machine('other', 'Mine', 'Voron 0.1 0.2 nozzle');
  for (const [list, expected] of [[[machine('mine', 'Design', V01), other], ['Design', 'mine', V01]], [[other], [V24, undefined, V24]]]) {
    const { app, side, withPrinterProfileSelection } = await start({}, [machine('mine', 'Mine', V01)]);
    const release = hold('resolvePreset', true);
    const picked = withPrinterProfileSelection({ printer: 'Mine' });
    await release.reached;
    await app().applyUserPresets(list);
    release();
    assert.equal(await picked, list.length > 1);
    const { printer } = app().selectedUserPresets;
    assert.deepEqual([app().selectedPrinter, printer?.id, printer?.system ?? app().selectedPrinter], expected);
    assert.deepEqual(side.toasts.map(([text]) => /does not exist any more.*: Mine$/.test(text)), printer ? [] : [true]);
    await assertInStep(app);
  }
});

test('an import counts as a change until its filaments and its objects are there', async () => {
  const source = await start();
  await loadBoxes(source, [20]);
  await source.app().addFilamentSlot(PETG);
  await source.app().setSlotColor(1, '#23BB77');
  await core.call('saveProject', { path: '/out/two.3mf' });
  const file = new File([core.readFile('/out/two.3mf')], 'two.3mf');

  const { app, changesSettled, usePlateStore } = await start();
  const release = hold('selectPresets', true);
  const imported = app().importModelFile(file);
  await release.reached;
  const settled = changesSettled().then(() => [app().selectedFilaments.length, usePlateStore.getState().objects.length]);
  await tick();
  release();
  assert.deepEqual(await settled, [2, 1]);
  await imported;
  assert.equal(slots(app().currentConfig, 'filament_colour')[1], '#23BB77');
  await assertInStep(app);
});

test('settings the app is not sure of are not saved as a preset', async () => {
  const { app, isInStep, loadUserPresets } = await start({}, [preset('filament', 'Hot', PLA, { nozzle_temperature: '235' })]);
  await app().selectUserPreset('filament', 'Hot', 0);
  const before = await loadUserPresets();
  const { call } = core;
  core.call = async (op, args) => { if (op === 'getConfig') throw new Error('no answer'); return call(op, args); };
  try { await app().applyOptionChange('nozzle_temperature', '254', 'filament', undefined, 0); } finally { core.call = call; }
  for (const save of [() => app().saveCurrentUserPreset('filament', 'Hot'), () => app().saveCurrentUserPreset('filament', 'New'),
    () => app().duplicateUserPresetAction('filament', 'Hot', 'Copy')]) {
    await assert.rejects(save);
    assert.deepEqual(await loadUserPresets(), before);
    assert.equal(isInStep(), false);
  }
});

test('the values in use decide whether a filament fits the process, also for a pick that had to wait', async () => {
  const only = preset('filament', 'Standard only', PLA, { compatible_prints: `"${STANDARD}"`, nozzle_temperature: '257' });
  for (const way of ['refreshed', 'waited']) {
    const { app, side } = await start({}, [only]);
    if (way === 'refreshed') {
      await app().selectUserPreset('filament', 'Standard only', 0);
      await app().applyUserPresets([{ ...app().userPresets[0], values: { nozzle_temperature: '225' } }]);
      assert.equal(app().currentConfig.nozzle_temperature, '257');
      await app().chooseProcess(FINE);
    } else {
      const release = hold('getCompatiblePresets', true);
      const changes = [app().chooseProcess(FINE), app().selectUserPreset('filament', 'Standard only', 0)];
      release();
      await Promise.all(changes);
    }
    assert.deepEqual([app().selectedProcess, app().selectedFilaments, app().currentConfig.nozzle_temperature, app().engineError], [FINE, [PLA], '220', null], way);
    assert.match(side.toasts.at(-1)[0], /does not fit this process: Standard only$/, way);
    await assertInStep(app);
  }
});

test('the question about an edit ends with the settings it is about', async () => {
  const later = {
    'another process, chosen while the rules are read': ({ app }) => app().chooseProcess(FINE),
    'another edit': ({ app }) => app().applyOptionChange('wall_loops', '4', 'print'),
    undo: ({ useHistoryStore }) => useHistoryStore.getState().undo(),
    'another project': ({ requestNewProject }) => requestNewProject(),
    'an answer that waits behind another process': ({ app }) => Promise.all([app().chooseProcess(FINE), app().applyFixes('yes')]),
  };
  for (const [name, change] of Object.entries(later)) {
    const stores = await start();
    const { app, useHistoryStore, useObjectListStore } = stores;
    const [box] = await loadBoxes(stores, [20]);
    await useObjectListStore.getState().renameObject(box.id, 'Lid');
    const release = /rules/.test(name) ? hold('evaluateRules', true) : null;
    const edit = app().applyOptionChange('spiral_mode', '1', 'print');
    if (!release) {
      await edit;
      assert.ok(app().pendingFixes?.length, name);
    }
    const old = app().pendingFixes;
    const changed = change(stores);
    release?.();
    await Promise.all([edit, changed]);
    // Another edit asks again when the settings still do not go together.
    assert.ok(app().pendingFixes === null || name === 'another edit' && app().pendingFixes !== old, name);
    assert.equal(useHistoryStore.getState().outOfStep, false);
    if (name === 'another edit') continue;
    const { currentConfig } = app();
    await app().applyFixes('yes');
    assert.deepEqual(app().currentConfig, currentConfig, name);
    if (app().selectedProcess === FINE) assert.deepEqual([currentConfig.wall_loops, currentConfig.spiral_mode], ['3', '0'], name);
    await assertInStep(app);
  }
});

test('a new list of user presets waits until an opening project is complete', async () => {
  const stores = await start({}, [preset('process', 'Draft', STANDARD, { wall_loops: '8' })]);
  const { app } = stores;
  await loadBoxes(stores, [20]);
  await app().chooseProcess(FINE);
  await app().chooseFilament(PETG, 0);
  await core.call('saveProject', { path: '/out/fine.3mf' });
  const file = new File([core.readFile('/out/fine.3mf')], 'fine.3mf');
  const expected = app().currentConfig;
  await app().chooseFilament(PLA, 0);
  await app().selectUserPreset('process', 'Draft');

  const release = hold('evaluateRules', true);
  const opening = app().openProjectFile(file);
  await tick();
  // The cloud deletes the preset that was selected before.
  const refreshed = app().applyUserPresets([]);
  await Promise.race([refreshed, new Promise(resolve => setTimeout(resolve, 500))]);
  release();
  await refreshed;
  assert.equal(await opening, true);
  assert.deepEqual([app().selectedProcess, app().selectedFilaments, app().userPresets], [FINE, [PETG], []]);
  assert.deepEqual([app().currentConfig.wall_loops, app().currentConfig.nozzle_temperature], [expected.wall_loops, expected.nozzle_temperature]);
  await assertInStep(app);
});

test('an edit that fails halfway shows what the engine has, or blocks slicing when that cannot be read', async () => {
  const stores = await start();
  const { app, usePlatesStore, useHistoryStore } = stores;
  await loadBoxes(stores, [20]);
  const { call } = core;
  const failing = async (ops, change) => {
    core.call = async (op, args) => { if (ops.includes(op)) throw new Error('no answer'); return call(op, args); };
    try { await change(); } finally { core.call = call; }
    assert.match(app().engineError, /no answer/);
  };
  const temperature = value => () => app().applyOptionChange('nozzle_temperature', value, 'filament', undefined, 0);
  await failing(['evaluateRules'], temperature('254'));
  assert.equal(app().currentConfig.nozzle_temperature, '254');
  await assertInStep(app);
  await failing(['evaluateRules'], () => app().resetOption('nozzle_temperature', 'filament'));
  assert.equal(app().currentConfig.nozzle_temperature, app().presetConfig.nozzle_temperature);
  await assertInStep(app);

  await failing(['getConfig'], temperature('251'));
  assert.equal(await usePlatesStore.getState().slicePlate(0), false);
  // Another selection reads everything again, and the project itself was never in doubt.
  assert.equal(useHistoryStore.getState().outOfStep, false);
  await app().chooseProcess(FINE);
  await assertInStep(app);
  assert.equal(await usePlatesStore.getState().slicePlate(0), true);
});

test('a restart ends a pick that waits for an answer', async () => {
  const { app, withPrinterProfileSelection, stopAppStartup } = await edited();
  const before = app();
  let answer;
  globalThis.__app.choose = new Promise(resolve => { answer = resolve; });
  const picked = withPrinterProfileSelection({ printer: V01 }).catch(() => false);
  while (!globalThis.__app.questions.length) await tick();
  stopAppStartup();
  answer(true);
  assert.equal(await picked, false);
  assert.deepEqual([app().selectedPrinter, app().currentConfig, app().isSelectingPreset], [V24, before.currentConfig, false]);
});

test('an edit cut off by a restart leaves no error and does not block the next session, and one that waits is not made', async () => {
  const edits = {
    applyOptionChange: app => app().applyOptionChange('wall_loops', '8', 'print'),
    resetOption: app => app().resetOption('wall_loops', 'print'),
    applyFixes: app => app().applyFixes('yes'),
    chooseProcess: app => app().chooseProcess(FINE),
  };
  for (const [name, edit] of Object.entries(edits)) {
    const { app, useAppStore, useHistoryStore, stopAppStartup } = await start();
    useAppStore.setState({ pendingFixes: [{ reason: 'Test', yes: { wall_loops: '3' }, no: {} }] });
    const { call } = core;
    let stop, reach;
    const reached = new Promise(resolve => { reach = resolve; });
    // The calls of a stopped engine fail.
    core.call = () => { reach(); return new Promise((_, reject) => { stop = () => reject(new Error('The engine was stopped')); }); };
    const cut = edit(app);
    const waiting = app().applyOptionChange('wall_loops', '9', 'print');
    await reached;
    stopAppStartup();
    core.call = async op => { throw new Error(`The engine was stopped: ${op}`); };
    stop();
    await Promise.all([cut, waiting]).finally(() => { core.call = call; });
    assert.deepEqual([app().engineError, useHistoryStore.getState().settingsOutOfStep, useHistoryStore.getState().outOfStep], [null, false, false], name);
    assert.notEqual((await native()).wall_loops, '9', name);
  }
});

test('the notes stay with the project and never get into a preset', async () => {
  const { app, side, withPrinterProfileSelection, loadUserPresets } = await start();
  await app().applyOptionChange('notes', 'For Ann; two copies', 'print');
  await app().chooseProcess(FINE);
  await app().applyOptionChange('wall_loops', '6', 'print');
  await app().saveCurrentUserPreset('process', 'Mine');
  assert.deepEqual((await loadUserPresets()).map(({ values }) => values), [{ wall_loops: '6' }]);
  assert.equal(app().engineError, null);
  // They are no change to ask about.
  assert.equal(await withPrinterProfileSelection({ printer: V01 }), true);
  assert.deepEqual(side.questions, []);
  await app().choosePrinter(V24);
  assert.equal(app().currentConfig.notes, 'For Ann; two copies');
  await assertInStep(app);
  await app().resetOption('notes', 'print');
  assert.equal(app().currentConfig.notes, app().presetConfig.notes);
  await app().selectUserPreset('process', 'Mine');
  assert.equal(app().currentConfig.notes, app().presetConfig.notes);
  await assertInStep(app);
});

test('a pick that is overtaken while its brand loads asks nothing and changes nothing', async () => {
  const stores = await start({}, [preset('printer', 'Mine', V24, { printable_height: '275' })]);
  const { app, side } = stores;
  stores.usePrinterConnectionStore.setState({ printers: [device('a', 'Mine', PLA), device('b', V01, PETG), device('c', V01, PLA)] });
  assert.equal(await pickDevices(stores, 'a'), 'a');
  await app().applyOptionChange('printable_height', '123', 'printer');
  await app().applyOptionChange('wipe_tower_x', '235', 'print');
  const before = app();
  for (const [last, questions] of [['a', 0], ['c', 1]]) {
    const release = hold('resolvePreset');
    const picked = pickDevices(stores, 'b');
    await tick();
    const next = pickDevices(stores, last);
    await tick();
    release();
    await picked;
    assert.equal(await next, last);
    assert.equal(side.questions.length, questions);
    if (last === 'a') assert.deepEqual([app().currentConfig, app().printerOverrides], [before.currentConfig, before.printerOverrides]);
    else assert.equal(app().selectedPrinter, V01);
    await assertInStep(app);
  }
});

test('choosing a device, another one and the first again ends with the first', async () => {
  const stores = await start();
  stores.usePrinterConnectionStore.setState({ printers: [device('a', V24, PETG), device('b', V01, PETG)] });
  assert.equal(await pickDevices(stores, 'a', 'b', 'a'), 'a');
  assert.deepEqual([stores.app().selectedPrinter, stores.app().selectedFilaments], [V24, [PETG]]);
});

test('when a failed switch cannot be taken back either, nothing is sliced until a selection works', async () => {
  const stores = await start();
  const { app, side, useAppStore, useHistoryStore, withPrinterProfileSelection, getExportGcodePayload, exportPlateSlicedFile } = stores;
  await loadBoxes(stores, [10, 10, 5]);
  await app().applyOptionChange('wall_loops', '8', 'print');
  const { call, slice } = core;
  let slices = 0;
  useAppStore.setState(slicedResult());
  core.call = (op, args) => {
    if (op === 'evaluateRules') throw new Error('rules failed');
    if (op === 'selectPresets' && args.printer === V24) throw new Error('no way back');
    return call(op, args);
  };
  core.slice = options => { slices++; return slice(options); };
  try {
    await assert.rejects(withPrinterProfileSelection({ printer: V01 }), /rules failed/);
    core.call = call;
    assert.equal(useHistoryStore.getState().settingsOutOfStep, true);
    // The slice from before is not exported or sent either.
    assert.equal(await getExportGcodePayload(), undefined);
    await exportPlateSlicedFile();
    assert.deepEqual(side.toasts.slice(-2).map(([message]) => /failed halfway/.test(message)), [true, true]);
    await app().startSlice();
    assert.equal(slices, 0);
    await app().choosePrinter(V01);
    assert.equal(useHistoryStore.getState().settingsOutOfStep, false);
    await assertInStep(app);
    await app().startSlice();
    assert.equal(slices, 1);
  } finally { Object.assign(core, { call, slice }); }
});

test('a switch fails when the calibration on the plate cannot be read', async () => {
  const stores = await start();
  const { app, withPrinterProfileSelection } = stores;
  await calibrate(stores);
  const before = app();
  const { call } = core;
  core.call = async (op, args) => { if (op === 'getCalibration') throw new Error('timeout'); return call(op, args); };
  try { await assert.rejects(withPrinterProfileSelection({ printer: V01 }), /timeout/); }
  finally { core.call = call; }
  assert.equal(app().selectedPrinter, V24);
  assert.deepEqual([app().currentConfig, app().calibrationChanges], [before.currentConfig, before.calibrationChanges]);
  await assertInStep(app);
});

test('a filament that is not for the process gives way, and is no longer offered once the process changes', async () => {
  const only = preset('filament', 'Standard only', PLA, { compatible_prints: `"${STANDARD}"`, nozzle_temperature: '257' });
  const { app, side, compatibleUserPresets } = await startup({ 'orca.lastSetup': { printer: V24, process: FINE, filaments: ['Standard only', PETG] } }, [only]);
  assert.deepEqual([app().selectedProcess, app().selectedFilaments], [FINE, [PLA, PETG]]);
  assert.match(side.toasts[0][0], /: Standard only$/);
  assert.deepEqual(await compatibleUserPresets('filament', app()), []);
  await app().chooseProcess(STANDARD);
  assert.deepEqual(await compatibleUserPresets('filament', app()), ['Standard only']);
});

test('another process replaces only the filaments that do not fit it, and names them', async () => {
  const only = preset('filament', 'Standard only', PLA, { compatible_prints_condition: 'layer_height==0.2', nozzle_temperature: '257' });
  for (const way of ['choose', 'parent']) {
    const { app, side, changeParent } = await start({}, [only, preset('process', 'Mine', STANDARD, { wall_loops: '5' })]);
    if (way === 'parent') await app().selectUserPreset('process', 'Mine');
    await app().selectUserPreset('filament', 'Standard only', 0);
    await app().addFilamentSlot(PETG);
    await app().setSlotColor(0, '#FF0000');
    for (const slot of [0, 1]) await app().applyOptionChange('nozzle_temperature', `26${slot}`, 'filament', undefined, slot);
    side.toasts.length = 0;
    if (way === 'choose') await app().chooseProcess(FINE);
    else assert.equal(await changeParent(app().userPresets[1], FINE), true);
    assert.equal(app().engineError, null, way);
    assert.deepEqual(app().selectedFilaments, [PLA, PETG], way);
    assert.match(side.toasts.at(-1)[0], /does not fit this process: Standard only$/, way);
    const plain = slots(app().presetConfig, 'nozzle_temperature')[0];
    assert.deepEqual(slots(app().currentConfig, 'nozzle_temperature'), [plain, '261'], way);
    assert.equal(slots(app().currentConfig, 'filament_colour')[0], '#FF0000', way);
    await assertInStep(app);
  }
});

test('one damaged filament of a saved setup gives way alone', async () => {
  const { app, side } = await startup({ 'orca.lastSetup': { printer: V01, process: STANDARD, filaments: [PETG, 'Loop'] } }, [preset('filament', 'Loop', 'Loop')]);
  assert.deepEqual([app().selectedPrinter, app().selectedFilaments], [V01, [PETG, PLA]]);
  assert.match(side.toasts[0][0], /: Loop$/);
  await assertInStep(app);
});

test('a printer starts with its configured process', async () => {
  const { app } = await start();
  await app().choosePrinter('Voron 2.4 300 0.2 nozzle');
  assert.equal(app().engineError, null);
  assert.equal(app().selectedProcess, app().currentConfig.default_print_profile);
  await assertInStep(app);
});

test('no device is chosen when another printer than its own is selected', async () => {
  const stores = await start();
  const { app, usePrinterConnectionStore } = stores;
  const chosen = () => usePrinterConnectionStore.getState().selectedPrinterId;
  usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA)] });
  assert.equal(await pickDevices(stores, 'a'), 'a');
  await app().choosePrinter(V01);
  assert.equal(chosen(), null);

  // Its brand cannot be loaded at the start of the app.
  const saved = { state: { printers: [{ ...device('x', 'Not loaded', PETG), vendor: 'BBL' }], selectedPrinterId: 'x' }, version: 2 };
  const offline = await startup({ 'orca-printers': saved });
  assert.match(offline.side.toasts[0][0], /could not be restored/);
  assert.deepEqual([offline.app().selectedPrinter, offline.usePrinterConnectionStore.getState().selectedPrinterId], [V24, null]);
});

test('volumes entered by hand stay between slots that keep their filament and colour, and the others are named', async () => {
  const stores = await start();
  const { app, side } = stores;
  const spools = (id, printer, colours) => ({ ...device(id, printer), filamentPresets: [PLA, PETG], filamentColors: colours, filamentTypes: ['PLA', 'PETG'] });
  stores.usePrinterConnectionStore.setState({ printers: [spools('a', V24, ['#112233', '#445566']), spools('b', V01, ['#112233', '#445566']), spools('c', V24, ['#112233', '#FFFFFF'])] });
  await pickDevices(stores, 'a');
  await app().applyOptionChange('flush_volumes_matrix', '0,111,222,0', 'filament', undefined, null);
  await app().applyOptionChange('flush_multiplier', '0.75', 'filament', undefined, null);
  assert.equal(await pickDevices(stores, 'b'), 'b');
  assert.deepEqual([app().currentConfig.flush_volumes_matrix, app().currentConfig.flush_multiplier, side.toasts], ['0,111,222,0', '0.75', []]);
  assert.equal(await pickDevices(stores, 'c'), 'c');
  assert.ok(volumes(app().currentConfig).every(volume => ![111, 222].includes(volume)));
  assert.match(side.toasts[0][0], /: Flushing volumes$/);
  await assertInStep(app);
});

test('undoing the removal of a slot on another printer calculates the volumes for the filament that takes its place', async () => {
  const stores = await start({}, [preset('filament', 'Only on the 2.4', 'Generic ABS @System', { compatible_printers: `"${V24}"` })]);
  const { app, withPrinterProfileSelection, useHistoryStore } = stores;
  await loadBoxes(stores, [20]);
  await app().addFilamentSlot(PETG);
  await app().addFilamentSlot('Only on the 2.4');
  await app().applyOptionChange('flush_volumes_matrix', '0,111,222,333,0,444,555,666,0', 'print');
  await app().removeFilamentSlot(2);
  await withPrinterProfileSelection({ printer: V01 });
  assert.equal(await useHistoryStore.getState().undo(), true);
  assert.notEqual(app().selectedFilaments[2], 'Only on the 2.4');
  // Those between the filaments that stay are the user's.
  const volumes = app().currentConfig.flush_volumes_matrix.split(',').map(Number);
  assert.deepEqual([volumes[1], volumes[3]], [111, 333]);
  for (const [index, old] of [[2, 222], [5, 444], [6, 555], [7, 666]]) assert.notEqual(volumes[index], old, `volume ${index}`);
  await assertInStep(app);
});

test('a new slot starts with the values of its own preset', async () => {
  const { app, withPrinterProfileSelection } = await start();
  await app().applyOptionChange('nozzle_temperature', '234', 'filament', undefined, 0);
  await app().addFilamentSlot();
  await app().chooseFilament(PETG, 1);
  const own = slots(app().presetConfig, 'nozzle_temperature');
  assert.notEqual(own[0], own[1]);
  assert.deepEqual(slots(app().currentConfig, 'nozzle_temperature'), ['234', own[1]]);
  await withPrinterProfileSelection({ printer: V01 });
  assert.deepEqual(slots(app().currentConfig, 'nozzle_temperature'), ['234', own[1]]);
  await assertInStep(app);
});

test('another parent for the selected printer is a switch: it asks, ends the calibration and is stored only when it worked', async () => {
  const machine = { ...preset('printer', 'Mine', V24, { printable_height: '90' }), id: 'mine' };
  const stores = await start({}, [machine]);
  const { app, side, changeParent, loadUserPresets } = stores;
  await app().selectUserPreset('printer', 'Mine');
  await app().applyOptionChange('wall_loops', '6', 'print');
  await calibrate(stores);
  const parent = async () => [app().userPresets[0].inherits, (await loadUserPresets())[0].inherits];
  side.choose = false;
  assert.equal(await changeParent(app().userPresets[0], 'Voron 0.1 0.2 nozzle'), false);
  assert.deepEqual(await parent(), [V24, V24]);
  side.choose = true;
  assert.equal(await changeParent(app().userPresets[0], 'Voron 0.1 0.2 nozzle'), true);
  assert.equal(side.questions.length, 2);
  assert.deepEqual(await parent(), Array(2).fill('Voron 0.1 0.2 nozzle'));
  assert.deepEqual([app().selectedPrinter, app().currentConfig.nozzle_diameter, app().currentConfig.printable_height, app().currentConfig.wall_loops], ['Mine', '0.2', '90', '6']);
  assert.ok(app().processes.some(p => p.name === app().selectedProcess));
  assert.equal(await calibrationMode(), null);
  await assertInStep(app);
});

test('another parent for a printer that another tab renamed stays with that preset, also when another has its name now', async () => {
  const machine = (id, height) => ({ ...preset('printer', 'Mine', V24, { printable_height: height }), id });
  const { app, changeParent, transactPresetStorage, loadUserPresets } = await start({}, [machine('mine', '90')]);
  await app().selectUserPreset('printer', 'Mine');
  await transactPresetStorage(state => { state.presets[0].name = 'Origin'; state.presets.push(machine('other', '280')); });
  assert.equal(await changeParent(app().userPresets[0], 'Voron 0.1 0.2 nozzle'), true);
  assert.deepEqual([app().selectedPrinter, app().selectedUserPresets.printer.id, app().selectedUserPresets.printer.system],
    ['Origin', 'mine', 'Voron 0.1 0.2 nozzle']);
  assert.equal(app().currentConfig.printable_height, '90');
  await app().applyOptionChange('printable_height', '91', 'printer');
  await app().saveCurrentUserPreset('printer', app().selectedPrinter);
  assert.deepEqual((await loadUserPresets()).map(({ name, inherits, values }) => [name, inherits, values.printable_height]),
    [['Origin', 'Voron 0.1 0.2 nozzle', '91'], ['Mine', V24, '280']]);
  await assertInStep(app);
});

test('another parent for the selected process keeps the changes that are not saved', async () => {
  const { app, side, changeParent } = await start({}, [preset('process', 'Mine', STANDARD, { wall_loops: '5' })]);
  await app().selectUserPreset('process', 'Mine');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  assert.equal(await changeParent(app().userPresets[0], FINE), true);
  assert.deepEqual(side.questions, []);
  assert.deepEqual([app().selectedProcess, app().currentConfig.layer_height, app().currentConfig.wall_loops], ['Mine', '0.14', '5']);
  assert.equal(app().selectedUserPresets.process.system, FINE);
  // Everything else is what the new parent has.
  const { config } = await core.call('getPresetConfig', { kind: 'process', name: FINE }).then(config => ({ config }));
  assert.equal(app().currentConfig.outer_wall_speed, config.outer_wall_speed);
  await assertInStep(app);
});

test('another parent that is for another printer gives way to a preset that fits, and is stored', async () => {
  for (const [kind, system, parent] of [['process', STANDARD, '0.20mm Standard @BBL X1C'], ['filament', PLA, 'Bambu PLA Basic @BBL X1C']]) {
    const stores = await start({}, [preset(kind, 'Mine', system, kind === 'process' ? { wall_loops: '5' } : { nozzle_temperature: '233' })]);
    const { app, side, changeParent, loadUserPresets, compatibleUserPresets } = stores;
    await side.loadVendors(['BBL']);
    await app().addFilamentSlot(PETG);
    await app().selectUserPreset(kind, 'Mine', 0);
    await app().applyOptionChange('layer_height', '0.14', 'print');
    await app().applyOptionChange('nozzle_temperature', '251', 'filament', undefined, 1);
    side.toasts.length = 0;
    assert.equal(await changeParent(app().userPresets[0], parent), true);
    assert.deepEqual([app().userPresets[0].inherits, (await loadUserPresets())[0].inherits], [parent, parent]);
    assert.match(side.toasts[0][0], /does not fit this printer: Mine$/);
    assert.deepEqual([app().selectedPrinter, app().selectedProcess, app().selectedFilaments], [V24, STANDARD, [kind === 'filament' ? 'Bambu PLA Basic @System' : PLA, PETG]]);
    assert.deepEqual([app().currentConfig.layer_height, slots(app().currentConfig, 'nozzle_temperature')[1]], ['0.14', '251']);
    assert.deepEqual(await compatibleUserPresets(kind, app()), []);
    await assertInStep(app);
  }
});

test('a preset that another tab deleted leaves the list when it is given another parent', async () => {
  for (const [kind, system, parent] of [['process', STANDARD, FINE], ['filament', PLA, PETG], ['printer', V24, V01]]) {
    const { app, changeParent, transactPresetStorage } = await start({}, [preset(kind, 'Mine', system, kind === 'process' ? { wall_loops: '5' } : {})]);
    await app().selectUserPreset(kind, 'Mine', 0);
    const before = app();
    await transactPresetStorage(state => { state.presets = []; });
    await assert.rejects(changeParent(app().userPresets[0], parent), /deleted/);
    assert.deepEqual(app().userPresets, [], kind);
    const { selectedPrinter, selectedProcess, selectedFilaments: [filament] } = app();
    assert.deepEqual([selectedPrinter, selectedProcess, filament], [V24, STANDARD, PLA], kind);
    assert.equal(app().currentConfig.wall_loops, before.currentConfig.wall_loops);
    await assertInStep(app);
  }
});

test('a copy of a preset for another printer is made but not selected', async () => {
  const { app, side, withPrinterProfileSelection, compatibleUserPresets } = await start({}, [preset('process', 'Draft', STANDARD, { wall_loops: '9' })]);
  await side.loadVendors(['BBL']);
  await withPrinterProfileSelection({ printer: X1C });
  const before = app();
  side.toasts.length = 0;
  await app().duplicateUserPresetAction('process', 'Draft', 'Copy');
  assert.deepEqual(app().userPresets.map(p => p.name), ['Draft', 'Copy']);
  assert.equal(app().selectedProcess, before.selectedProcess);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  assert.match(side.toasts[0][0], /'Copy' was created.*was not selected/);
  await assertInStep(app);
});

// ---- Starting the app

test('a saved setup whose presets are gone starts with the defaults and says so', async () => {
  for (const [saved, printer] of [
    [{ printer: V01, process: STANDARD, filaments: ['Gone filament', PETG], filamentColors: ['#112233', '#445566'] }, V01],
    [{ printer: 'Gone printer', process: 'Gone', filaments: ['Gone filament'] }, V24],
  ]) {
    const { app, side } = await startup({ 'orca.lastSetup': saved });
    assert.equal(app().isEngineReady, true, app().engineError);
    assert.equal(app().engineError, null);
    assert.equal(app().selectedPrinter, printer);
    assert.match(side.toasts[0][0], printer === V01 ? /^Not carried over.*Gone filament/ : /could not be restored.*Gone printer/);
    if (printer === V01) {
      assert.deepEqual(app().selectedFilaments, [PLA, PETG]);
      assert.equal(app().currentConfig.filament_colour, '#112233;#445566');
    }
    await assertInStep(app);
  }
});

test('a saved setup starts with the defaults for presets that do not fit, and with their materials', async () => {
  const machine = preset('printer', 'My Voron', V01, { printable_height: '91' });
  const draft = preset('process', 'Only 2.4', STANDARD, { wall_loops: '8', compatible_printers: `"${V24}"` });
  const { app, side } = await startup({ 'orca.lastSetup': { printer: 'My Voron', process: 'Only 2.4', filaments: ['Gone filament', PETG, PLA],
    filamentTypes: ['ABS', 'PETG', 'PLA-CF'], filamentColors: ['#112233', 25] } }, [machine, draft]);
  assert.equal(app().isEngineReady, true);
  assert.equal(app().engineError, null);
  assert.deepEqual([app().selectedPrinter, app().currentConfig.printable_height], ['My Voron', '91']);
  assert.notEqual(app().selectedProcess, 'Only 2.4');
  assert.equal(app().currentConfig.wall_loops, app().presetConfig.wall_loops);
  assert.deepEqual(app().selectedFilaments, [PLA, PETG, PLA]);
  // The first slot holds PLA now, whatever the lost preset was. The material of the third was changed by hand.
  assert.equal(app().currentConfig.filament_type, 'PLA;PETG;PLA-CF');
  assert.equal(app().currentConfig.filament_colour.split(';')[0], '#112233');
  assert.equal(side.toasts.length, 1);
  assert.match(side.toasts[0][0], /Only 2\.4, Gone filament/);
  await assertInStep(app);
});

test('a saved setup comes back, also with renamed system presets and user presets', async () => {
  const mine = preset('process', 'My process', STANDARD, { wall_loops: '5' });
  const { app, side } = await startup({ 'orca.lastSetup': { printer: V01, vendor: 'Voron', process: 'My process', filaments: ['Elegoo ABS'] } }, [mine]);
  assert.deepEqual(side.toasts, []);
  assert.equal(app().selectedPrinter, V01);
  assert.equal(app().selectedProcess, 'My process');
  assert.deepEqual(app().selectedFilaments, ['Elegoo ABS @System']);
  assert.equal(app().currentConfig.wall_loops, '5');
});

test('renaming or deleting a preset updates the printers saved with it', async () => {
  const machine = preset('printer', 'My Voron', V01, { machine_start_gcode: 'MINE' });
  const spool = preset('filament', 'My PETG', PETG, { nozzle_temperature: '251' });
  const { app, usePrinterConnectionStore } = await start({}, [machine, spool]);
  usePrinterConnectionStore.getState().savePrinter(device('a', 'My Voron', 'My PETG'));
  usePrinterConnectionStore.setState({ selectedPrinterId: null });
  // Another tab adds a printer meanwhile.
  const { name } = usePrinterConnectionStore.persist.getOptions();
  const stored = JSON.parse(localStorage.getItem(name));
  stored.state.printers.push(device('b', V24, PLA));
  localStorage.setItem(name, JSON.stringify(stored));
  await app().renameUserPresetAction('printer', 'My Voron', 'Renamed Voron');
  await app().renameUserPresetAction('filament', 'My PETG', 'Renamed PETG');
  assert.deepEqual(JSON.parse(localStorage.getItem(name)).state.printers.map(p => [p.id, p.preset]), [['a', 'Renamed Voron'], ['b', V24]]);
  const saved = () => usePrinterConnectionStore.getState().printers[0];
  assert.deepEqual([saved().preset, saved().filamentPresets], ['Renamed Voron', ['Renamed PETG']]);
  await app().deleteUserPresetAction('printer', 'Renamed Voron');
  await app().deleteUserPresetAction('filament', 'Renamed PETG');
  assert.deepEqual([saved().preset, saved().filamentPresets], [V01, [PETG]]);
});

// ---- Project settings: flushing volumes and the prime tower

const volumes = config => config.flush_volumes_matrix.split(',').map(Number);

test('flushing volumes follow the colours and slots until edited by hand', async () => {
  const { app } = await start();
  await app().addFilamentSlot(PLA);
  await app().setSlotColor(0, '#000000');
  await app().setSlotColor(1, '#FFFFFF');
  const [, toWhite, toBlack] = volumes(app().currentConfig);
  assert.ok(toWhite > 3 * toBlack && toBlack > 0, app().currentConfig.flush_volumes_matrix);
  await app().setSlotColor(1, '#000000');
  assert.equal(volumes(app().currentConfig)[1], 60);

  await app().applyOptionChange('flush_volumes_matrix', '0,111,222,0', 'filament', undefined, null);
  await app().setSlotColor(1, '#FFFFFF');
  assert.deepEqual(volumes(app().currentConfig), [0, 111, 222, 0]);
  await app().addFilamentSlot(PETG);
  const three = volumes(app().currentConfig);
  assert.deepEqual([three.length, three[1], three[3]], [9, 111, 222]);
  await app().chooseProcess('0.12mm Fine @Voron');
  assert.deepEqual(volumes(app().currentConfig), three);
  await app().removeFilamentSlot(0);
  assert.deepEqual(volumes(app().currentConfig), [0, three[5], three[7], 0]);
  assert.equal('flush_volumes_matrix' in { ...app().processOverrides, ...app().filamentOverrides }, false);
  await assertInStep(app);
});

test('calculated flushing volumes follow every setting they depend on, and those entered by hand survive the project file', async () => {
  const stores = await start();
  const { app } = stores;
  await app().addFilamentSlot(PLA);
  await app().setSlotColor(0, '#000000');
  await app().setSlotColor(1, '#FFFFFF');
  const before = volumes(app().currentConfig);
  await app().applyOptionChange('nozzle_volume', String(Number(app().currentConfig.nozzle_volume) + 50), 'printer', 0);
  assert.deepEqual(volumes(app().currentConfig), before.map(volume => volume && volume + 50));
  await app().applyOptionChange('filament_is_support', '1', 'filament', undefined, 1);
  assert.equal(volumes(app().currentConfig)[1], 230);
  await assertInStep(app);

  await loadBoxes(stores, [10, 10, 5]);
  const reopen = async () => {
    await core.call('saveProject', { path: '/out/flush.3mf' });
    assert.equal(await app().openProjectFile(new File([core.readFile('/out/flush.3mf')], 'flush.3mf')), true);
  };
  await reopen();
  await app().applyOptionChange('filament_is_support', '0', 'filament', undefined, 1);
  assert.deepEqual(volumes(app().currentConfig), before.map(volume => volume && volume + 50), 'still calculated');
  await app().applyOptionChange('flush_volumes_matrix', '0,111,222,0', 'filament', undefined, null);
  await reopen();
  await app().setSlotColor(1, '#FF0000');
  assert.deepEqual(volumes(app().currentConfig), [0, 111, 222, 0]);
  await assertInStep(app);
});

test('a flushing multiplier of 0 stays, and another nozzle starts with 1', async () => {
  const { app, side, withPrinterProfileSelection } = await start();
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('flush_multiplier', '0', 'filament', undefined, null);
  await side.loadVendors(['BBL']);
  await withPrinterProfileSelection({ printer: H2D });
  assert.equal(app().currentConfig.flush_multiplier, '0,1');
  await assertInStep(app);
});

test('a printer with two nozzles gets a block of volumes for each and slices', async () => {
  const stores = await start();
  const { app, side, withPrinterProfileSelection } = stores;
  await side.loadVendors(['BBL']);
  await app().addFilamentSlot(PLA);
  await app().addFilamentSlot(PETG);
  await withPrinterProfileSelection({ printer: H2D });
  assert.equal(app().engineError, null);
  assert.equal(app().selectedFilaments.length, 3);
  assert.equal(volumes(app().currentConfig).length, 2 * 3 * 3);
  assert.equal(slots(app().currentConfig, 'flush_multiplier').length, 2);
  await assertInStep(app);
  const [box] = await loadBoxes(stores, [20, 20, 5]);
  await core.call('setObjectConfig', { objectId: box.id, options: { extruder: '2' } });
  await core.slice({ gcodePath: '/out/h2d.gcode', threads: 2 });
  await withPrinterProfileSelection({ printer: V24 });
  assert.equal(volumes(app().currentConfig).length, 3 * 3);
  await core.slice({ gcodePath: '/out/v24.gcode', threads: 2 });
});

test('the prime tower of a reopened project starts anew on another bed', async () => {
  const stores = await start();
  const { app, withPrinterProfileSelection } = stores;
  await loadBoxes(stores, [10, 10, 5]);
  const { wipe_tower_x: preset } = app().currentConfig;
  await app().applyOptionChange('wipe_tower_x', '280', 'print');
  await core.call('saveProject', { path: '/out/tower.3mf' });
  assert.equal(await app().openProjectFile(new File([core.readFile('/out/tower.3mf')], 'tower.3mf')), true);
  assert.equal(app().currentConfig.wipe_tower_x, '280');
  await withPrinterProfileSelection({ printer: V01 });
  assert.equal(app().currentConfig.wipe_tower_x, preset);
  await assertInStep(app);
});

test('the place of the prime tower is never an edit, also in a project that was opened', async () => {
  const stores = await start();
  const { app, withPrinterProfileSelection } = stores;
  await loadBoxes(stores, [20]);
  await app().applyOptionChange('wipe_tower_x', '80', 'print');
  await core.call('saveProject', { path: '/out/moved.3mf' });
  assert.equal(await app().openProjectFile(new File([core.readFile('/out/moved.3mf')], 'moved.3mf')), true);
  await app().applyOptionChange('wipe_tower_x', '40', 'print');
  for (const change of [() => app().chooseProcess(FINE), () => withPrinterProfileSelection({ printer: V01 })]) {
    await change();
    assert.equal(app().presetConfig.wipe_tower_x, app().currentConfig.wipe_tower_x, `${change}`);
    await assertInStep(app);
  }
});

test('the plate type is the project\'s: it survives another process or filament, and another printer model has its own', async () => {
  const { app, side } = await start();
  await side.loadVendors(['BBL']);
  await app().choosePrinter(X1C);
  const { curr_bed_type: own } = app().currentConfig;
  await app().applyOptionChange('curr_bed_type', 'Engineering Plate', 'print');
  await app().chooseProcess('0.16mm Optimal @BBL X1C');
  await app().chooseFilament('Generic PETG', 0);
  assert.equal(app().engineError, null);
  assert.equal(app().currentConfig.curr_bed_type, 'Engineering Plate');
  assert.equal('curr_bed_type' in app().processOverrides, false);
  await assertInStep(app);
  await app().choosePrinter(V24);
  await app().choosePrinter(X1C);
  assert.equal(app().currentConfig.curr_bed_type, own);
  await assertInStep(app);
});

test('the prime tower stays with its plate when another plate is deleted, undone and redone', async () => {
  const stores = await start();
  const { app, useHistoryStore, usePlatesStore } = stores;
  await loadBoxes(stores, [20, 20, 20]);
  await usePlatesStore.getState().fetchPlates();
  await usePlatesStore.getState().addPlate();
  await usePlatesStore.getState().addPlate();
  await app().applyOptionChange('wipe_tower_x', '50,80,100', 'print');
  await useHistoryStore.getState().commitTransaction('Move prime towers');
  const x = async () => [(await native()).wipe_tower_x, app().currentConfig.wipe_tower_x];
  assert.deepEqual(await x(), ['50,80,100', '50,80,100']);
  await usePlatesStore.getState().deletePlate(0);
  assert.deepEqual(await x(), ['80,100', '80,100']);
  await useHistoryStore.getState().undo();
  assert.deepEqual(await x(), ['50,80,100', '50,80,100']);
  await useHistoryStore.getState().redo();
  assert.deepEqual(await x(), ['80,100', '80,100']);
  await app().chooseProcess('0.12mm Fine @Voron');
  assert.deepEqual(await x(), ['80,100', '80,100']);
});

// ---- Plates on another bed

/** A small box with its middle at each place, and as many plates as asked for. The last plate is active. */
async function boxesAt(stores, plates, ...places) {
  const boxes = await loadBoxes(stores, ...places.map(() => [10, 10, 2]));
  await stores.usePlatesStore.getState().fetchPlates();
  for (let i = 1; i < plates; i++) await stores.usePlatesStore.getState().addPlate();
  for (const [i, [x, y]] of places.entries()) {
    // The first model keeps the corner of its file as its place.
    await stores.usePlateStore.getState().setInstanceTransform(boxes[i].id, boxes[i].instances[0].id, { offset: i ? [x, y, 1] : [x - 5, y - 5, 0] });
  }
}

const layout = plates => plates.map(({ origin, size, instances }) => ({ origin, size, objects: instances.map(({ objectId }) => objectId) }));
/** The plates on screen are the ones the engine slices. Returns the left edge of each and the number of objects on it. */
async function assertPlates({ usePlatesStore }) {
  const { plates } = usePlatesStore.getState();
  assert.deepEqual(layout(plates), layout(await core.call('listPlates', {})));
  return plates.map(({ origin, instances }) => [Math.round(origin[0] * 10) / 10, instances.length]);
}

/** Slices a plate. Returns the middle of its walls in the file, seen from where the plate is on screen. */
async function printedAt({ app, usePlatesStore }, index) {
  assert.equal(await usePlatesStore.getState().slicePlate(index), true, app().engineError);
  const walls = [];
  let isWall = false;
  for (const line of new TextDecoder().decode(app().sliceResult.gcode).split('\n')) {
    const type = /^; ?(?:TYPE|FEATURE): ?(.*)/.exec(line);
    if (type) isWall = type[1] === 'Outer wall';
    const move = isWall && /^G1 X([\d.-]+) Y([\d.-]+) E[\d.]/.exec(line);
    if (move) walls.push([Number(move[1]), Number(move[2])]);
  }
  const { origin } = usePlatesStore.getState().plates[index];
  // The file is for the head, and on some printers the nozzle is beside its middle.
  const nozzle = app().currentConfig.extruder_offset.split(',')[0].split('x').map(Number);
  return [0, 1].map(axis => {
    const line = walls.map(point => point[axis]);
    return Math.round((Math.min(...line) + Math.max(...line)) / 2 + nozzle[axis] + origin[axis]);
  });
}

test('on another bed the objects stay, the plates move under them, and each plate is printed as shown', async () => {
  const stores = await start();
  const { app, side, usePlateStore } = stores;
  await side.loadVendors(['BBL']);
  await boxesAt(stores, 2, [60, 60], [204, 60], [435, 100]);
  const offsets = () => usePlateStore.getState().objects.map(({ instances }) => instances[0].offset);
  const before = offsets();
  const switchTo = async (name, plates, ...places) => {
    await app().choosePrinter(name);
    assert.equal(app().engineError, null);
    assert.deepEqual(await assertPlates(stores), plates, name);
    for (const [index, place] of places.entries()) assert.deepEqual(await printedAt(stores, index), place, `${name}, plate ${index + 1}`);
    assert.deepEqual(offsets(), before);
  };
  const between = [132, 60];
  await switchTo(X1C, [[0, 2], [307.2, 1]], between, [435, 100]);
  await switchTo(V24, [[0, 2], [360, 1]], between, [435, 100]);
  // The second object is on the second plate here, and the third is on none.
  await switchTo(V01, [[0, 1], [144, 1]], [60, 60], [204, 60]);
  await switchTo(V24, [[0, 2], [360, 1]], between, [435, 100]);
});

test('one plate and five follow the bed, also for a printer picked in the list of devices', async () => {
  for (const [count, small, large] of [[1, [0], [0]], [5, [0, 144, 288, 0, 144], [0, 360, 720, 0, 360]]]) {
    const stores = await start();
    stores.usePrinterConnectionStore.setState({ printers: [device('a', V24, PLA), device('b', V01, PLA)] });
    await boxesAt(stores, count, [60, 60]);
    const left = async () => (await assertPlates(stores)).map(([x]) => x);
    assert.deepEqual(await left(), large);
    await pickDevices(stores, 'b');
    assert.deepEqual(await left(), small);
    await pickDevices(stores, 'a');
    assert.deepEqual(await left(), large);
    assert.deepEqual(stores.usePlatesStore.getState().plates[0].size, [300, 300, Number(stores.app().currentConfig.printable_height)]);
  }
});

test('the plates follow an edit of the bed, its reset and a settings fix', async () => {
  const stores = await start();
  const { app, useAppStore, usePlatesStore } = stores;
  await boxesAt(stores, 2, [60, 60]);
  const second = async () => {
    await assertPlates(stores);
    const { origin, size } = usePlatesStore.getState().plates[1];
    return [Math.round(origin[0]), ...size];
  };
  const height = Number(app().currentConfig.printable_height);
  await app().applyOptionChange('printable_area', '0x0,270x0,270x270,0x270', 'printer');
  assert.deepEqual(await second(), [324, 270, 270, height]);
  await app().applyOptionChange('printable_height', '100', 'printer');
  assert.deepEqual(await second(), [324, 270, 270, 100]);
  await app().resetOption('printable_area', 'printer');
  assert.deepEqual(await second(), [360, 300, 300, 100]);
  const pendingFixes = [{ key: 'printable_area', value: '0x0,200x0,200x200,0x200', reason: '' }];
  useAppStore.setState(({ rulesState }) => ({ pendingFixes, rulesState: { ...rulesState, fixes: pendingFixes } }));
  await app().applyFixes('yes');
  assert.deepEqual(await second(), [240, 200, 200, 100]);
  // The answer to an edit that was made gets lost.
  const { call } = core;
  core.call = async (op, args) => {
    const answer = await call(op, args);
    if (op !== 'setOptions') return answer;
    core.call = call;
    throw new Error('No answer');
  };
  try { await app().applyOptionChange('printable_area', '0x0,250x0,250x250,0x250', 'printer'); } finally { core.call = call; }
  assert.match(app().engineError, /No answer/);
  assert.deepEqual(await second(), [300, 250, 250, 100]);
});

test('undo and redo keep the plates with the printer of the moment, also when they change it', async () => {
  const stores = await start();
  const { app, useHistoryStore, usePlateStore } = stores;
  await boxesAt(stores, 2, [60, 60], [435, 60]);
  const { undo, redo } = useHistoryStore.getState();
  const plates = () => assertPlates(stores);
  await app().choosePrinter(V01);
  assert.deepEqual(await plates(), [[0, 1], [144, 0]]);
  const { id, instances } = usePlateStore.getState().objects[1];
  await usePlateStore.getState().setInstanceTransform(id, instances[0].id, { offset: [204, 60, 1] });
  assert.deepEqual(await plates(), [[0, 1], [144, 1]]);
  await undo();
  assert.deepEqual(await plates(), [[0, 1], [144, 0]]);
  await app().choosePrinter(V24);
  assert.deepEqual(await plates(), [[0, 1], [360, 1]]);
  await redo();
  assert.deepEqual(await plates(), [[0, 2], [360, 0]]);

  // A switch that ends a calibration is a step of its own.
  await calibrate(stores);
  await stores.withPrinterProfileSelection({ printer: V01 });
  assert.equal(useHistoryStore.getState().currentSnapshot.description, 'Switch printer');
  const left = async () => [app().selectedPrinter, ...(await plates()).map(([x]) => x)];
  assert.deepEqual(await left(), [V01, 0, 144]);
  await undo();
  assert.deepEqual(await left(), [V24, 0, 360]);
  await redo();
  assert.deepEqual(await left(), [V01, 0, 144]);
});

test('a project for another printer comes with its plates', async () => {
  const stores = await start();
  const { app } = stores;
  await boxesAt(stores, 2, [60, 60]);
  await core.call('saveProject', { path: '/out/plates.3mf' });
  const project = new File([core.readFile('/out/plates.3mf')], 'plates.3mf');
  await app().choosePrinter(V01);
  assert.deepEqual(await assertPlates(stores), [[0, 1], [144, 0]]);
  assert.equal(await app().openProjectFile(project), true);
  assert.equal(app().selectedPrinter, V24);
  assert.deepEqual(await assertPlates(stores), [[0, 1], [360, 0]]);
});

test('a printer switch is under way until its plates are read, and a slice waits for them', async () => {
  const stores = await start();
  const { app, usePlatesStore, useChanges } = stores;
  await boxesAt(stores, 2, [204, 60]);
  const answer = hold('listPlates', true);
  const switched = stores.withPrinterProfileSelection({ printer: V01 });
  let sliced;
  try {
    await Promise.race([answer.reached, switched]);
    assert.equal(app().selectedPrinter, V01);
    assert.deepEqual([app().isSelectingPreset, useChanges.getState().pending > 0], [true, true]);
    sliced = usePlatesStore.getState().slicePlate(1);
    await tick();
    assert.equal(app().isSlicing, false);
  } finally { answer(); }
  assert.equal(await switched, true);
  assert.deepEqual(await assertPlates(stores), [[0, 0], [144, 1]]);
  assert.equal(await sliced, true, app().engineError);
});

test('a switch that fails leaves the plates where they were, also when they were read meanwhile', async () => {
  const stores = await start();
  const { app, usePlatesStore } = stores;
  await boxesAt(stores, 2, [204, 60]);
  const { call } = core;
  core.call = async (op, args) => {
    if (op !== 'evaluateRules') return call(op, args);
    core.call = call;
    await usePlatesStore.getState().fetchPlates();
    throw new Error('No answer');
  };
  try { await app().choosePrinter(V01); } finally { core.call = call; }
  assert.match(app().engineError, /No answer/);
  assert.equal(app().selectedPrinter, V24);
  assert.deepEqual(await assertPlates(stores), [[0, 1], [360, 0]]);
});

test('nothing can be sliced when the plates of another bed cannot be read, until a project is opened', async () => {
  const stores = await start();
  const { app, isInStep, usePlatesStore } = stores;
  await boxesAt(stores, 2, [60, 60]);
  await core.call('saveProject', { path: '/out/plates.3mf' });
  const { call } = core;
  core.call = async (op, args) => { if (op === 'listPlates') throw new Error('No answer'); return call(op, args); };
  try { await app().choosePrinter(V01); } finally { core.call = call; }
  assert.equal(isInStep(), false);
  assert.equal(await usePlatesStore.getState().slicePlate(0), false);
  assert.equal(await app().openProjectFile(new File([core.readFile('/out/plates.3mf')], 'plates.3mf')), true);
  assert.equal(isInStep(), true);
  assert.deepEqual(await assertPlates(stores), [[0, 1], [360, 0]]);
});

// ---- Calibration

/** The pressure advance pattern, which needs no mesh. */
const calibrate = stores => stores.runOtherCalibration('PA Calibration', { mode: 2, start: 0, end: 0.08, step: 0.005,
  extruder_id: 0, print_numbers: true, accelerations: [500], speeds: [100] }, {});

test('leaving a calibration brings back the settings from before it', async () => {
  for (const leave of [
    stores => stores.requestNewProject(),
    async ({ usePlateStore }) => {
      for (const { id } of await core.call('listObjects', {})) await usePlateStore.getState().deleteObject(id);
      await new Promise(resolve => setTimeout(resolve, 200));
    },
  ]) {
    const stores = await start();
    const { app } = stores;
    await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
    await app().applyOptionChange('wall_loops', '4', 'print');
    const before = app();
    await calibrate(stores);
    assert.equal(app().modelObjects?.length ?? stores.usePlateStore.getState().objects.length, 1);
    assert.notDeepEqual(app().currentConfig, before.currentConfig);
    // Changed by the user during the calibration: it stays.
    await app().applyOptionChange('outer_wall_speed', '33', 'print');
    await leave(stores);
    assert.deepEqual(app().currentConfig, { ...before.currentConfig, outer_wall_speed: '33' });
    assert.deepEqual(app().filamentOverrides, before.filamentOverrides);
    // A new project also clears the project notes.
    const { notes, ...processOverrides } = app().processOverrides;
    assert.deepEqual(processOverrides, { wall_loops: '4', outer_wall_speed: '33' });
    assert.deepEqual(app().printerOverrides, {});
    await assertInStep(app);
  }
});

test('a second calibration, undo and redo keep the way back to the settings from before', async () => {
  const stores = await start();
  const { app } = stores;
  const history = stores.useHistoryStore.getState;
  await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
  const before = app();
  await calibrate(stores);
  await calibrate(stores);
  const calibrating = app();
  for (let steps = 0; history().canUndo && steps < 6; steps++) await history().undo();
  assert.deepEqual(app().currentConfig, before.currentConfig);
  for (let steps = 0; history().canRedo && steps < 6; steps++) await history().redo();
  assert.deepEqual(app().currentConfig, calibrating.currentConfig);
  for (const { id } of await core.call('listObjects', {})) await stores.usePlateStore.getState().deleteObject(id);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  await assertInStep(app);
});

test('a failed calibration changes nothing', async () => {
  const stores = await start();
  const { app } = stores;
  await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
  const before = app();
  await assert.rejects(stores.withCalibrationProjectSafety('Calibration: test', async () => {
    await core.call('setOptions', { options: { pressure_advance: '0' } });
    throw new Error('no mesh');
  }));
  assert.deepEqual(app().currentConfig, before.currentConfig);
  assert.deepEqual(app().filamentOverrides, before.filamentOverrides);
  await assertInStep(app);
});

/** Runs a calibration on a box in place of its own `mesh`, which the tests cannot decode. */
async function calibrateOnBox(stores, mesh, args) {
  const { call } = core;
  core.writeFile('/models/calibration.stl', boxStl(20, 20, 50));
  core.call = (op, args) => call(op, op === 'setupCalibration' ? { ...args, meshes: { [mesh]: '/models/calibration.stl' } } : args);
  try {
    await stores.runOtherCalibration('On a box', args, {});
  } finally { core.call = call; }
}
const calibrateVfa = stores => calibrateOnBox(stores, 'vfa.drc',
  { mode: 8, start: 40, end: 200, step: 10, extruder_id: 0, nozzle_based_resize: true, vfa_layer_height: 0 });
/** This one changes settings of the printer too. */
const calibrateShaping = stores => calibrateOnBox(stores, 'ringing_tower.drc',
  { mode: 10, start: 0.1, test_model: 0, freqStartX: 15, freqEndX: 110, freqStartY: 15, freqEndY: 110, shaper_type: 'MZV' });
const calibrationMode = async () => (await core.call('getCalibration', {}))?.mode ?? null;

test('each calibration starts from the settings of the user, and undo brings back settings and mode', async () => {
  const stores = await start();
  const { app } = stores;
  const history = stores.useHistoryStore.getState;
  await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
  const before = app();
  await calibrateVfa(stores);
  const [vfa, vfaMode] = [app(), await calibrationMode()];
  assert.equal(vfa.currentConfig.spiral_mode, '1');
  await calibrate(stores);
  const [pattern, patternMode] = [app(), await calibrationMode()];
  assert.equal(pattern.currentConfig.spiral_mode, before.currentConfig.spiral_mode);
  assert.notEqual(patternMode, vfaMode);
  await history().undo();
  assert.deepEqual(app().currentConfig, vfa.currentConfig);
  assert.equal(await calibrationMode(), vfaMode);
  await history().redo();
  assert.deepEqual(app().currentConfig, pattern.currentConfig);
  assert.equal(await calibrationMode(), patternMode);
  // One that fails, here without its mesh, leaves the one before it running.
  await assert.rejects(stores.runOtherCalibration('VFA', { mode: 8, start: 40, end: 120, step: 10, extruder_id: 0 }, {}));
  assert.deepEqual(app().currentConfig, pattern.currentConfig);
  assert.equal(await calibrationMode(), patternMode);
  await stores.requestNewProject();
  assert.deepEqual({ ...app().currentConfig, notes: '' }, { ...before.currentConfig, notes: '' });
  assert.equal(await calibrationMode(), null);
  await assertInStep(app);
});

test('the settings of a calibration end with its model, also when other objects stay', async () => {
  const stores = await start();
  const { app, usePlateStore } = stores;
  await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
  const before = app();
  await calibrate(stores);
  const [{ id }] = await core.call('listObjects', {});
  await core.addModel('box.stl', boxStl());
  await usePlateStore.getState().refreshObjects();
  assert.notDeepEqual(app().currentConfig, before.currentConfig);
  await usePlateStore.getState().deleteObject(id);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await core.call('listObjects', {})).length, 1);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  await assertInStep(app);
});

test('after a calibration every slot has its own value back, except the one the user changed meanwhile', async () => {
  const stores = await start();
  const { app } = stores;
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
  await app().applyOptionChange('pressure_advance', '0.062', 'filament', undefined, 1);
  await calibrate(stores);
  await app().applyOptionChange('pressure_advance', '0.081', 'filament', undefined, 1);
  await stores.requestNewProject();
  assert.deepEqual(slots(app().currentConfig, 'pressure_advance').map(Number), [0.043, 0.081]);
  await assertInStep(app);
});

test('what a calibration changed in a slot ends when the slot gets another preset', async () => {
  const mine = preset('filament', 'Mine', PETG, { enable_pressure_advance: '1', pressure_advance: '0' });
  const stores = await start({}, [mine]);
  const { app } = stores;
  await app().addFilamentSlot(PLA);
  for (const slot of [0, 1]) await app().applyOptionChange('pressure_advance', `0.04${slot}`, 'filament', undefined, slot);
  await calibrate(stores);
  await app().selectUserPreset('filament', 'Mine', 0);
  await stores.requestNewProject();
  assert.deepEqual(app().selectedFilaments, ['Mine', PLA]);
  assert.deepEqual(slots(app().currentConfig, 'pressure_advance').map(Number), [0, 0.041]);
  await assertInStep(app);
});

test('the flow calculator works on the filament slot that is open', async () => {
  const mine = preset('filament', 'Mine', PETG, { filament_flow_ratio: '1.04' });
  const { app, useAppStore, useCalibrationStore, loadUserPresets } = await start({}, [mine]);
  const flow = useCalibrationStore.getState;
  await app().addFilamentSlot('Mine');
  await app().applyOptionChange('filament_flow_ratio', '0.92', 'filament', undefined, 0);
  useAppStore.setState({ activeFilamentSlot: 1 });
  flow().openDialog();
  // Another slot is opened in the settings behind it.
  useAppStore.setState({ activeFilamentSlot: 0 });
  assert.equal(flow().customOldFlow, 1.04);
  flow().setCalculatorModifier(5);
  await flow().applyCalculatedFlow();
  assert.equal(flow().errorMessage, null);
  assert.deepEqual(slots(app().currentConfig, 'filament_flow_ratio').map(Number), [0.92, 1.092]);
  assert.match(flow().calculatorMessage, /1\.0920 to user preset "Mine"/);
  assert.equal(Number((await loadUserPresets())[0].values.filament_flow_ratio.split(',')[0]), 1.092);

  // An edit that fails is not saved, and the reason stays.
  const { call } = core;
  core.call = async (op, args) => { if (op === 'setOption') throw new Error('no answer'); return call(op, args); };
  flow().setCalculatorModifier(10);
  await flow().applyCalculatedFlow();
  core.call = call;
  assert.match(flow().errorMessage, /no answer/);
  assert.match(app().engineError, /no answer/);
  assert.equal(Number((await loadUserPresets())[0].values.filament_flow_ratio.split(',')[0]), 1.092);
});

/** Removes everything on the plate, which ends a calibration. */
async function clearPlate({ usePlateStore }) {
  for (const { id } of await core.call('listObjects', {})) await usePlateStore.getState().deleteObject(id);
  await tick();
}

test('a preset saved during a calibration gets only the changes of the user, and the calibration goes on', async () => {
  const mine = [preset('process', 'Mine', STANDARD, { wall_loops: '5' }), preset('filament', 'Mine', PLA, { filament_flow_ratio: '0.98' }),
    preset('printer', 'Mine', V24, { printable_height: '90' })];
  const edits = { process: ['print', 'outer_wall_speed', '33'], filament: ['filament', 'nozzle_temperature', '231'], printer: ['printer', 'machine_max_speed_z', '7,7'] };
  const saves = {
    over: (app, kind) => app().saveCurrentUserPreset(kind, 'Mine'),
    new: (app, kind) => app().saveCurrentUserPreset(kind, 'New'),
    copy: (app, kind) => app().duplicateUserPresetAction(kind, 'Mine', 'New'),
  };
  for (const run of [calibrate, calibrateShaping]) for (const [how, save] of Object.entries(saves)) {
    const stores = await start({}, mine);
    const { app, side, loadUserPresets } = stores;
    await app().selectUserPreset('printer', 'Mine');
    await app().selectUserPreset('process', 'Mine');
    await app().selectUserPreset('filament', 'Mine', 0);
    await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
    const before = app().currentConfig;
    await run(stores);
    for (const [kind, key, value] of Object.values(edits)) await app().applyOptionChange(key, value, kind);
    const during = app();
    if (run === calibrateShaping) assert.ok('machine_max_jerk_x' in during.calibrationChanges);
    const mode = await calibrationMode();
    for (const kind of ['process', 'filament', 'printer']) {
      await save(app, kind);
      const at = `${how} ${kind}`;
      assert.equal(app().engineError, null, at);
      const { values } = (await loadUserPresets()).find(p => p.kind === kind && p.name === (how === 'over' ? 'Mine' : 'New'));
      // A filament has values for more nozzles than this printer has.
      if (kind === 'filament') for (const name in values) values[name] = values[name].split(',')[0];
      const [, key, value] = edits[kind];
      const own = mine.find(p => p.kind === kind).values;
      assert.deepEqual(values, { ...own, [key]: value, ...(kind === 'filament' && { pressure_advance: '0.043' }) }, at);
      assert.deepEqual([app().currentConfig, app().calibrationChanges, await calibrationMode()], [during.currentConfig, during.calibrationChanges, mode], at);
      await assertInStep(app);
    }
    assert.deepEqual(side.toasts.filter(([, kind]) => kind === 'error'), []);
    await clearPlate(stores);
    assert.equal(await calibrationMode(), null);
    assert.deepEqual(app().currentConfig, { ...before, ...Object.fromEntries(Object.values(edits).map(([, key, value]) => [key, value])) }, how);
    await assertInStep(app);
  }
});

test('the flow calculator saves nothing of the calibration on the plate', async () => {
  const stores = await start({}, [preset('filament', 'Mine', PETG, { filament_flow_ratio: '1.04' })]);
  const { app, useCalibrationStore, loadUserPresets } = stores;
  const flow = useCalibrationStore.getState;
  await app().chooseFilament('Mine', 0);
  const before = app().currentConfig;
  await calibrate(stores);
  const during = app().currentConfig;
  flow().openDialog();
  flow().setCalculatorModifier(5);
  await flow().applyCalculatedFlow();
  assert.equal(flow().errorMessage, null);
  const [{ values }] = await loadUserPresets();
  assert.deepEqual([Object.keys(values), values.filament_flow_ratio.split(',')[0]], [['filament_flow_ratio'], '1.092']);
  assert.deepEqual(app().currentConfig, { ...during, filament_flow_ratio: '1.092' });
  await clearPlate(stores);
  assert.deepEqual(app().currentConfig, { ...before, filament_flow_ratio: '1.092' });
  await assertInStep(app);
});

test('a calibration is one undo step, and none when it fails', async () => {
  for (const box of [false, true]) {
    const stores = await start();
    const { app, useHistoryStore } = stores;
    const history = useHistoryStore.getState;
    await (box ? loadBoxes(stores, [20]) : history().initHistory());
    const steps = () => history().past.map(({ description }) => description);
    const past = steps();
    const { description } = history().currentSnapshot;
    await app().applyOptionChange('wall_loops', '7', 'print');
    const before = app().currentConfig;
    await assert.rejects(stores.withCalibrationProjectSafety('Broken', async () => { throw new Error('no mesh'); }));
    assert.deepEqual([steps(), history().currentSnapshot.description, history().canUndo], [past, description, box]);
    await calibrate(stores);
    assert.deepEqual(steps(), [...past, description]);
    const during = app().currentConfig;
    assert.equal(await history().undo(), true);
    assert.deepEqual([(await core.call('listObjects', {})).map(o => o.name), history().canUndo, await calibrationMode()], [box ? ['box0.stl'] : [], box, null]);
    assert.deepEqual(app().currentConfig, before);
    assert.equal(await history().redo(), true);
    assert.deepEqual(app().currentConfig, during);
    await assertInStep(app);
  }
});

test('after a calibration no edit is left that equals the preset, and the rules are those of the settings', async () => {
  const stores = await start();
  const { app } = stores;
  await app().addFilamentSlot(PLA);
  await app().applyOptionChange('enable_pressure_advance', app().currentConfig.enable_pressure_advance.startsWith('1') ? '0' : '1', 'filament', undefined, 1);
  await app().applyOptionChange('brim_type', 'outer_only', 'print');
  await calibrate(stores);
  await app().resetOption('enable_pressure_advance', 'filament', undefined, true);
  // The pattern has no brim, and an edit evaluates the rules.
  await app().applyOptionChange('wall_loops', '7', 'print');
  await app().resetOption('wall_loops', 'print');
  assert.equal(app().rulesState.fields.brim_width.enabled, false);
  await clearPlate(stores);
  assert.deepEqual([app().filamentOverrides, app().processOverrides], [{}, { brim_type: 'outer_only' }]);
  assert.equal(app().rulesState.fields.brim_width.enabled, true);
  await assertInStep(app);
});

test('switching the printer ends a calibration first and takes only the changes of the user along', async () => {
  for (const choose of [true, 'alternative']) {
    const stores = await start();
    const { app, side, withPrinterProfileSelection } = stores;
    await app().applyOptionChange('pressure_advance', '0.043', 'filament', undefined, 0);
    await app().applyOptionChange('outer_wall_acceleration', '1234', 'print');
    await calibrate(stores);
    await core.addModel('box.stl', boxStl());
    await stores.usePlateStore.getState().refreshObjects();
    side.choose = choose;
    side.toasts.length = 0;
    await withPrinterProfileSelection({ printer: V01 });
    assert.match(side.toasts[0][0], /: Calibration$/);
    // Its model and G-code are for the bed of the other printer.
    assert.equal(await calibrationMode(), null);
    assert.deepEqual((await core.call('listObjects', {})).map(o => o.name), ['box.stl']);
    const changed = Object.keys(app().currentConfig).filter(key => app().currentConfig[key] !== app().presetConfig[key]);
    assert.deepEqual(changed.sort(), choose === true ? ['outer_wall_acceleration', 'pressure_advance'] : []);
    await assertInStep(app);
  }
});

test('undoing a switch that ended a calibration brings it back with its printer', async () => {
  const stores = await start();
  const { app, withPrinterProfileSelection } = stores;
  await calibrate(stores);
  const during = app();
  const mode = await calibrationMode();
  await withPrinterProfileSelection({ printer: X1C });
  assert.equal(await stores.useHistoryStore.getState().undo(), true);
  for (const key of ['selectedPrinter', 'selectedVendor', 'selectedProcess', 'selectedFilaments', 'processes', 'currentConfig', 'calibrationChanges'])
    assert.deepEqual(app()[key], during[key], key);
  assert.equal(await calibrationMode(), mode);
  assert.equal(await stores.useHistoryStore.getState().redo(), true);
  assert.deepEqual([app().selectedPrinter, app().selectedVendor, await calibrationMode()], [X1C, 'BBL', null]);
  await assertInStep(app);
});

const sliced = app => new TextDecoder().decode(app().sliceResult.gcode);
/** The tools a file selects, and the grams of each filament in it. */
const toolsUsed = gcode => [...new Set([...gcode.matchAll(/^T(\d+)/gm)].map(([, tool]) => Number(tool)))];
const gramsUsed = gcode => /; filament used \[g\] = (.*)/.exec(gcode)[1].split(',').map(Number);
/** Slices the plate and checks that all of it prints with one filament slot. */
async function assertPrintsWith({ app, usePlatesStore }, slot, message) {
  assert.equal(await usePlatesStore.getState().slicePlate(0), true, `${message}: ${app().engineError}`);
  const gcode = sliced(app);
  assert.deepEqual(gramsUsed(gcode).map(grams => grams > 0), app().selectedFilaments.map((_, i) => i === slot), message);
  assert.deepEqual(toolsUsed(gcode).filter(tool => tool !== slot), [], message);
  return gcode;
}

test('the flow test prints with the filament that is open, at its speed, and its result goes to that filament', async () => {
  for (const pass of [1, 2]) {
    const stores = await start();
    const { app, useAppStore, useCalibrationStore, useHistoryStore, useObjectListStore } = stores;
    const flow = useCalibrationStore.getState;
    await app().addFilamentSlot(PETG);
    await app().applyOptionChange('filament_max_volumetric_speed', '3', 'filament', undefined, 1);
    await app().applyOptionChange('filament_flow_ratio', '0.9', 'filament', undefined, 1);
    await app().applyOptionChange('filament_flow_ratio', '0.8', 'filament', undefined, 0);
    useAppStore.setState({ activeFilamentSlot: 1 });
    flow().openDialog();
    flow().setSelectedPass(pass);
    await flow().startCalibration();
    assert.equal(flow().errorMessage, null);
    const chips = useObjectListStore.getState().objects;
    assert.equal(chips.length, pass === 1 ? 9 : 10);
    // 3 mm³/s on lines of 0.07 mm², in pass 1 with a fifth more plastic.
    const limit = chips.map(({ config }) => Number(config.top_surface_speed));
    assert.ok(limit.every(speed => speed > 20 && speed < 45), `${limit}`);
    await assertPrintsWith(stores, 1, `pass ${pass}`);

    // The other filament is opened before the result comes in. The test keeps its own.
    useAppStore.setState({ activeFilamentSlot: 0 });
    flow().openDialog();
    assert.deepEqual([flow().calculatorSlot, flow().isSlotTested, flow().customOldFlow], [1, true, 0.9]);
    flow().chooseSlot(0);
    assert.deepEqual([flow().calculatorSlot, flow().customOldFlow], [1, 0.9]);
    flow().setCalculatorModifier(-10);
    await flow().applyCalculatedFlow();
    assert.deepEqual(slots(app().currentConfig, 'filament_flow_ratio').map(Number), [0.8, 0.81]);
    // Without the first filament the tested one is the first.
    await app().removeFilamentSlot(0);
    flow().openDialog();
    assert.deepEqual([flow().calculatorSlot, flow().isSlotTested, flow().customOldFlow], [0, true, 0.81]);
    assert.equal(await useHistoryStore.getState().undo(), true);
    flow().openDialog();
    assert.deepEqual([flow().calculatorSlot, flow().customOldFlow], [1, 0.81]);

    await clearPlate(stores);
    useAppStore.setState({ activeFilamentSlot: 0 });
    flow().openDialog();
    assert.deepEqual([flow().calculatorSlot, flow().isSlotTested], [0, false]);
    flow().setCalculatorModifier(10);
    flow().chooseSlot(1);
    assert.deepEqual([app().activeFilamentSlot, flow().calculatorSlot, flow().customOldFlow, flow().calculatedNewFlow], [1, 1, 0.81, 0.891]);
  }
});

test('every calibration prints with the filament that is open', async () => {
  const shaping = { test_model: 0, freqStartX: 15, freqEndX: 110, freqStartY: 15, freqEndY: 110, shaper_type: 'MZV' };
  const calibrations = {
    line: ['pressure_advance_test.drc', { mode: 1, start: 0, end: 0.1, step: 0.002, print_numbers: true }],
    pattern: ['', { mode: 2, start: 0, end: 0.08, step: 0.005, print_numbers: true, accelerations: [500, 1000], speeds: [100] }],
    tower: ['tower_with_seam.drc', { mode: 3, start: 0, end: 0.1, step: 0.002, print_numbers: false }],
    temperature: ['temperature_tower.drc', { mode: 6, start: 230, end: 190, step: 5, nozzle_based_resize: true }],
    volume: ['SpeedTestStructure.drc', { mode: 7, start: 5, end: 20, step: 0.5 }],
    vfa: ['vfa.drc', { mode: 8, start: 40, end: 200, step: 10, nozzle_based_resize: true, vfa_layer_height: 0 }],
    retraction: ['retraction_tower.drc', { mode: 9, start: 0, end: 2, step: 0.1 }],
    frequency: ['ringing_tower.drc', { mode: 10, start: 0.1, ...shaping }],
    damping: ['ringing_tower.drc', { mode: 11, start: 0, end: 0.5, ...shaping, freqX: 30, freqY: 30 }],
    cornering: ['ringing_tower.drc', { mode: 12, start: 1, end: 15, test_model: 0 }],
  };
  for (const [name, [mesh, args]] of Object.entries(calibrations)) {
    const stores = await start();
    const { app, useAppStore, useHistoryStore } = stores;
    await app().addFilamentSlot(PETG);
    useAppStore.setState({ activeFilamentSlot: 1 });
    await calibrateOnBox(stores, mesh, args);
    await assertPrintsWith(stores, 1, name);
    assert.equal(await useHistoryStore.getState().undo(), true, name);
    assert.equal(await useHistoryStore.getState().redo(), true, name);
    await assertPrintsWith(stores, 1, `${name}, redone`);
  }
});

test('the volumetric speed test runs at the volumes asked for, whatever the flow ratios of the filaments are', async () => {
  const volume = async slot => {
    const stores = await start();
    const { app, useAppStore } = stores;
    await app().addFilamentSlot(PLA);
    for (const [i, ratio] of ['0.8', '1'].entries()) await app().applyOptionChange('filament_flow_ratio', ratio, 'filament', undefined, i);
    useAppStore.setState({ activeFilamentSlot: slot });
    await calibrateOnBox(stores, 'SpeedTestStructure.drc', { mode: 7, start: 5, end: 20, step: 0.5 });
    const { start: first, end, step } = await core.call('getCalibration', {});
    return [first, end, step].map(speed => speed * (slot ? 1 : 0.8));
  };
  const [first, second] = [await volume(0), await volume(1)];
  first.forEach((speed, i) => assert.ok(Math.abs(speed - second[i]) < 1e-6, `${first} ${second}`));
});

// ---- Filament slots and nozzles

const J1 = 'Snapmaker J1 (0.4 nozzle)';
const U1 = 'Snapmaker U1 (0.4 nozzle)';
const extruders = async () => (await core.call('getObjectTree', {})).objects.map(({ config, volumes }) => Number(config.extruder) || volumes[0].extruder);
const countOf = app => [app().selectedFilaments.length, app().currentConfig.filament_colour.split(';').length];
const removedMessage = side => side.toasts.map(([message]) => message).filter(message => message.startsWith('Removed filaments'));

/** Four filaments on a Voron with a filament changer, and two boxes that print with the last ones. */
async function fourFilaments() {
  const stores = await start();
  const { app, side } = stores;
  await side.loadVendors(['Snapmaker']);
  for (const filament of [PETG, PLA, PETG]) await app().addFilamentSlot(filament);
  const [first, second] = await loadBoxes(stores, [20, 20, 5], [15, 15, 5]);
  await core.call('placeObjects', { objectIds: [first.id, second.id], plateIndex: 0 });
  await stores.usePlateStore.getState().setInstanceTransform(second.id, second.instances[0].id, { offset: [80, 80, 2.5] });
  await stores.useObjectListStore.getState().setObjectExtruder(first.id, 4);
  await stores.useObjectListStore.getState().setObjectExtruder(second.id, 3);
  assert.deepEqual(await extruders(), [4, 3]);
  side.toasts.length = 0;
  return stores;
}

test('a filament more than there are nozzles needs a filament changer', async () => {
  const { app, side } = await start();
  await side.loadVendors(['Snapmaker', 'BBL']);
  for (const [printer, slots] of [[J1, 2], [U1, 4], [V24, 5], [X1C, 5]]) {
    await app().choosePrinter(printer);
    assert.equal(app().selectedPrinter, printer);
    for (let i = app().selectedFilaments.length; i < 5; i++) await app().addFilamentSlot(app().selectedFilaments[0]);
    assert.deepEqual([app().engineError, countOf(app)], [null, [slots, slots]], printer);
  }
});

test('a switch to a printer with fewer nozzles removes the filaments without one, as one step', async () => {
  // With the filaments in use, or starting from those of the printer.
  for (const choose of [stores => stores.withPrinterProfileSelection({ printer: J1 }), stores => stores.app().choosePrinter(J1)]) {
    const stores = await fourFilaments();
    const { app, side, usePlatesStore } = stores;
    const history = stores.useHistoryStore.getState;
    const before = app();
    const steps = history().past.length;
    await choose(stores);
    assert.deepEqual([app().engineError, app().selectedPrinter, countOf(app)], [null, J1, [2, 2]]);
    assert.deepEqual(await extruders(), [1, 1]);
    assert.match(removedMessage(side)[0], /Removed filaments: 3, 4\./);
    assert.equal(history().past.length, steps + 1);
    await assertInStep(app);
    assert.equal(await usePlatesStore.getState().slicePlate(0), true, app().engineError);
    assert.ok(toolsUsed(sliced(app)).every(tool => tool < 2));
    const after = app().currentConfig;

    assert.equal(await history().undo(), true);
    assert.deepEqual([app().selectedPrinter, app().selectedFilaments, await extruders()], [V24, before.selectedFilaments, [4, 3]]);
    assert.deepEqual(app().currentConfig, before.currentConfig);
    assert.equal(await history().redo(), true);
    assert.deepEqual([app().selectedPrinter, app().currentConfig, await extruders()], [J1, after, [1, 1]]);
    await assertInStep(app);

    // A printer with more nozzles gets a filament for each.
    await stores.withPrinterProfileSelection({ printer: U1 });
    assert.deepEqual([app().engineError, countOf(app)], [null, [4, 4]]);
    await stores.withPrinterProfileSelection({ printer: J1 });
    assert.deepEqual([app().engineError, countOf(app)], [null, [2, 2]]);
  }
});

test('a switch that cannot remove a filament leaves the printer, the filaments and the objects', async () => {
  const stores = await fourFilaments();
  const { app, side } = stores;
  const before = app();
  const { call } = core;
  let removals = 0;
  core.call = async (op, args) => { if (op === 'removeFilamentSlot' && ++removals === 2) throw new Error('No answer'); return call(op, args); };
  try { await app().choosePrinter(J1); } finally { core.call = call; }
  assert.equal(removals, 2);
  assert.match(app().engineError, /No answer/);
  assert.deepEqual([app().selectedPrinter, app().selectedFilaments, await extruders()], [V24, before.selectedFilaments, [4, 3]]);
  assert.deepEqual(app().currentConfig, before.currentConfig);
  assert.deepEqual(removedMessage(side), []);
  assert.equal(stores.isInStep(), true);
  await assertInStep(app);
});

test('an empty project takes the filaments of the new printer without a step, and a calibration ends in the same one', async () => {
  const stores = await start();
  const { app, side } = stores;
  const history = stores.useHistoryStore.getState;
  await side.loadVendors(['Snapmaker']);
  await history().initHistory();
  for (const filament of [PETG, PLA]) await app().addFilamentSlot(filament);
  await stores.withPrinterProfileSelection({ printer: J1 });
  assert.deepEqual([countOf(app), history().canUndo], [[2, 2], false]);
  assert.match(removedMessage(side)[0], /Removed filaments: 3\./);

  await app().choosePrinter(V24);
  for (const filament of [PETG, PLA]) await app().addFilamentSlot(filament);
  stores.useAppStore.setState({ activeFilamentSlot: 2 });
  await calibrate(stores);
  const during = app();
  const steps = history().past.length;
  await app().choosePrinter(J1);
  assert.deepEqual([countOf(app), history().past.length, await calibrationMode()], [[2, 2], steps + 1, null]);
  assert.equal(await history().undo(), true);
  assert.deepEqual([app().selectedPrinter, app().currentConfig, await calibrationMode(), await extruders()], [V24, during.currentConfig, 2, [3]]);
  await assertInStep(app);
});

test('objects go to the first filament when the setup of a printer has fewer, also with a filament changer', async () => {
  const stores = await fourFilaments();
  const { app, side } = stores;
  const before = app().selectedFilaments;
  await stores.withPrinterProfileSelection({ printer: V01, filaments: [PETG, PLA] });
  assert.deepEqual([app().engineError, app().selectedFilaments, await extruders()], [null, [PETG, PLA], [1, 1]]);
  assert.match(removedMessage(side)[0], /Removed filaments: 3, 4\./);
  await assertInStep(app);
  assert.equal(await stores.useHistoryStore.getState().undo(), true);
  assert.deepEqual([app().selectedPrinter, app().selectedFilaments, await extruders()], [V24, before, [4, 3]]);
  await assertInStep(app);
});

test('a printer of the user that takes fewer filaments than the engine gives it can be selected and used', async () => {
  const mine = [preset('printer', 'One tool', J1, { nozzle_diameter: '0.4' }), preset('printer', 'Feeder', J1, { single_extruder_multi_material: '1' })];
  const stores = await start({}, mine);
  const { app, side } = stores;
  await side.loadVendors(['Snapmaker']);
  await loadBoxes(stores, [20, 20, 5]);
  for (const name of ['One tool', 'Feeder']) {
    await app().selectUserPreset('printer', name);
    assert.deepEqual([app().engineError, app().selectedPrinter, countOf(app)], [null, name, [2, 2]]);
    await app().removeFilamentSlot();
    assert.deepEqual([app().engineError, countOf(app), stores.slicePrerequisites(app(), false)], [null, [2, 2], '']);
  }
  await app().addFilamentSlot(app().selectedFilaments[0]);
  assert.deepEqual(countOf(app), [3, 3]);
});

test('a printer of the user has a filament for each of its nozzles', async () => {
  const mine = preset('printer', 'Changer', V24, { nozzle_diameter: '0.4,0.4,0.4', single_extruder_multi_material: '0' });
  const { app } = await start({}, [mine]);
  await app().chooseFilament(PETG, 0);
  await app().selectUserPreset('printer', 'Changer');
  assert.deepEqual([app().engineError, app().selectedFilaments], [null, [PETG, PETG, PETG]]);
  await app().addFilamentSlot(PLA);
  await app().removeFilamentSlot();
  assert.deepEqual([app().engineError, countOf(app)], [null, [3, 3]]);
  await assertInStep(app);
});

test('a project and a coloured model with more filaments than nozzles', async () => {
  const stores = await fourFilaments();
  const { app, side, useAppStore, usePlatesStore } = stores;
  await core.call('saveProject', { path: '/out/four.3mf' });
  const four = () => new File([core.readFile('/out/four.3mf')], 'four.3mf');
  // The project as the app made it when it still took any number of filaments.
  const filaments = Array(4).fill('Snapmaker J1 PLA');
  await core.call('selectPresets', { printer: J1, process: '0.20 Standard @Snapmaker J1 (0.4 nozzle)', filaments });
  await core.call('saveProject', { path: '/out/j1.3mf' });
  await core.call('selectPresets', { printer: V24, process: STANDARD, filaments: app().selectedFilaments });
  assert.equal(await app().openProjectFile(new File([core.readFile('/out/j1.3mf')], 'j1.3mf')), true);
  assert.deepEqual([app().selectedPrinter, countOf(app), await extruders()], [J1, [2, 2], [1, 1]]);
  assert.match(removedMessage(side)[0], /Removed filaments: 3, 4\./);
  assert.equal(stores.useHistoryStore.getState().canUndo, false);
  await assertInStep(app);

  await stores.requestNewProject();
  side.toasts.length = 0;
  await app().importModelFile(four());
  assert.deepEqual([app().engineError, app().selectedPrinter, countOf(app), await extruders()], [null, J1, [2, 2], [1, 1]]);
  assert.match(removedMessage(side)[0], /Removed filaments: 3, 4\./);
  assert.equal(await usePlatesStore.getState().slicePlate(0), true, app().engineError);
  assert.ok(toolsUsed(sliced(app)).every(tool => tool < 2));
  await assertInStep(app);
});

test('nothing is sliced while there are more filaments than nozzles', async () => {
  const stores = await start();
  const { app, usePlatesStore, slicePrerequisites } = stores;
  await loadBoxes(stores, [20, 20, 5]);
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('single_extruder_multi_material', '0', 'printer');
  assert.match(slicePrerequisites(app(), false), /one filament for each nozzle/);
  assert.equal(await usePlatesStore.getState().slicePlate(0), false);
  await app().removeFilamentSlot();
  assert.deepEqual([slicePrerequisites(app(), false), countOf(app)], ['', [1, 1]]);
  assert.equal(await usePlatesStore.getState().slicePlate(0), true, app().engineError);
});

// ---- User presets

const draft = preset('process', 'Draft', STANDARD, { wall_loops: '2' });

test('importing in one tab keeps what another tab saved', async () => {
  const { app, loadUserPresets } = await start({}, [draft]);
  const other = await loadStores();
  other.useAppStore.setState(Object.fromEntries(Object.entries(app()).filter(([, value]) => typeof value !== 'function')));
  const tab = other.useAppStore.getState;
  await app().saveCurrentUserPreset('process', 'From the first tab');
  await tab().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [preset('filament', 'Draft', PLA)] });
  const stored = [['process', 'Draft'], ['process', 'From the first tab'], ['filament', 'Draft']];
  const names = async () => (await loadUserPresets()).map(p => [p.kind, p.name]);
  assert.deepEqual(await names(), stored);

  // The tab has not seen the first one's preset, so it must not overwrite it.
  other.useAppStore.setState({ userPresets: [draft] });
  await assert.rejects(tab().saveCurrentUserPreset('process', 'From the first tab'), /already exists/);
});

test('an exported archive keeps presets of two kinds with one name', async () => {
  const { app } = await start({}, [draft, preset('filament', 'Draft', PLA, { nozzle_temperature: '201' })]);
  const archive = await app().exportDesktopArchiveAction('all');
  const fresh = await start();
  await fresh.app().importPresetBundleAction(archive);
  assert.deepEqual(fresh.app().userPresets.map(p => [p.kind, p.name]).sort(), [['filament', 'Draft'], ['process', 'Draft']]);
});

test('saving over an imported filament keeps its compatibility lists', async () => {
  const lists = { compatible_printers: `"${V24}"`, compatible_printers_condition: '', compatible_prints: '' };
  const { app, loadUserPresets } = await start({}, [preset('filament', 'Mine', PLA, { ...lists, nozzle_temperature: '215' })]);
  await app().selectUserPreset('filament', 'Mine', 0);
  await app().applyOptionChange('nozzle_temperature', '218', 'filament', undefined, 0);
  await app().saveCurrentUserPreset('filament', 'Mine');
  assert.equal(app().engineError, null);
  const [saved] = await loadUserPresets();
  assert.equal(saved.values.nozzle_temperature.split(',')[0], '218');
  for (const [key, value] of Object.entries(lists)) assert.equal(saved.values[key], value, key);
});

test('user presets for another printer are not offered', async () => {
  const { app, side, compatibleUserPresets } = await start({}, [draft, preset('filament', 'Anywhere', ''),
    preset('filament', 'Only on the 2.4', PLA, { compatible_printers: `"${V24}"` })]);
  assert.deepEqual(await compatibleUserPresets('process', app()), ['Draft']);
  assert.deepEqual(await compatibleUserPresets('filament', app()), ['Anywhere', 'Only on the 2.4']);
  await side.loadVendors(['BBL']);
  await app().choosePrinter(X1C);
  assert.deepEqual(await compatibleUserPresets('process', app()), []);
  assert.deepEqual(await compatibleUserPresets('filament', app()), ['Anywhere']);
});

test('a detached preset can be selected, one with a missing base says what to do', async () => {
  const { app } = await start({}, [preset('filament', 'Detached', '', { nozzle_temperature: '222', filament_type: 'PETG' }), preset('process', 'Orphan', 'Gone parent')]);
  await app().selectUserPreset('filament', 'Detached', 0);
  assert.equal(app().engineError, null);
  assert.deepEqual(app().selectedFilaments, ['Detached']);
  assert.equal(app().currentConfig.nozzle_temperature, '222');
  await app().selectUserPreset('process', 'Orphan');
  assert.match(app().engineError, /base preset 'Gone parent' does not exist any more/);
  assert.equal(app().selectedProcess, STANDARD);
  await assertInStep(app);
});

test('a user preset changes only settings of its kind, so switching the printer does not take the others for edits', async () => {
  const machine = preset('printer', 'My Voron', V24, { printable_height: '180', layer_height: '0.3' });
  const { app, side, withPrinterProfileSelection, PROJECT_KEYS } = await start({}, [machine, preset('process', 'Mine', STANDARD, { layer_height: '0.24', printable_height: '90' })]);
  const changed = () => Object.keys(app().currentConfig).filter(key => !PROJECT_KEYS.includes(key) && app().currentConfig[key] !== app().presetConfig[key]);
  await app().selectUserPreset('printer', 'My Voron');
  await app().selectUserPreset('process', 'Mine');
  assert.deepEqual([app().currentConfig.layer_height, app().currentConfig.printable_height], ['0.24', '180']);
  assert.deepEqual(changed(), []);
  await withPrinterProfileSelection({ printer: V01 });
  assert.deepEqual([side.questions, side.toasts], [[], []]);
  assert.deepEqual(changed(), []);
  await assertInStep(app);
});

test('deleting a preset selects its base, also when that is a user preset', async () => {
  const { app } = await start({}, [draft, preset('process', 'Child', 'Draft', { wall_loops: '6' }),
    preset('filament', 'Base PLA', PLA, { nozzle_temperature: '211' }), preset('filament', 'Child PLA', 'Base PLA', { nozzle_temperature: '212' })]);
  await app().addFilamentSlot(PETG);
  await app().selectUserPreset('process', 'Child');
  await app().selectUserPreset('filament', 'Child PLA', 1);
  await app().deleteUserPresetAction('process', 'Child');
  assert.equal(app().selectedProcess, 'Draft');
  assert.equal(app().currentConfig.wall_loops, '2');
  await app().deleteUserPresetAction('filament', 'Child PLA');
  assert.deepEqual(app().selectedFilaments, [PLA, 'Base PLA']);
  assert.equal(slots(app().currentConfig, 'nozzle_temperature')[1], '211');
  assert.equal(app().engineError, null);
});

test('a cloud sync that renames or deletes the selected presets keeps the settings', async () => {
  const cloudRef = id => ({ accountId: 'alice', id });
  const spool = { ...preset('filament', 'My PLA', PLA, { nozzle_temperature: '213' }), cloudRef: cloudRef('f') };
  const { app, loadUserPresets, transactPresetStorage } = await start({}, [{ ...draft, cloudRef: cloudRef('p') }, spool]);
  await app().selectUserPreset('process', 'Draft');
  await app().selectUserPreset('filament', 'My PLA', 0);
  const { currentConfig } = app();
  await transactPresetStorage(state => { state.presets = [{ ...draft, id: state.presets[0].id, name: 'Renamed draft', cloudRef: cloudRef('p') }]; });
  await app().applyUserPresets(await loadUserPresets());
  assert.equal(app().selectedProcess, 'Renamed draft');
  assert.deepEqual(app().selectedFilaments, [PLA]);
  assert.deepEqual(app().currentConfig, currentConfig);
  assert.deepEqual(app().filamentOverrides, { nozzle_temperature: '213' });
  await assertInStep(app);
});

// ---- Single settings

test('resetting a filament setting from the list of changes resets every slot', async () => {
  const { app } = await start();
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('nozzle_temperature', '261', 'filament', undefined, 1);
  await app().resetOption('nozzle_temperature', 'filament', undefined, true);
  assert.equal(app().currentConfig.nozzle_temperature, app().presetConfig.nozzle_temperature);
  assert.deepEqual(app().filamentOverrides, {});
});

test('a process setting stays one while a filament is open', async () => {
  const { app, useAppStore } = await start();
  await app().addFilamentSlot(PETG);
  useAppStore.setState({ activeDialog: 'filament', activeFilamentSlot: 1 });
  const { call } = core;
  const asked = [];
  core.call = (op, args) => { if (args.key === 'wall_loops') asked.push(args.filamentIndex); return call(op, args); };
  try {
    await app().applyOptionChange('wall_loops', '7', 'print', 0);
    await app().resetOption('wall_loops', 'print');
  } finally { core.call = call; }
  assert.deepEqual(asked, [undefined, undefined]);
  await assertInStep(app);
});

test('a settings fix is recorded with the preset its settings belong to', async () => {
  const { app, useAppStore } = await start();
  const fixes = [{ key: 'nozzle_temperature', value: '205', reason: 'fix' }, { key: 'wall_loops', value: '1', reason: 'fix' },
    { key: 'machine_max_speed_z', value: '11,11', reason: 'fix' }];
  useAppStore.setState({ pendingFixes: fixes, rulesState: { fields: {}, fixes, messages: [] } });
  await app().applyFixes('yes');
  assert.deepEqual([app().filamentOverrides, app().processOverrides, app().printerOverrides].map(Object.keys),
    [['nozzle_temperature'], ['wall_loops'], ['machine_max_speed_z']]);
});

test('an edit clears a slicing error but not an engine error', async () => {
  const { app, useAppStore } = await start();
  for (const [error, after] of [['Slicing failed: no layers', null], ['Engine initialization failed: memory', 'Engine initialization failed: memory']]) {
    useAppStore.setState({ engineError: error });
    app().invalidateSlicePreview();
    assert.equal(app().engineError, after);
  }
});

test('a user preset of a brand that is not loaded brings its brand along', async () => {
  core?.dispose();
  core = undefined;
  const { app } = await start({}, [preset('printer', 'My X1C', X1C, { machine_start_gcode: 'MINE' })]);
  await app().selectUserPreset('printer', 'My X1C');
  assert.equal(app().engineError, null);
  assert.deepEqual([app().selectedPrinter, app().selectedVendor, app().currentConfig.machine_start_gcode], ['My X1C', 'BBL', 'MINE']);
  assert.equal(app().selectedProcess, '0.20mm Standard @BBL X1C');
  await assertInStep(app);
});

test('a project for a brand that is not loaded opens with its printer', async () => {
  const stores = await start();
  const { app, side } = stores;
  await side.loadVendors(['BBL']);
  await app().choosePrinter(X1C);
  await app().applyOptionChange('wall_loops', '5', 'print');
  await loadBoxes(stores, [20, 20, 20]);
  await core.call('saveProject', { path: '/out/x1c.3mf' });
  const project = core.readFile('/out/x1c.3mf');
  core.dispose();
  core = undefined;
  const fresh = await start();
  assert.equal(await fresh.app().openProjectFile(new File([project], 'x1c.3mf')), true);
  assert.equal(fresh.app().selectedPrinter, X1C);
  assert.equal(fresh.app().selectedVendor, 'BBL');
  assert.deepEqual(fresh.app().processOverrides, { wall_loops: '5' });
  assert.ok(fresh.app().processes.some(p => p.name === '0.20mm Standard @BBL X1C'));
  await assertInStep(fresh.app);
  // The brand is loaded by now.
  await fresh.app().chooseVendor('Voron');
  assert.equal(await fresh.app().openProjectFile(new File([project], 'x1c.3mf')), true);
  assert.deepEqual([fresh.app().selectedPrinter, fresh.app().selectedVendor], [X1C, 'BBL']);
  // Damaged files are for the engine to judge.
  assert.equal(await fresh.app().openProjectFile(new File([new Uint8Array([1, 2, 3])], 'damaged.3mf')), false);
  assert.match(fresh.app().engineError, /Failed to open project/);
  assert.equal(fresh.app().selectedPrinter, X1C);
});

test('a project opened offline is saved with the brand its printer was loaded from', async () => {
  const stores = await start();
  const { app, side } = stores;
  await side.loadVendors(['BBL']);
  await app().choosePrinter(X1C);
  await loadBoxes(stores, [20, 20, 20]);
  await core.call('saveProject', { path: '/out/offline.3mf' });
  await app().choosePrinter(V24);
  const { fetch } = globalThis;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    assert.equal(await app().openProjectFile(new File([core.readFile('/out/offline.3mf')], 'offline.3mf')), true);
    assert.equal(await stores.requestNewProject(), true);
  } finally { globalThis.fetch = fetch; }
  assert.deepEqual([app().selectedPrinter, app().selectedVendor], [X1C, 'BBL']);
  const { printer, vendor } = JSON.parse(localStorage.getItem('orca.lastSetup'));
  assert.deepEqual([printer, vendor], [X1C, 'BBL']);
});

test('an opened project leaves no copy in the engine and still saves its embedded files', async () => {
  const { app } = await start();
  const svgText = '<svg width="10mm" height="5mm" viewBox="0 0 100 50"><rect width="100" height="50" /></svg>';
  const { objectId } = await core.call('addSvg', { svgText, depth: 1, name: 'badge' });
  core.writeFile('/fonts/DejaVuSans.ttf', readFileSync(new URL('../../app/public/fonts/DejaVuSans.ttf', import.meta.url)));
  await core.call('addText', { objectId, volumeType: 'part', text: 'Orca', fontPath: '/fonts/DejaVuSans.ttf', fontName: 'DejaVu Sans', size: 6, depth: 1 });
  const save = async path => {
    await core.call('saveProject', { path });
    return core.readFile(path);
  };
  const contents = bytes => JSON.parse(execFileSync('python3', ['-c', `
import io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    print(json.dumps({name: archive.read(name).decode('latin-1') for name in archive.namelist()}))
`], { input: bytes, encoding: 'utf8', maxBuffer: 1 << 28 })
    // The engine numbers the instances anew at every open.
    .replace(/(identify_id\\" value=\\")\d+/g, '$1'));

  const project = await save('/out/embedded.3mf');
  await core.call('openProject', { path: '/out/embedded.3mf' });
  const kept = contents(await save('/out/kept.3mf'));
  assert.ok(Object.values(kept).some(text => text.includes(svgText)), 'the project holds the SVG');

  assert.equal(await app().openProjectFile(new File([project], 'embedded.3mf')), true);
  assert.equal(core.readFile('/models/embedded.3mf').length, 0);
  assert.deepEqual(contents(await save('/out/freed.3mf')), kept);
});
