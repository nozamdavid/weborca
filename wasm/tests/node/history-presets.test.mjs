/** Filament slots, presets and the calibration after undo, and after a project that did not open. The real stores and engine. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores, realEngine, loadBoxes } from './lib/storeHarness.mjs';

const PLA = 'Generic PLA @System';
const PETG = 'Generic PETG @System';
const ABS = 'Generic ABS @System';
const FINE = '0.12mm Fine @Voron';
const V24 = 'Voron 2.4 300 0.4 nozzle';
const X1C = 'Bambu Lab X1 Carbon 0.4 nozzle';

let core;
after(async () => { core?.dispose(); await removeStores(); });

/** One 20 mm box on a Voron 2.4. */
async function start() {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  return { ...stores, box, app: stores.useAppStore.getState, history: stores.useHistoryStore.getState };
}

const native = async key => (await core.call('getConfig', {}))[key];
/** The settings on screen are the ones the engine slices with. */
const assertInStep = async app => assert.deepEqual(app().currentConfig, await core.call('getConfig', {}));

test('undoing the removal of a slot takes back what was set for the slots since', async () => {
  const { app, history } = await start();
  await app().addFilamentSlot(PETG);
  const temperatures = await native('nozzle_temperature');
  await app().removeFilamentSlot();
  await app().chooseFilament(ABS, 0);
  await app().applyOptionChange('nozzle_temperature', '267', 'filament', undefined, 0);
  await app().applyOptionChange('wall_loops', '5', 'print');

  assert.equal(await history().undo(), true);
  assert.deepEqual(app().selectedFilaments, [PLA, PETG]);
  assert.equal(await native('nozzle_temperature'), temperatures);
  // The process edit has nothing to do with the slots.
  assert.equal(await native('wall_loops'), '5');
  // The value of the other slot must not come back with the next preset either.
  await app().chooseProcess(FINE);
  assert.equal(await native('nozzle_temperature'), temperatures);
  await assertInStep(app);

  assert.equal(await history().redo(), true);
  assert.deepEqual(app().selectedFilaments, [ABS]);
  assert.equal(await native('nozzle_temperature'), '267');
  assert.equal(app().selectedProcess, FINE);
  await assertInStep(app);
});

test('redoing an added slot brings back the filaments of that step, also after an undo in between', async () => {
  const { app, history } = await start();
  await app().addFilamentSlot(PETG);
  await app().removeFilamentSlot();
  await app().chooseFilament(ABS, 0);
  await app().addFilamentSlot();
  const temperatures = await native('nozzle_temperature');
  assert.equal(await history().undo(), true);
  await app().applyOptionChange('nozzle_temperature', '225', 'filament', undefined, 0);
  assert.equal(await history().redo(), true);
  assert.deepEqual(app().selectedFilaments, [ABS, ABS]);
  assert.equal(await native('nozzle_temperature'), temperatures);
  await assertInStep(app);
});

test('two removed slots come back one by one, with a value for every slot', async () => {
  const { app, history } = await start();
  await app().addFilamentSlot(PETG);
  await app().addFilamentSlot(ABS);
  await app().removeFilamentSlot(0);
  await app().removeFilamentSlot(1);
  await app().applyOptionChange('nozzle_temperature', '224', 'filament', undefined, 0);
  for (const [action, filaments] of [['undo', [PETG, ABS]], ['undo', [PLA, PETG, ABS]], ['redo', [PETG, ABS]], ['redo', [PETG]], ['undo', [PETG, ABS]], ['undo', [PLA, PETG, ABS]]]) {
    assert.equal(await history()[action](), true);
    assert.deepEqual(app().selectedFilaments, filaments, action);
    for (const values of [app().filamentOverrides, app().presetConfig, app().currentConfig]) {
      if (values.nozzle_temperature) assert.equal(values.nozzle_temperature.split(',').length, filaments.length, action);
    }
    await assertInStep(app);
  }
  await app().chooseProcess(FINE);
  await assertInStep(app);
});

test('a slot whose user preset was deleted since keeps its values', async () => {
  const { app, history, useAppStore } = await start();
  useAppStore.setState({ userPresets: [{ kind: 'filament', name: 'Hot PLA', inherits: PLA, values: { nozzle_temperature: '235' } }] });
  await app().addFilamentSlot('Hot PLA');
  await app().removeFilamentSlot();
  useAppStore.setState({ userPresets: [] });
  assert.equal(await history().undo(), true);
  assert.deepEqual(app().selectedFilaments, [PLA, PLA]);
  await app().chooseProcess(FINE);
  assert.equal(await native('nozzle_temperature'), '220,235');
  await assertInStep(app);
});

test('a value set back to that of the parent preset is still an edit after an undo', async () => {
  const { app, history, useAppStore } = await start();
  useAppStore.setState({ userPresets: [{ id: 'hot', kind: 'filament', name: 'Hot PLA', inherits: PLA, values: { nozzle_temperature: '235' } }] });
  await app().addFilamentSlot(PETG);
  await app().chooseFilament('Hot PLA', 0);
  assert.equal((await native('nozzle_temperature')).split(',')[0], '235');
  await app().applyOptionChange('nozzle_temperature', '220', 'filament', undefined, 0);
  await app().removeFilamentSlot(1);
  assert.equal(await history().undo(), true);
  await app().chooseProcess(FINE);
  assert.equal((await native('nozzle_temperature')).split(',')[0], '220');
  await assertInStep(app);
});

test('a slot removed while a step is still being recorded is a step of its own', async () => {
  const { app, box, history, useObjectListStore } = await start();
  await app().addFilamentSlot(PETG);
  await useObjectListStore.getState().setObjectExtruder(box.id, 2);
  const { call } = core;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  core.call = async (op, args) => { if (op === 'saveProject' || op === 'getObjectTree') await held; return call(op, args); };
  try {
    const renamed = useObjectListStore.getState().renameObject(box.id, 'Renamed');
    const removed = app().removeFilamentSlot(1);
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    await Promise.all([renamed, removed]);
  } finally { core.call = call; }
  const used = async () => { const [{ name, volumes }] = (await core.call('getObjectTree', {})).objects; return [name, volumes[0].extruder]; };
  assert.deepEqual([app().selectedFilaments, await used()], [[PLA], ['Renamed', 1]]);
  assert.equal(await history().undo(), true);
  assert.deepEqual([app().selectedFilaments, await used()], [[PLA, PETG], ['Renamed', 2]]);
  await assertInStep(app);
});

test('the object list shows the filament of each part right after a slot is removed', async () => {
  const { app, box, useObjectListStore, usePlatesStore } = await start();
  await app().addFilamentSlot(PETG);
  await useObjectListStore.getState().setObjectExtruder(box.id, 2);
  const { plates } = usePlatesStore.getState();
  await app().removeFilamentSlot();
  const { objects } = await core.call('getObjectTree', {});
  assert.deepEqual(useObjectListStore.getState().objects, objects);
  assert.equal(objects[0].volumes[0].extruder, 1);
  assert.notEqual(usePlatesStore.getState().plates, plates, 'the plates are read again');
});

test('undo brings a calibration back only on the printer it was made for', async () => {
  const stores = await start();
  const { app, history, runOtherCalibration } = stores;
  await runOtherCalibration('PA Calibration', { mode: 2, start: 0, end: 0.08, step: 0.005, extruder_id: 0, print_numbers: true,
    accelerations: [500], speeds: [100] }, {});
  for (const preset of [X1C, 'Voron 0.1 0.4 nozzle']) {
    await stores.withPrinterProfileSelection({ printer: preset });
  }
  assert.equal(await history().undo(), true);
  assert.equal(app().selectedPrinter, 'Voron 0.1 0.4 nozzle');
  assert.equal(await native('printer_model'), 'Voron 0.1');
  assert.equal(await core.call('getCalibration', {}), null);
  await assertInStep(app);
});

test('undo that brings back another printer leaves no device chosen that has the later one', async () => {
  const stores = await start();
  const { app, history, runOtherCalibration, usePrinterConnectionStore } = stores;
  const device = { id: 'x1', name: 'X1C', host_type: 'moonraker', print_host: '127.0.0.1', preset: X1C };
  usePrinterConnectionStore.setState({ printers: [device], selectedPrinterId: null });
  await runOtherCalibration('PA Calibration', { mode: 2, start: 0, end: 0.08, step: 0.005, extruder_id: 0, print_numbers: true,
    accelerations: [500], speeds: [100] }, {});
  // The switch removes the calibration, which makes it a step.
  await stores.withPrinterProfileSelection({ printer: X1C, deviceId: 'x1' });
  assert.equal(usePrinterConnectionStore.getState().selectedPrinterId, 'x1');
  assert.equal(await history().undo(), true);
  assert.equal(app().selectedPrinter, V24);
  assert.equal(usePrinterConnectionStore.getState().selectedPrinterId, null);
  await assertInStep(app);
});

test('undo on another printer fills a slot whose filament does not fit there with a fitting one, and names it', async () => {
  const PETG = 'Elegoo PETG @System', CARBON = 'Bambu PETG-CF', TPU = 'Generic TPU for AMS @BBL X1C';
  const stores = await start();
  const { app, history, box, usePlateStore } = stores;
  const { toasts } = globalThis.__app;
  await stores.withPrinterProfileSelection({ printer: X1C });
  await app().chooseFilament(PETG, 0);
  await app().addFilamentSlot(`${CARBON} @BBL X1C 0.4 nozzle`);
  await app().addFilamentSlot(TPU);
  await app().applyOptionChange('nozzle_temperature', '251', 'filament', undefined, 0);
  await app().applyOptionChange('wipe_tower_x', '33', 'print');
  await usePlateStore.getState().setInstanceTransform(box.id, box.instances[0].id, { scale: [2, 2, 2] });
  await app().removeFilamentSlot();
  await stores.withPrinterProfileSelection({ printer: V24 });
  const tower = await native('wipe_tower_x');

  for (const named of [true, false]) {
    toasts.length = 0;
    assert.equal(await history().undo(), true);
    assert.equal(app().selectedPrinter, V24);
    const { selectedFilaments, filaments } = app();
    // The first fits every printer, the second has a version for this one, and the third has none.
    assert.deepEqual([selectedFilaments.length, selectedFilaments[0], selectedFilaments[1]], [3, PETG, `${CARBON} @System`]);
    assert.ok(filaments.some(({ name }) => name === selectedFilaments[2]), selectedFilaments[2]);
    // The slot that stayed has its edit, the others the values of the filaments they got.
    const own = await Promise.all(selectedFilaments.slice(1).map(async name =>
      (await core.call('getPresetConfig', { kind: 'filament', name })).nozzle_temperature.split(',')[0]));
    assert.equal(await native('nozzle_temperature'), `251,${own}`);
    assert.notEqual(tower, '33');
    assert.equal(await native('wipe_tower_x'), tower, 'the place of the tower on the other bed');
    assert.deepEqual(toasts.map(([message]) => message.endsWith(`: ${TPU}`)), named ? [true] : []);
    assert.deepEqual(Object.keys(app().filamentOverrides), ['nozzle_temperature']);
    await assertInStep(app);
    assert.equal(await history().redo(), true);
    assert.deepEqual(app().selectedFilaments, [PETG, `${CARBON} @System`]);
    assert.equal(await native('nozzle_temperature'), `251,${own[0]}`);
    await assertInStep(app);
  }
});

test('undo on a printer with more tools than the step had filaments fills every slot', async () => {
  const stores = await start();
  const { app, history } = stores;
  await globalThis.__app.loadVendors(['Snapmaker']);
  await app().addFilamentSlot(PETG);
  await app().setSlotColor(1, '#FF0000');
  await app().removeFilamentSlot();
  await stores.withPrinterProfileSelection({ printer: 'Snapmaker U1 (0.4 nozzle)' });
  assert.equal(app().engineError, null);
  const lengths = config => Object.fromEntries(Object.entries(config).filter(([key]) => /^(filament|nozzle_temperature|flush_volumes_matrix)/.test(key))
    .map(([key, value]) => [key, value.split(value.includes(';') ? ';' : ',').length]));
  const expected = lengths(await core.call('getConfig', {}));
  assert.deepEqual([expected.filament_colour, expected.nozzle_temperature, expected.flush_volumes_matrix], [4, 4, 64]);

  for (let round = 0; round < 2; round++) {
    assert.equal(await history().undo(), true);
    const slots = app().selectedFilaments;
    assert.deepEqual(slots.map(name => name.split(' @')[0]), ['Generic PLA', 'Generic PETG', 'Generic PETG', 'Generic PETG']);
    const config = await core.call('getConfig', {});
    assert.deepEqual(lengths(config), expected);
    const own = await Promise.all(slots.map(async name => (await core.call('getPresetConfig', { kind: 'filament', name })).nozzle_temperature.split(',')[0]));
    assert.equal(config.nozzle_temperature, own.join(','));
    const colours = config.filament_colour.split(';');
    assert.equal(colours[1], '#FF0000');
    // The extra slots have no edits, only the colour of the one brought back is.
    assert.deepEqual(Object.keys(app().filamentOverrides), ['filament_colour']);
    await assertInStep(app);

    assert.equal(await history().redo(), true);
    assert.equal(app().selectedFilaments.length, 4);
    assert.deepEqual(lengths(await core.call('getConfig', {})), expected);
    await assertInStep(app);
  }
  await history().undo();
  const before = (await native('nozzle_temperature')).split(',');
  await app().applyOptionChange('nozzle_temperature', '264', 'filament', undefined, 3);
  assert.deepEqual((await native('nozzle_temperature')).split(','), [...before.slice(0, 3), '264']);
});

test('when the engine removes a slot but its answer is lost, the slot is back in the engine too', async () => {
  const { app, history, usePlatesStore } = await start();
  await app().addFilamentSlot(PETG);
  await app().applyOptionChange('nozzle_temperature', '251', 'filament', undefined, 1);
  const steps = history().past.length;
  const { call } = core;
  core.call = async (op, args) => {
    const answer = await call(op, args);
    if (op === 'removeFilamentSlot') throw new Error('answer lost');
    return answer;
  };
  try { await app().removeFilamentSlot(0); } finally { core.call = call; }
  assert.match(app().engineError, /answer lost/);
  assert.deepEqual([app().selectedFilaments, history().past.length], [[PLA, PETG], steps]);
  assert.equal((await native('nozzle_temperature')).split(',')[1], '251');
  await assertInStep(app);
  assert.equal(await usePlatesStore.getState().slicePlate(0), true);
});

test('a project that fails halfway leaves the open one in the engine, or blocks slicing', async () => {
  for (const broken of [false, true]) {
    const { app, history, box, usePlateStore, usePlatesStore } = await start();
    await core.call('saveProject', { path: '/out/other.3mf' });
    const other = new File([core.readFile('/out/other.3mf')], 'other.3mf');
    await usePlateStore.getState().setInstanceTransform(box.id, box.instances[0].id, { scale: [2, 2, 2] });
    await app().applyOptionChange('wall_loops', '5', 'print');
    const sizes = objects => objects.map(({ size }) => size.map(Math.round));

    const { call } = core;
    let failed = false;
    core.call = (op, args) => {
      if (op === 'getPresetConfig' && !failed) { failed = true; throw new Error('preset unavailable'); }
      if (op === 'openProject' && failed && broken) throw new Error('broken file');
      return call(op, args);
    };
    try {
      assert.equal(await app().openProjectFile(other), false);
    } finally {
      core.call = call;
    }
    assert.match(app().engineError, /preset unavailable/);
    assert.equal(app().isModelLoading, false);
    assert.equal(history().outOfStep, broken);
    if (!broken) {
      assert.deepEqual(sizes(usePlateStore.getState().objects), [[40, 40, 40]]);
      assert.deepEqual(sizes(await core.call('listObjects', {})), [[40, 40, 40]]);
      assert.equal(await native('wall_loops'), '5');
      await assertInStep(app);
      assert.equal(history().canUndo, true);
    }
    // A selection that fails and then works says nothing about the project.
    core.call = (op, args) => { if (op === 'selectPresets') throw new Error('no answer'); return call(op, args); };
    try { await app().chooseProcess(FINE); } finally { core.call = call; }
    assert.equal(await usePlatesStore.getState().slicePlate(0), false);
    await app().chooseProcess(FINE);
    assert.equal(app().selectedProcess, FINE);
    assert.equal(await usePlatesStore.getState().slicePlate(0), !broken);
  }
});

test('when a part of the plate cannot be read after an undo or an open, the app goes back or blocks slicing and saving', async () => {
  for (const operation of ['getObjectTree', 'listObjects', 'listPlates']) for (const way of ['undo', 'open']) for (const broken of [false, true]) {
    const label = `${operation}, ${way}, ${broken ? 'also when going back' : 'at first'}`;
    const { app, history, box, usePlateStore, useObjectListStore, usePlatesStore, exportModels } = await start();
    await core.call('saveProject', { path: '/out/other.3mf' });
    const other = new File([core.readFile('/out/other.3mf')], 'other.3mf');
    await usePlateStore.getState().setInstanceTransform(box.id, box.instances[0].id, { scale: [2, 2, 2] });

    const { call } = core;
    let opened = 0;
    core.call = (op, args) => {
      if (op === 'openProject') opened++;
      // Going back opens the last step.
      if (op === operation && (broken ? opened : opened === 1)) throw new Error('not available');
      return call(op, args);
    };
    try {
      assert.equal(await (way === 'undo' ? history().undo() : app().openProjectFile(other)), false, label);
    } finally {
      core.call = call;
    }
    assert.equal(history().outOfStep, broken, label);
    assert.equal(await usePlatesStore.getState().slicePlate(0), !broken, label);
    if (broken) {
      const names = [];
      globalThis.document = { createElement: () => ({ click() { names.push(this.download); } }) };
      try {
        await assert.rejects(app().saveProjectFile(), /failed halfway/, label);
        await exportModels('stl');
        assert.match(globalThis.__app.toasts.at(-1)[0], /^Model export failed.*failed halfway/, label);
      } finally {
        delete globalThis.document;
      }
      assert.deepEqual(names, [], label);
    } else {
      const { objects } = usePlateStore.getState();
      assert.deepEqual(objects.map(({ size }) => size.map(Math.round)), [[40, 40, 40]], label);
      assert.deepEqual(useObjectListStore.getState().objects, (await core.call('getObjectTree', {})).objects, label);
      assert.deepEqual((await core.call('listObjects', {})).map(({ id }) => id), objects.map(({ id }) => id), label);
      assert.equal(history().canUndo, true, label);
    }
  }
});
