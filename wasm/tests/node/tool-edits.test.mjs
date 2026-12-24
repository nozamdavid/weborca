/** Cut, repair, the edit tools, painting and text: a slice waits for them, and a failed one leaves no undo step. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores } from './lib/storeHarness.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
after(removeStores);

const cube = id => ({ id, name: `cube ${id}`, volumes: 1, size: [20, 20, 20],
  instances: [{ id, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] });
const text = { objectId: 1, volumeId: 2, text: 'Original', fontName: 'DejaVu Sans', fontPath: '/fonts/DejaVuSans.ttf', size: 10, depth: 1 };

/** Each tool with the engine operation it runs, its undo step and how the user starts it. */
const tools = {
  cut: ['cutObject', 'Cut object', ({ useCutStore }) => {
    useCutStore.setState({ isCutActive: true, selectedObjectId: 1 });
    return useCutStore.getState().performCut();
  }],
  repair: ['repairObject', 'Repair mesh', ({ useRepairStore }) => {
    useRepairStore.setState({ selectedObjectId: 1 });
    return useRepairStore.getState().repairSelected();
  }],
  'auto-orient': ['autoOrient', 'Auto-orient', ({ useEditOpsStore }) => useEditOpsStore.getState().autoOrient([1])],
  'place on face': ['placeOnFace', 'Place on face', ({ useEditOpsStore }) => {
    useEditOpsStore.setState({ flattenObjectId: 1 });
    return useEditOpsStore.getState().applyPlaceOnFace(0);
  }],
  boolean: ['meshBoolean', 'Mesh boolean', ({ useEditOpsStore }) => {
    useEditOpsStore.setState({ booleanTargetObjectId: 1, booleanToolObjectIds: [2] });
    return useEditOpsStore.getState().applyMeshBoolean();
  }],
  simplify: ['simplifyVolume', 'Simplify mesh', ({ useEditOpsStore }) => {
    useEditOpsStore.setState({ simplifyObjectId: 1, simplifyVolumeId: 1 });
    return useEditOpsStore.getState().applySimplify();
  }],
  'split to objects': ['splitObject', 'Split to objects', ({ useEditOpsStore }) => useEditOpsStore.getState().splitSelectedObject(1)],
  'split to parts': ['splitVolume', 'Split to parts', ({ useEditOpsStore }) => useEditOpsStore.getState().splitSelectedVolume(1, 1)],
  SVG: ['addSvg', 'Add SVG', ({ useEditOpsStore }) => useEditOpsStore.getState().applyAddSvg('<svg/>', 1, null)],
  'brim ears': ['setBrimEars', 'Add brim ear', ({ useEditOpsStore }) => {
    useEditOpsStore.setState({ brimEarsObjectId: 1, brimPoints: [] });
    return useEditOpsStore.getState().addBrimEar([1, 2, 0]);
  }],
  'clear paint': ['clearPaint', 'Clear support painting', ({ usePaintToolsStore }) => {
    usePaintToolsStore.setState({ selectedObjectId: 1, selectedVolumeId: 1, layer: 'support' });
    return usePaintToolsStore.getState().clearCurrentPaint();
  }],
  'add text': ['addText', 'Add 3D text', ({ useTextStore }) => {
    useTextStore.getState().openForAdd();
    return useTextStore.getState().addText();
  }],
  'apply text': ['updateText', 'Update 3D text', async ({ useTextStore }) => {
    await useTextStore.getState().openForEdit(1, 2);
    useTextStore.setState({ text: 'Edited' });
    return useTextStore.getState().updateText(true);
  }],
};

/** Two cubes, and an engine that answers `operation` with `reply()` when `answer` is called. */
async function start(operation, reply) {
  let paint = 'painted', answer;
  const answered = new Promise(resolve => { answer = resolve; });
  const slices = [];
  const stores = await startStores({
    getText: () => text,
    getPaintData: () => ({ data: paint }),
    [operation]: async () => { await answered; paint = ''; return reply(); },
    slice: async () => { slices.push(operation); return { gcode: new Uint8Array([1]), layers: 1 }; },
  });
  const profiles = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes('/fonts/') ? new Response(String(url).endsWith('.ttf') ? new Uint8Array([1]) : null,
    { status: String(url).endsWith('.ttf') ? 200 : 404 }) : profiles(url);
  stores.engine.listObjects = async () => [cube(1), cube(2)];
  await stores.usePlateStore.getState().refreshObjects();
  await stores.useHistoryStore.getState().initHistory();
  return { ...stores, slices, answer, running: () => stores.engine.calls.some(([op]) => op === operation),
    steps: () => stores.useHistoryStore.getState().past.length };
}

test('a slice waits for a running tool, which is one undo step', async t => {
  for (const [name, [operation, description, run]] of Object.entries(tools)) await t.test(name, async () => {
    const stores = await start(operation, () => ({ success: true, objectId: 1, volumeId: 3 }));
    const before = stores.steps();
    const running = run(stores);
    while (!stores.running()) await tick();
    const slicing = stores.useAppStore.getState().startSlice();
    await tick();
    assert.deepEqual(stores.slices, [], 'the slice waits');
    stores.answer();
    await running;
    await slicing;
    assert.deepEqual(stores.slices, [operation]);
    assert.equal(stores.steps(), before + 1);
    assert.equal(stores.useHistoryStore.getState().currentSnapshot.description, description);
  });
});

test('a tool that fails leaves no undo step', async t => {
  for (const [name, [operation, , run]] of Object.entries(tools)) await t.test(name, async () => {
    const stores = await start(operation, () => { throw new Error('The engine refused'); });
    const before = stores.steps();
    stores.answer();
    await run(stores);
    assert.equal(stores.steps(), before);
  });
});

test('two quick clicks add two brim ears, and a refused one disappears again', async () => {
  const sent = [];
  const { useEditOpsStore, usePlateStore, useHistoryStore } = await startStores({
    setBrimEars: async ({ points }) => { await tick(); sent.push(points.length); return { success: points.length < 3, error: 'Too many' }; },
  });
  usePlateStore.setState({ objects: [cube(1)] });
  await useHistoryStore.getState().initHistory();
  useEditOpsStore.setState({ brimEarsObjectId: 1, brimPoints: [] });
  const ears = useEditOpsStore.getState();
  assert.deepEqual(await Promise.all([ears.addBrimEar([1, 0, 0]), ears.addBrimEar([2, 0, 0])]), [true, true]);
  assert.deepEqual(sent, [1, 2]);
  assert.equal(await ears.addBrimEar([3, 0, 0]), false);
  assert.equal(useEditOpsStore.getState().brimPoints.length, 2);
  assert.equal(useEditOpsStore.getState().error, 'Too many');
});

test('the colour tool follows the filament slots', async () => {
  const { useAppStore, usePaintToolsStore } = await startStores();
  const tool = usePaintToolsStore.getState;
  const setSlots = (...colors) => useAppStore.setState(state => ({ currentConfig: { ...state.currentConfig, filament_colour: colors.join(';') } }));
  assert.deepEqual(tool().filamentColors, ['#FFFFFF']);
  setSlots('#FFFFFF', '#FF0000', '#00FF00');
  tool().setActiveFilament(3);
  setSlots('#FFFFFF', '#0000FF', '#00FF00');
  assert.deepEqual([tool().activeFilament, tool().filamentColors[1]], [3, '#0000FF']);
  setSlots('#FFFFFF', '#0000FF');
  assert.deepEqual([tool().activeFilament, tool().filamentColors.length], [2, 2]);
});

test('a stroke that is dropped with its slot sends nothing more, and does not bring the old paint back', async () => {
  const { StrokeCollector, engine } = await startStores({ getPaintData: () => ({ data: 'painted' }) });
  const collector = new StrokeCollector();
  await collector.beginStroke({ objectId: 1, volumeId: 1, layer: 'color', state: 2 });
  collector.addPoint([1, 1, 1], 0);
  collector.cancelStroke(false);
  await new Promise(resolve => setTimeout(resolve, 60));
  await collector.endStroke();
  assert.deepEqual(engine.calls.map(([op]) => op), ['getPaintData']);
});

test('a slice holds the text as it is on screen', async () => {
  let model = 'Original', sliced;
  const stores = await start('unused');
  const { useTextStore, useAppStore, engine } = stores;
  const call = engine.call;
  engine.call = async (op, args) => {
    if (op === 'updateText') { model = args.text; return text; }
    return call(op, args);
  };
  engine.slice = async () => { sliced = model; return { gcode: new Uint8Array([1]), layers: 1 }; };
  await useTextStore.getState().openForEdit(1, 2);
  useTextStore.getState().setText('Typed just now');
  await useAppStore.getState().startSlice();
  assert.equal(sliced, 'Typed just now');
  await useTextStore.getState().close();
  assert.equal(model, 'Typed just now', 'closing the panel later does not change the sliced model');
  assert.ok(useAppStore.getState().sliceResult);
});
