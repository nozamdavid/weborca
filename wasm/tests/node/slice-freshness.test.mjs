import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { strFromU8, strToU8, unzipSync, zipSync } from '../../app/node_modules/fflate/esm/index.mjs';
import { startStores, loadStores, removeStores, slicedResult, realEngine, loadBoxes } from './lib/storeHarness.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
/** A reply that arrives when the test says so. */
const later = () => {
  let arrive;
  const reply = new Promise(resolve => { arrive = resolve; });
  return { reply, arrive };
};
/** Object 1 with one copy, for the engine stand-in. */
const putCube = stores => {
  const cube = { id: 1, name: 'cube', volumes: 1, size: [20, 20, 20], instances: [{ id: 1, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] };
  stores.engine.listObjects = async () => [cube];
  stores.usePlateStore.setState({ objects: [cube] });
};
/** What `run` downloads: the names of the files, and the 3MF packages among them. */
const downloads = async run => {
  const packages = [], names = [];
  const { createObjectURL } = URL;
  URL.createObjectURL = blob => { if (/3dmanufacturing/.test(blob.type)) packages.push(blob); return createObjectURL(blob); };
  globalThis.document = { createElement: () => ({ click() { names.push(this.download); } }) };
  try {
    await run();
  } finally {
    delete globalThis.document;
    URL.createObjectURL = createObjectURL;
  }
  return { packages, names };
};
let core;
after(async () => { core?.dispose(); await removeStores(); });

/** An engine where picking a preset changes the configuration, as the real one does. */
const presetEngine = () => {
  const config = { layer_height: '0.2', filament_colour: '#FFFFFF', filament_type: 'PLA' };
  return {
    getConfig: () => ({ ...config }),
    selectPresets: args => { config.layer_height = args.process === '0.12mm' ? '0.12' : '0.2'; return { filaments: args.filaments }; },
    setOptions: args => { Object.assign(config, args.options); return {}; },
  };
};

test('picking another process discards the finished slice', async () => {
  const { useAppStore } = await startStores(presetEngine());
  useAppStore.setState(slicedResult());
  await useAppStore.getState().chooseProcess('0.12mm');
  assert.equal(useAppStore.getState().sliceResult, null);
  assert.equal(useAppStore.getState().gcodeUrl, null);
});

test('picking another printer or process cancels a running slice', async () => {
  const { useAppStore } = await startStores(presetEngine());
  for (const choose of [s => s.chooseProcess('0.12mm'), s => s.choosePrinter('Printer B')]) {
    const abortController = new AbortController();
    useAppStore.setState({ isSlicing: true, abortController });
    await choose(useAppStore.getState());
    assert.equal(abortController.signal.aborted, true);
  }
});

test('picking the selected printer or process again drops the slice before the engine answers', async () => {
  for (const choose of [s => s.chooseProcess('0.20mm'), s => s.choosePrinter('Printer A')]) {
    const { useAppStore } = await startStores(presetEngine());
    const abortController = new AbortController();
    useAppStore.setState({ ...slicedResult(), isSlicing: true, abortController });
    const choosing = choose(useAppStore.getState());
    assert.equal(useAppStore.getState().sliceResult, null);
    assert.equal(abortController.signal.aborted, true);
    await choosing;
  }
});

test('picking a device with another printer blocks slicing and sending until the switch drops the slice', async () => {
  const profiles = later();
  const other = 'Bambu Lab X1 Carbon 0.4 nozzle';
  core ??= await realEngine();
  const { useAppStore, usePrinterConnectionStore, usePlatesStore, app } = await startStores({}, core);
  const { loadVendors } = app;
  app.loadVendors = vendors => profiles.reply.then(() => loadVendors(vendors));
  const device = (id, preset) => ({ id, name: id, host_type: 'moonraker', print_host: '127.0.0.1', preset, vendor: 'BBL' });
  usePrinterConnectionStore.setState({ printers: [device('unlinked', undefined), device('other', other)] });
  useAppStore.setState(slicedResult());
  usePrinterConnectionStore.getState().selectPrinter('unlinked');
  await tick();
  assert.notEqual(useAppStore.getState().sliceResult, null);
  usePrinterConnectionStore.getState().selectPrinter('other');
  await tick();
  // A pick that is cancelled keeps the slice. Until then the send dialog waits for this.
  assert.equal(useAppStore.getState().isSelectingPreset, true);
  assert.notEqual(useAppStore.getState().sliceResult, null);
  assert.equal(await usePlatesStore.getState().slicePlate(0), false);
  profiles.arrive();
  while (useAppStore.getState().isSelectingPreset) await tick();
  assert.equal(useAppStore.getState().selectedPrinter, other);
  assert.equal(useAppStore.getState().sliceResult, null);
});

test('an edit drops the slice as it starts, and slicing waits until it is in the engine', async () => {
  // The other way round, the edit starts while the slice is about to look for changes.
  for (const sliceFirst of [false, true]) {
    const moved = later();
    const order = [];
    const stores = await startStores({
      setInstanceTransform: () => moved.reply.then(() => { order.push('moved'); return {}; }),
      slice: async () => { order.push('sliced'); return { gcode: new Uint8Array([1]), layers: 1 }; },
    });
    putCube(stores);
    stores.useAppStore.setState(slicedResult());
    const slice = () => stores.usePlatesStore.getState().slicePlate(0);
    const early = sliceFirst && slice();
    const editing = stores.usePlateStore.getState().setInstanceTransform(1, 1, { offset: [5, 0, 0] });
    assert.equal(stores.useAppStore.getState().sliceResult, null);
    const slicing = early || slice();
    await tick();
    assert.deepEqual(order, []);
    moved.arrive();
    await Promise.all([editing, slicing]);
    assert.deepEqual(order, ['moved', 'sliced']);
    assert.notEqual(stores.useAppStore.getState().sliceResult, null);
  }
});

test('of two slices started together one runs, and a move during it drops its result', async () => {
  for (const waiting of [false, true]) {
    const moved = later(), sliced = later(), signals = [];
    const stores = await startStores({
      setInstanceTransform: () => waiting ? moved.reply : {},
      slice: ({ signal }) => { signals.push(signal); return sliced.reply; },
    });
    putCube(stores);
    const move = () => stores.usePlateStore.getState().setInstanceTransform(1, 1, { offset: [5, 0, 0] });
    // Both wait for the same move, or both start in the same turn.
    const first = waiting && move();
    const slicing = [stores.useAppStore.getState().startSlice(), stores.usePlatesStore.getState().slicePlate(0)];
    await tick();
    moved.arrive({});
    await first;
    await tick();
    assert.equal(signals.length, 1);
    assert.equal(stores.useAppStore.getState().isSlicing, true);
    if (!waiting) {
      await move();
      assert.equal(signals[0].aborted, true);
    }
    sliced.arrive(slicedResult().sliceResult);
    await Promise.all(slicing);
    assert.equal(!!stores.useAppStore.getState().sliceResult, waiting);
    assert.equal(stores.useAppStore.getState().isSlicing, false);
  }
});

test('every way to slice backs the project up first', async () => {
  const stores = await startStores({
    listPlates: () => [{ index: 0, instances: [{}] }],
    slice: async () => { backups.push(stores.app.backups); return slicedResult().sliceResult; },
  });
  let backups = [];
  for (const [autosave, start] of [true, false].flatMap(on => [
    [on, () => stores.useAppStore.getState().startSlice()],
    [on, () => stores.usePlatesStore.getState().slicePlate(0)],
    [on, () => stores.usePlatesStore.getState().sliceAll()],
  ])) {
    Object.assign(stores.app, { backups: 0, prefs: { ...stores.app.prefs, autosave } });
    backups = [];
    await start();
    assert.deepEqual(backups, [autosave ? 1 : 0], String(start));
  }
});

test('a G-code export has the changes that are on their way, or is refused', async () => {
  const renamed = later();
  let start;
  const stores = await startStores({ renameVolume: () => renamed.reply, setObjectConfig: () => ({ errors: [] }) });
  putCube(stores);
  const { useAppStore, useObjectListStore, getExportGcodePayload } = stores;
  const wallLoops = () => useObjectListStore.getState().setObjectConfig(1, null, { wall_loops: '5' });

  // A rename keeps the slice. The edit behind it drops the slice only when its turn comes.
  useAppStore.setState(slicedResult());
  const renaming = useObjectListStore.getState().renameVolume(1, 1, 'Lid');
  await tick();
  const editing = wallLoops();
  renamed.arrive({});
  assert.equal(await getExportGcodePayload(), undefined);
  await Promise.all([renaming, editing]);

  // The same during the thumbnails.
  useAppStore.setState(slicedResult());
  stores.app.drawThumbnails = () => { start = wallLoops(); };
  assert.equal(await getExportGcodePayload(), undefined);
  await start;

  delete stores.app.drawThumbnails;
  useAppStore.setState(slicedResult());
  assert.deepEqual((await getExportGcodePayload()).gcode, slicedResult().sliceResult.gcode);
});

test('accepting a settings fix discards the slice made before it', async () => {
  const { useAppStore } = await startStores(presetEngine());
  const fixes = [{ key: 'layer_height', value: '0.1', reason: 'fix' }];
  useAppStore.setState({ ...slicedResult(), pendingFixes: fixes, rulesState: { fields: {}, fixes, messages: [] } });
  await useAppStore.getState().applyFixes('yes');
  assert.equal(useAppStore.getState().currentConfig.layer_height, '0.1');
  assert.equal(useAppStore.getState().sliceResult, null);
});

test('a settings refresh with equal values keeps the slice', async () => {
  const { useAppStore } = await startStores(presetEngine());
  useAppStore.setState(slicedResult());
  useAppStore.setState(s => ({ currentConfig: { ...s.currentConfig }, selectedFilaments: [...s.selectedFilaments] }));
  assert.notEqual(useAppStore.getState().sliceResult, null);
});

test('an opened G-code file survives another printer and another filament colour', async () => {
  const { useAppStore } = await startStores();
  useAppStore.setState({ ...slicedResult(), modelFile: { name: 'print.gcode', size: 1 }, modelObjects: [] });
  useAppStore.setState({ selectedPrinter: 'Printer B' });
  assert.notEqual(useAppStore.getState().sliceResult, null);
  await useAppStore.getState().applyOptionChange('filament_colour', '#FF0000', 'filament');
  assert.equal(useAppStore.getState().currentConfig.filament_colour, '#FF0000');
  assert.notEqual(useAppStore.getState().sliceResult, null);
});

test('auto slice waits for the settings fix to be answered', async () => {
  let slices = 0;
  const { useAppStore, app } = await startStores({
    ...presetEngine(),
    evaluateRules: () => ({ fixes: [{ key: 'spiral_mode', value: '1', reason: 'fix' }] }),
    slice: async () => { slices++; return { gcode: new Uint8Array([1]), layers: 1 }; },
  });
  app.prefs.autoSliceAfterChange = true;
  await useAppStore.getState().applyOptionChange('layer_height', '0.1', 'print');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(slices, 0);
  await useAppStore.getState().applyFixes('yes');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(slices, 1);
});

test('auto slice runs once after several changes, with the last of them', async () => {
  const heights = [];
  const moved = later();
  const stores = await startStores({
    setInstanceTransform: () => moved.reply,
    slice: async () => { heights.push(engine.config.layer_height); return { gcode: new Uint8Array([1]), layers: 1 }; },
  });
  const { useAppStore, app, engine } = stores;
  putCube(stores);
  app.prefs.autoSliceAfterChange = true;
  const editing = stores.usePlateStore.getState().setInstanceTransform(1, 1, { offset: [5, 0, 0] });
  await Promise.all(['0.1', '0.12', '0.16'].map(height => useAppStore.getState().applyOptionChange('layer_height', height, 'print')));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(heights, [], 'the edit is still on its way');
  moved.arrive();
  await editing;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(heights, ['0.16']);
});

test('renaming an object or a plate keeps the slice', async () => {
  const stores = await startStores();
  stores.useAppStore.setState(slicedResult());
  await stores.useObjectListStore.getState().renameObject(1, 'Lid');
  await stores.usePlatesStore.getState().setPlateConfig(0, {}, 'Lids', true);
  assert.notEqual(stores.useAppStore.getState().sliceResult, null);
  assert.equal(stores.useHistoryStore.getState().currentSnapshot.description, 'Change plate settings');
  await stores.usePlatesStore.getState().setPlateConfig(0, { curr_bed_type: 'Textured PEI Plate' });
  assert.equal(stores.useAppStore.getState().sliceResult, null);
});

test('a renamed object has its new name in the next G-code that labels objects', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  await stores.useAppStore.getState().applyOptionChange('exclude_object', '1', 'print');
  const names = async () => {
    assert.equal(await stores.usePlatesStore.getState().slicePlate(0), true);
    const gcode = strFromU8(stores.useAppStore.getState().sliceResult.gcode);
    return [...new Set(gcode.match(/^EXCLUDE_OBJECT_DEFINE NAME=\S+/gm).map(line => line.split('=')[1].split('_id_')[0]))];
  };
  assert.deepEqual(await names(), ['box0.stl']);
  await stores.useObjectListStore.getState().renameObject(box.id, 'Lid');
  assert.ok(!stores.useAppStore.getState().sliceResult, 'the slice with the old name is dropped');
  assert.deepEqual(await names(), ['Lid']);
});

test('a layer height edit drops the slice and is one undo step', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  // The 3MF snapshot keeps the profile as floats.
  const profile = async () => {
    const data = await core.call('getLayerHeightProfile', { objectId: stores.useObjectListStore.getState().objects[0].id });
    return { ...data, profile: data.profile.map(v => +v.toFixed(3)) };
  };
  const history = () => stores.useHistoryStore.getState();
  stores.useAppStore.setState(slicedResult());
  await stores.useLayersStore.getState().startEditing(box.id);
  await stores.useLayersStore.getState().applyAdaptive();
  assert.equal(stores.useAppStore.getState().sliceResult, null);
  assert.equal(history().currentSnapshot.description, 'Edit layer heights');
  const adapted = (await profile()).profile;

  // A brush stroke is many engine calls and one step.
  const steps = history().past.length;
  stores.useLayersStore.getState().applyAdjust(5, 'decrease', 0.02, 4);
  stores.useLayersStore.getState().applyAdjust(5, 'decrease', 0.02, 4);
  await stores.useLayersStore.getState().endStroke();
  assert.equal(history().past.length, steps + 1);
  assert.notDeepEqual((await profile()).profile, adapted);

  await history().undo();
  assert.deepEqual((await profile()).profile, adapted);
  await history().undo();
  assert.equal((await profile()).hasCustomProfile, false);

  // A stroke that starts while the one before is on its way to the engine is not part of that one.
  const replied = later(), { call } = core;
  core.call = async (op, args) => {
    const result = await call(op, args);
    if (op === 'adjustLayerHeights') await replied.reply;
    return result;
  };
  await stores.useLayersStore.getState().startEditing(stores.useObjectListStore.getState().objects[0].id);
  const strokes = [];
  try {
    for (const z of [5, 15]) {
      strokes.push(stores.useLayersStore.getState().applyAdjust(z, 'decrease', 0.02, 6), stores.useLayersStore.getState().endStroke());
      await tick();
    }
    const first = await profile();
    replied.arrive();
    await Promise.all(strokes);
    assert.notDeepEqual(await profile(), first);
    await history().undo();
    assert.deepEqual((await profile()).profile, first.profile);
    await history().undo();
    assert.equal((await profile()).hasCustomProfile, false);
  } finally {
    core.call = call;
  }
});

test('a height range applies to plate slicing, survives a rename and stops when deleted', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await loadBoxes(stores, [20]);
  const objects = () => stores.useObjectListStore.getState().objects;
  const sliceLayers = async () => {
    assert.equal(await stores.usePlatesStore.getState().slicePlate(0), true);
    return stores.useAppStore.getState().sliceResult.layers;
  };
  assert.equal(await sliceLayers(), 100);

  await stores.useObjectListStore.getState().addLayerRange(objects()[0].id, 0, 10);
  assert.equal(stores.useAppStore.getState().sliceResult, null);
  await stores.useObjectListStore.getState().setLayerRangeConfig(objects()[0].id, 0, { layer_height: '0.1' });
  await stores.useObjectListStore.getState().renameObject(objects()[0].id, 'Block');
  assert.equal(objects()[0].layerRanges.length, 1);
  assert.equal(await sliceLayers(), 149);

  // The ids the list holds are the ids the engine knows.
  assert.equal((await core.call('listObjects', {}))[0].id, objects()[0].id);

  await stores.useObjectListStore.getState().deleteAllLayerRanges(objects()[0].id);
  assert.equal(await sliceLayers(), 100);
  await stores.useHistoryStore.getState().undo();
  assert.equal(objects()[0].layerRanges.length, 1);
  assert.equal(await sliceLayers(), 149);
});

test('a layer height stroke that the engine refuses is no undo step and keeps the slice', async () => {
  const stores = await startStores({ adjustLayerHeights: () => { throw new Error('refused'); } });
  await stores.useHistoryStore.getState().initHistory();
  stores.useAppStore.setState(slicedResult());
  await stores.useLayersStore.getState().startEditing(1);
  await stores.useLayersStore.getState().applyAdjust(5, 'decrease', 0.02, 4);
  await stores.useLayersStore.getState().endStroke();
  assert.equal(stores.useHistoryStore.getState().past.length, 0);
  assert.ok(stores.useAppStore.getState().sliceResult);
  // Without an object the other tools do nothing, and stay usable.
  stores.useLayersStore.getState().stopEditing();
  await stores.useLayersStore.getState().applyAdaptive();
  assert.equal(stores.useLayersStore.getState().isLoading, false);
});

test('sliced packages hold the G-code of each plate the way desktop writes them', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const plates = () => stores.usePlatesStore.getState();
  await loadBoxes(stores, [20], [10, 20, 30]);
  await plates().addPlate();
  await plates().addPlate();
  const [, second] = stores.useObjectListStore.getState().objects;
  await core.call('placeObjects', { objectIds: [second.id], plateIndex: 2 });

  const sliced = new Map();
  stores.useAppStore.subscribe(({ sliceResult }) => { if (sliceResult) sliced.set(sliceResult.plateIndex, sliceResult.gcode); });
  const { packages, names } = await downloads(async () => {
    await stores.exportAllPlateSlicedFiles();
    await stores.exportPlateSlicedFile();
  });
  assert.deepEqual(names, ['box_all_plates.gcode.3mf', 'box.gcode.3mf']);
  assert.equal(stores.useAppStore.getState().isModelLoading, false);

  for (const [index, exported] of [[0, 2], [2]].entries()) {
    const bytes = new Uint8Array(await packages[index].arrayBuffer());
    const files = unzipSync(bytes);
    const names = Object.keys(files);
    const text = name => strFromU8(files[name]);
    assert.deepEqual(names.filter(name => name.endsWith('.gcode')), exported.map(plate => `Metadata/plate_${plate + 1}.gcode`));
    const info = text('Metadata/slice_info.config').match(/<plate>[\s\S]*?<\/plate>/g);
    assert.equal(info.length, exported.length);
    for (const [i, plate] of exported.entries()) {
      const name = `Metadata/plate_${plate + 1}.gcode`;
      assert.deepEqual(Buffer.compare(files[name], sliced.get(plate)), 0, 'the G-code of the slice');
      assert.equal(text(`${name}.md5`), createHash('md5').update(files[name]).digest('hex').toUpperCase());
      assert.match(text('Metadata/_rels/model_settings.config.rels'), new RegExp(`Target="/${name}"`));
      assert.match(info[i], new RegExp(`key="index" value="${plate + 1}"`));
      assert.match(info[i], /<filament id="1" [^>]*type="PLA" [^>]*used_m="1\.\d+" used_g="3\.\d+"/);
      // A printer that can skip objects knows them by these names.
      const [, object] = info[i].match(/<object identify_id="\d+" name="([^"]+)"/);
      assert.match(text(name), new RegExp(`EXCLUDE_OBJECT_DEFINE NAME=${object} `));
    }
    assert.deepEqual([...text('Metadata/model_settings.config').matchAll(/key="gcode_file" value="([^"]*)"/g)].map(match => match[1]),
      [0, 1, 2].map(plate => exported.includes(plate) ? `Metadata/plate_${plate + 1}.gcode` : ''));
    // No models, as in desktop's export. Its reader accepts the package and finds none.
    assert.deepEqual(names.filter(name => name.startsWith('3D/')), ['3D/3dmodel.model']);
    assert.doesNotMatch(text('3D/3dmodel.model') + text('Metadata/model_settings.config'), /<object|<item|<model_instance/);
    core.writeFile('/models/sliced.3mf', bytes);
    await assert.rejects(core.call('openProject', { path: '/models/sliced.3mf' }), /because it's empty/);
  }
  assert.equal(core.readFile('/out/plate_sliced_export.3mf').length, 0);

  // Opened here, it shows the G-code of its first plate.
  for (const [index, plate] of [0, 2].entries()) {
    await stores.requestOpenProject(new File([packages[index]], names[index]));
    assert.deepEqual(Buffer.compare(stores.useAppStore.getState().sliceResult.gcode, sliced.get(plate)), 0);
  }
});

test('a sliced package says whether paths leave the plate and whether its objects can be skipped', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const app = stores.useAppStore.getState;
  const exported = [];
  /** The two flags of the package of one box, placed at `offset`. */
  const flags = async offset => {
    const { objects } = stores.usePlateStore.getState();
    await stores.usePlateStore.getState().setInstanceTransform(objects[0].id, objects[0].instances[0].id, { offset });
    await app().startSlice();
    const { packages: [file] } = await downloads(stores.exportPlateSlicedFile);
    exported.push(file);
    const info = strFromU8(unzipSync(new Uint8Array(await file.arrayBuffer()))['Metadata/slice_info.config']);
    return ['outside', 'label_object_enabled'].map(key => info.match(new RegExp(`key="${key}" value="(\\w+)"`))[1]);
  };
  await loadBoxes(stores, [20]);
  assert.deepEqual(await flags([150, 150, 0]), ['false', 'true']);
  await app().applyOptionChange('exclude_object', '0', 'print');
  assert.deepEqual(await flags([150, 150, 0]), ['false', 'false']);
  await app().applyOptionChange('brim_type', 'outer_only', 'print');
  await app().applyOptionChange('brim_width', '5', 'print');
  assert.deepEqual(await flags([1, 50, 0]), ['true', 'false']);

  // A Bambu printer finds the objects by their labels, which its G-code always has.
  await stores.withPrinterProfileSelection({ printer: 'Bambu Lab X1 Carbon 0.4 nozzle' });
  assert.equal(app().engineError, null);
  assert.deepEqual(await flags([100, 100, 0]), ['false', 'true']);

  // Opened again, the one with the brim over the edge still cannot be printed.
  for (const [index, outside] of [[2, true], [3, false]]) {
    await stores.requestOpenProject(new File([exported[index]], 'box.gcode.3mf'));
    assert.equal(!!app().sliceResult.toolpathOutside, outside);
    assert.equal(app().sliceResult.warnings.length, outside ? 1 : 0);
  }
});

test('an export stops when the project changes while it is written', async () => {
  // The change has taken effect, or it still waits for the engine.
  for (const waiting of [false, true]) {
    const edited = later();
    let editing;
    const stores = await startStores({
      slice: async () => ({ gcode: new Uint8Array([1]), layers: 1, printTimeS: 1, filamentG: 1 }),
      setObjectConfig: async () => { await edited.reply; return { errors: [] }; },
      saveProject: () => {
        if (waiting) editing ??= stores.useObjectListStore.getState().setObjectConfig(1, null, { wall_loops: '5' });
        else stores.useAppStore.getState().invalidateSlicePreview();
        return {};
      },
    });
    stores.useAppStore.setState(slicedResult());
    const project = strToU8('<config>\n</config>\n');
    stores.engine.readFile = async () => zipSync({ '3D/3dmodel.model': project, 'Metadata/model_settings.config': project, 'Metadata/slice_info.config': project });
    const { names } = await downloads(async () => {
      const exporting = stores.exportPlateSlicedFile();
      await tick();
      edited.arrive();
      await Promise.all([exporting, editing]);
    });
    assert.deepEqual(names, []);
    assert.match(stores.app.toasts.at(-1)[0], /project changed during the export/);
  }
});

test('layer events follow the plates, the project, and undo and redo', async () => {
  core ??= await realEngine();
  // The browser is where the stores watch each other.
  globalThis.window = {};
  const stores = await startStores({}, core);
  delete globalThis.window;
  await stores.restorePlatesOnEmptyCanvas(core);
  await loadBoxes(stores, [20]);
  const events = stores.useLayerEventsStore.getState;
  const plates = stores.usePlatesStore.getState;
  const shown = () => Object.values(events().eventsByPlate).map(list => list.map(e => `${e.type} ${e.printZ}`));
  await plates().duplicatePlate(0);

  // Two clicks in a row are two pauses.
  await Promise.all([events().addPause(1, 5), events().addPause(1, 7)]);
  assert.deepEqual(shown(), [[], ['pause 5', 'pause 7']]);
  await events().saveCustomGcode(1, 7, 'M117 seven');
  await events().deleteEvent(1, 5);
  assert.deepEqual(shown(), [[], ['custom 7']]);

  // The second plate's events move up with it.
  await plates().deletePlate(0);
  await tick();
  assert.deepEqual(shown(), [['custom 7']]);

  const { undo, redo, initHistory } = stores.useHistoryStore.getState();
  await undo();
  await undo();
  await tick();
  assert.deepEqual(shown(), [[], ['pause 5', 'custom 7']]);
  await redo();
  await tick();
  assert.deepEqual(shown(), [[], ['custom 7']]);

  await core.call('clearLayerEvents', { allPlates: true });
  await initHistory();
  await tick();
  assert.deepEqual(shown(), [[], []]);
});

test('layer events need a model, and end when G-code is opened over it', async () => {
  core ??= await realEngine();
  globalThis.window = {};
  const stores = await startStores({}, core);
  delete globalThis.window;
  const events = stores.useLayerEventsStore.getState;
  const inEngine = async () => (await core.call('getLayerEvents', { plateIndex: 0 })).events.length;
  await loadBoxes(stores, [20]);
  await events().addPause(0, 5);
  assert.equal(await inEngine(), 1);
  events().openCustomGcodeDialog(0, 7, 35);

  await stores.useAppStore.getState().openGcodeFile(new File(['G1 X1\n'], 'part.gcode'));
  await tick();
  assert.deepEqual(Object.values(events().eventsByPlate).flat(), []);
  assert.equal(events().dialogState, null);
  // An event on the empty plate would wait there for the next model, and drop the G-code on screen.
  stores.app.toasts.length = 0;
  await events().saveCustomGcode(0, 2, 'M117 from the old file');
  assert.equal(await inEngine(), 0);
  assert.equal(stores.useAppStore.getState().sliceResult.gcodePath, 'part.gcode');
  assert.match(stores.app.toasts[0][0], /need a model/);
});

test('the layer events are read once the engine is ready, not when the page loads', async () => {
  // Reading them starts the engine, and the app has to check for cross-origin isolation before it does.
  const reads = [];
  globalThis.window = {};
  globalThis.__app = { engine: { call: async op => { reads.push(op); return { events: [] }; } } };
  const stores = await loadStores();
  delete globalThis.window;
  await tick();
  assert.deepEqual(reads, []);
  stores.useAppStore.setState({ isEngineReady: true });
  await tick();
  assert.deepEqual(reads, ['getLayerEvents']);
});

test('a slow reply never brings back older layer events, and an edit does not hide the ones on screen', async () => {
  globalThis.window = {};
  const replies = [];
  const stores = await startStores({ getLayerEvents: () => new Promise(resolve => replies.push(printZ => resolve({ events: [{ printZ, type: 'pause' }] }))) });
  delete globalThis.window;
  const heights = () => stores.useLayerEventsStore.getState().eventsByPlate[0]?.map(e => e.printZ);
  const { initHistory, commitTransaction } = stores.useHistoryStore.getState();
  replies.length = 0;
  await initHistory();
  await initHistory();
  const [older, newer] = replies;
  newer(9);
  await tick();
  older(2);
  await tick();
  assert.deepEqual(heights(), [9]);
  await commitTransaction('Move object');
  assert.deepEqual(heights(), [9]);
  assert.equal(replies.length, 2);
});

test('a new project starts without the pauses of the last one', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await core.call('setLayerEvents', { plateIndex: 0, events: [{ printZ: 2, type: 'pause' }] });
  await stores.restorePlatesOnEmptyCanvas(core);
  assert.deepEqual((await core.call('getLayerEvents', { plateIndex: 0 })).events, []);
});

test('opening G-code over a model starts a new project, after asking', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await loadBoxes(stores, [20]);
  const gcode = new File(['G1 X1\n'], 'part.gcode');

  stores.app.confirm = false;
  await stores.useAppStore.getState().openGcodeFile(gcode);
  assert.equal((await core.call('listObjects', {})).length, 1);
  assert.equal(stores.useAppStore.getState().sliceResult, null);

  stores.app.confirm = true;
  await stores.useAppStore.getState().openGcodeFile(gcode);
  assert.equal((await core.call('listObjects', {})).length, 0);
  assert.equal(stores.useAppStore.getState().modelFile.name, 'part.gcode');
  assert.equal(stores.useAppStore.getState().sliceResult.gcodePath, 'part.gcode');
});

test('a G-code file that is still being read does not replace a newer project', async () => {
  for (const replace of [
    stores => stores.requestNewProject(),
    stores => { putCube(stores); return stores.useAppStore.getState().importModelFile(new File(['solid'], 'cube.stl')); },
  ]) {
    const stores = await startStores();
    const app = stores.useAppStore.getState;
    const read = later();
    const slow = new File([], 'slow.gcode');
    slow.arrayBuffer = () => read.reply;
    const opening = app().openGcodeFile(slow);
    await tick();
    await replace(stores);
    const project = app().modelFile;
    read.arrive(new Uint8Array([71]).buffer);
    await opening;
    assert.equal(app().modelFile, project);
    assert.notEqual(project?.name, 'slow.gcode');
    assert.equal(app().sliceResult, null);
    assert.equal(app().isModelLoading, false);
  }
});

test('importing a model over an opened G-code file clears its toolpaths', async () => {
  const stores = await startStores();
  stores.useAppStore.setState({ ...slicedResult(), modelFile: { name: 'print.gcode', size: 1 }, modelObjects: [] });
  const { resets } = stores.preview.getState();
  await stores.useAppStore.getState().importModelFile(new File(['solid'], 'cube.stl'));
  assert.equal(stores.preview.getState().resets, resets + 1);
  assert.equal(stores.useAppStore.getState().sliceResult, null);
  assert.equal(stores.useAppStore.getState().modelFile.name, 'cube.stl');
});

test('opening G-code cancels a slice, and clears a project without objects', async () => {
  const stores = await startStores({
    slice: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('canceled', 'AbortError')))),
  });
  const app = stores.useAppStore.getState;
  await stores.useHistoryStore.getState().commitTransaction('Import');
  await stores.useHistoryStore.getState().commitTransaction('Delete object');
  const slicing = app().startSlice();
  await tick();
  assert.equal(app().isSlicing, true);
  stores.useAppStore.setState({ modelObjects: [] });
  await app().openGcodeFile(new File(['G1 X1\n'], 'part.gcode'));
  await slicing;
  assert.equal(app().isSlicing, false);
  assert.equal(app().sliceResult.gcodePath, 'part.gcode');
  assert.equal(stores.useHistoryStore.getState().canUndo, false);
  assert.ok(stores.engine.calls.some(([op]) => op === 'clearLayerEvents'));
});

test('opening G-code also cancels a slice that still waits for an edit', async () => {
  const moved = later();
  const stores = await startStores({
    setInstanceTransform: () => moved.reply.then(() => ({})),
    slice: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('canceled', 'AbortError')))),
  });
  putCube(stores);
  const app = stores.useAppStore.getState;
  const editing = stores.usePlateStore.getState().setInstanceTransform(1, 1, { offset: [5, 0, 0] });
  const slicing = app().startSlice();
  const opening = app().openGcodeFile(new File(['G1 X1\n'], 'part.gcode'));
  await tick();
  moved.arrive();
  await Promise.all([editing, slicing, opening]);
  assert.equal(app().isSlicing, false);
  assert.equal(app().sliceResult?.gcodePath, 'part.gcode');
});

test('the layer height editor never shows one object the profile of another', async () => {
  const replies = [];
  const { useLayersStore } = await startStores({
    getLayerHeightProfile: ({ objectId }) => new Promise(resolve => replies.push(() => resolve({ objectId, objectHeight: objectId * 10 }))),
  });
  void useLayersStore.getState().startEditing(1);
  await tick();
  replies.shift()();
  await tick();
  void useLayersStore.getState().startEditing(2);
  assert.equal(useLayersStore.getState().profileData, null);
  await tick();
  useLayersStore.getState().stopEditing();
  replies.shift()();
  await tick();
  assert.equal(useLayersStore.getState().profileData, null);
});

test('undo and redo keep the settings the user chose', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  const app = () => stores.useAppStore.getState();
  const history = () => stores.useHistoryStore.getState();
  const height = async () => (await core.call('getConfig', {})).layer_height;
  await stores.useObjectListStore.getState().renameObject(box.id, 'Lid');

  await app().applyOptionChange('layer_height', '0.28', 'print');
  await history().undo();
  assert.equal(app().currentConfig.layer_height, '0.28');
  assert.equal(await height(), '0.28');
  await history().redo();
  assert.equal(app().currentConfig.layer_height, '0.28');
  assert.equal(stores.useObjectListStore.getState().objects[0].name, 'Lid');

  // A preset switch is a choice as well: undo takes back the name and keeps the process.
  await app().chooseProcess('0.12mm Fine @Voron');
  await history().undo();
  assert.notEqual(stores.useObjectListStore.getState().objects[0].name, 'Lid');
  assert.equal(app().selectedProcess, '0.12mm Fine @Voron');
  assert.equal(await height(), '0.12');
});

test('removing a used filament slot can be undone', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  const app = () => stores.useAppStore.getState();
  const objects = () => stores.useObjectListStore.getState().objects;
  await app().addFilamentSlot();
  await stores.useObjectListStore.getState().setObjectExtruder(box.id, 2);
  await app().removeFilamentSlot();
  assert.equal(app().selectedFilaments.length, 1);
  await stores.useHistoryStore.getState().undo();
  assert.equal(app().selectedFilaments.length, 2);
  assert.equal(objects()[0].volumes[0].extruder, 2);

  // Only the filaments come back: settings and presets chosen after the step stay, in the app and in the engine.
  await stores.useHistoryStore.getState().redo();
  assert.equal(app().selectedFilaments.length, 1);
  await app().chooseProcess('0.12mm Fine @Voron');
  await app().applyOptionChange('wall_loops', '5', 'print');
  await stores.useHistoryStore.getState().undo();
  assert.equal(app().selectedFilaments.length, 2);
  assert.equal(app().selectedProcess, '0.12mm Fine @Voron');
  const native = await core.call('getConfig', {});
  assert.deepEqual([native.layer_height, native.wall_loops, native.filament_colour.split(';').length], ['0.12', '5', 2]);
  assert.deepEqual(app().currentConfig, native);
});

test('undo waits for the edit in progress and takes that one back', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  const plate = stores.usePlateStore.getState;
  const left = async () => {
    const [{ instances: [{ offset }] }] = await core.call('listObjects', {});
    assert.deepEqual(plate().objects[0].instances[0].offset, offset);
    return offset[0];
  };
  const { id, offset } = plate().objects[0].instances[0];
  const moving = plate().setInstanceTransform(box.id, id, { offset: [offset[0] + 30, offset[1], offset[2]] });
  assert.equal(await stores.useHistoryStore.getState().undo(), true);
  await moving;
  assert.equal(stores.useHistoryStore.getState().currentSnapshot.description, 'Import boxes');
  const before = await left();
  await stores.useHistoryStore.getState().redo();
  assert.equal(await left(), before + 30);
});

test('when an undo fails, the app and the engine stay at the same step or slicing stops', async () => {
  core ??= await realEngine();
  const { call } = core;
  for (const failures of [1, 2]) {
    const stores = await startStores({}, core);
    const [box] = await loadBoxes(stores, [20]);
    await stores.useObjectListStore.getState().renameObject(box.id, 'Lid');
    let left = failures;
    core.call = (op, args) => op === 'openProject' && left-- > 0 ? Promise.reject(new Error('broken file')) : call(op, args);
    try {
      assert.equal(await stores.useHistoryStore.getState().undo(), false);
    } finally {
      core.call = call;
    }
    assert.match(stores.useAppStore.getState().engineError, /Undo failed/);
    assert.equal(stores.useHistoryStore.getState().currentSnapshot.description, 'Rename object');
    assert.equal(stores.useHistoryStore.getState().canUndo, true);
    assert.equal(stores.useObjectListStore.getState().objects[0].name, 'Lid');
    assert.equal((await core.call('listObjects', {}))[0].name, 'Lid');
    // With one failure the engine is back at the step on screen. With two nobody knows what it holds.
    assert.equal(await stores.usePlatesStore.getState().slicePlate(0), failures === 1);
  }
});

test('opening a project clears the undo history', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await loadBoxes(stores, [20], [30]);
  await core.call('saveProject', { path: '/out/test_project.3mf' });
  const file = new File([await core.readFile('/out/test_project.3mf')], 'two.3mf');
  await stores.usePlateStore.getState().deleteObject(stores.usePlateStore.getState().objects[0].id);
  assert.equal(await stores.useAppStore.getState().openProjectFile(file), true);
  assert.equal(stores.useHistoryStore.getState().canUndo, false);
  assert.equal(await stores.useHistoryStore.getState().undo(), false);
  assert.equal((await core.call('listObjects', {})).length, 2);
});

test('undo and redo keep the calibration of the plate', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await stores.useHistoryStore.getState().initHistory();
  await stores.runOtherCalibration('PA Calibration', { mode: 2, start: 0, end: 0.08, step: 0.005,
    extruder_id: 0, print_numbers: true, accelerations: [500], speeds: [100] }, {});
  const calibration = await core.call('getCalibration', {});
  assert.ok(calibration);
  const [tower] = stores.useObjectListStore.getState().objects;
  await stores.useObjectListStore.getState().renameObject(tower.id, 'Tower');
  await stores.useHistoryStore.getState().undo();
  assert.deepEqual(await core.call('getCalibration', {}), calibration);
  await stores.useHistoryStore.getState().redo();
  assert.deepEqual(await core.call('getCalibration', {}), calibration);
  await stores.requestNewProject();
  assert.equal(await core.call('getCalibration', {}), null);
});

test('a step whose calibration cannot be read is not recorded without it', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20]);
  const { call } = core;
  const rename = async (name, problem) => {
    core.call = async (op, args) => { if (op === 'getCalibration') throw new Error(problem); return call(op, args); };
    try { await stores.useObjectListStore.getState().renameObject(box.id, name).catch(() => {}); } finally { core.call = call; }
    return [stores.useHistoryStore.getState().currentSnapshot?.description ?? null, stores.useAppStore.getState().engineError];
  };
  // An engine from before calibrations has none to lose.
  const [step, problem] = await rename('Lid', "Unknown operation 'getCalibration'");
  assert.ok(step && step !== 'Import boxes');
  assert.equal(problem, null);
  assert.deepEqual(await rename('Base', 'no answer'), [null, 'Could not save Undo snapshot: no answer']);
});

test('opening a project says when it had a pressure advance pattern without its object', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  await stores.runOtherCalibration('PA Calibration', { mode: 2, start: 0, end: 0.08, step: 0.005,
    extruder_id: 0, print_numbers: true, accelerations: [500], speeds: [100] }, {});
  await core.call('saveProject', { path: '/out/pattern.3mf' });
  const files = unzipSync(core.readFile('/out/pattern.3mf'));
  const settings = 'Metadata/model_settings.config';
  // Neither the mark of the object nor its name says that the pattern is its own.
  files[settings] = strToU8(strFromU8(files[settings]).replace(/<metadata key="pa_pattern"[^>]*\/>/g, '').replace('value="pa_pattern_', 'value="cube_'));
  const messages = [];
  for (const bytes of [core.readFile('/out/pattern.3mf'), zipSync(files)]) {
    stores.app.toasts.length = 0;
    assert.equal(await stores.useAppStore.getState().openProjectFile(new File([bytes], 'pattern.3mf')), true);
    messages.push(stores.app.toasts.map(([text]) => text));
  }
  const opened = 'Opened project: pattern.3mf';
  assert.deepEqual(messages, [[opened], [opened, 'A pressure advance pattern without its handle object was removed.']]);
});

test('the object list follows the plate while its panel is closed', async () => {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  const [box] = await loadBoxes(stores, [20], [30]);
  await stores.usePlateStore.getState().deleteObject(box.id);
  for (let i = 0; i < 50 && stores.useObjectListStore.getState().objects.length !== 1; i++) await tick();
  assert.deepEqual(stores.useObjectListStore.getState().objects.map(object => object.id), stores.usePlateStore.getState().objects.map(object => object.id));
});

test('each plate keeps its result until an edit, without leaving the tab', async () => {
  const stores = await startStores({
    listPlates: () => [{ index: 0, instances: [{}] }, { index: 1, instances: [{}] }],
    slice: async ({ plateIndex }) => ({ gcode: new Uint8Array([plateIndex]), layers: plateIndex + 1 }),
  });
  const app = () => stores.useAppStore.getState();
  const plates = () => stores.usePlatesStore.getState();
  await plates().sliceAll();
  assert.equal(app().sliceResult.layers, 2);
  plates().setActivePlate(0);
  assert.equal(app().sliceResult.layers, 1);
  assert.equal(app().sessionRecovery, 'cached');
  plates().setActivePlate(1);
  assert.equal(app().sliceResult.layers, 2);

  // The plate on screen has no result, and the change still drops the other one.
  await plates().sliceAll();
  app().showPlateResult(9);
  stores.useAppStore.setState(s => ({ currentConfig: { ...s.currentConfig, layer_height: '0.1' } }));
  plates().setActivePlate(0);
  assert.equal(app().sliceResult, null);
});

test('a phone keeps fewer plate results, and a plate without one is not shown as cached', async () => {
  const kept = async deviceMemory => {
    Object.defineProperty(navigator, 'deviceMemory', { value: deviceMemory, configurable: true });
    const stores = await startStores({
      listPlates: () => [0, 1, 2, 3].map(index => ({ index, instances: index < 3 ? [{}] : [] })),
      slice: async ({ plateIndex }) => ({ gcode: new Uint8Array(20 << 20), layers: plateIndex + 1 }),
    });
    await stores.usePlatesStore.getState().sliceAll();
    const states = [0, 1, 2, 3].map(index => {
      stores.usePlatesStore.getState().setActivePlate(index);
      const { sliceResult, sessionRecovery } = stores.useAppStore.getState();
      return sliceResult ? `${sessionRecovery} ${sliceResult.layers}` : sessionRecovery;
    });
    delete navigator.deviceMemory;
    return states;
  };
  assert.deepEqual(await kept(8), ['cached 1', 'cached 2', 'cached 3', 'idle']);
  assert.deepEqual(await kept(4), ['idle', 'idle', 'cached 3', 'idle']);
});

test('another plate or project never shows the last toolpaths', async () => {
  const stores = await startStores({
    listPlates: () => [{ index: 0, instances: [{}] }, { index: 1, instances: [{}] }],
    openProject: () => ({ objects: [] }),
    getPresetConfig: () => ({}),
  });
  await stores.usePlatesStore.getState().fetchPlates();
  const { resets } = stores.preview.getState();
  stores.usePlatesStore.getState().setActivePlate(1);
  assert.equal(stores.preview.getState().resets, resets + 1);
  // Restoring an undo step selects the same plate again: the outdated preview stays.
  stores.usePlatesStore.getState().setActivePlate(1);
  assert.equal(stores.preview.getState().resets, resets + 1);
  assert.equal(await stores.useAppStore.getState().openProjectFile(new File(['x'], 'next.3mf')), true);
  assert.equal(stores.preview.getState().resets, resets + 2);
});

test('the plate that takes the place of a deleted one does not show its toolpaths', async () => {
  let plates = [{ index: 0, instances: [{}] }, { index: 1, instances: [{}] }];
  const stores = await startStores({
    listPlates: () => plates,
    deletePlate: () => { plates = [{ index: 0, instances: [{}] }]; },
  });
  await stores.usePlatesStore.getState().fetchPlates();
  const { resets } = stores.preview.getState();
  await stores.usePlatesStore.getState().deletePlate(0);
  assert.equal(stores.usePlatesStore.getState().plates.length, 1);
  assert.equal(stores.preview.getState().resets, resets + 1);
});
