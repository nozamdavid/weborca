/** Edits and imports that are still under way while another project takes the place of the open one. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores } from './lib/storeHarness.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
/** A reply that arrives when the test says so. */
const later = () => {
  let arrive;
  const reply = new Promise(resolve => { arrive = resolve; });
  return { reply, arrive };
};
after(removeStores);

const object = (id, name) => ({ id, name, volumes: 1, size: [20, 20, 20], instances: [{ id, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] });
const project = name => new File(['ok'], name);
const MOVE = [1, 1, { offset: [30, 30, 0] }];

/** A cube in an engine that keeps a list of objects, and the count of project changes that `autosave.ts` keeps. */
async function start(operations = () => ({})) {
  let objects = [object(1, 'cube')];
  const add = name => { objects = [...objects, object(objects.length + 1, name)]; return { objects }; };
  const stores = await startStores({
    getObjectTree: () => ({ objects }),
    deleteObject: ({ objectId }) => { objects = objects.filter(({ id }) => id !== objectId); return {}; },
    openProject: () => { objects = [object(9, 'other')]; return { objects }; },
    addModel: ({ name }) => add(name),
    addSvg: ({ name }) => add(name),
    listPlates: () => [0, 1].map(index => ({ index, name: `Plate ${index + 1}`, instances: [] })),
    ...operations(add),
  });
  const { useAppStore, usePlateStore, useHistoryStore, usePlatesStore, app } = stores;
  stores.engine.listObjects = async () => objects;
  await usePlateStore.getState().refreshObjects();
  await useHistoryStore.getState().initHistory();
  usePlateStore.subscribe((state, previous) => { if (state.objects !== previous.objects) app.revision++; });
  useHistoryStore.subscribe((state, previous) => { if (state.currentSnapshot !== previous.currentSnapshot) app.revision++; });
  return { ...stores, names: () => objects.map(({ name }) => name), getState: useAppStore.getState,
    move: () => usePlateStore.getState().setInstanceTransform(...MOVE),
    placed: () => stores.engine.calls.filter(([op]) => op === 'placeObjects').map(([, { plateIndex }]) => plateIndex),
    showPlate: index => usePlatesStore.getState().setActivePlate(index) };
}

test('an edit on its way when a download ends is asked about before the download opens', async () => {
  const moved = later(), downloaded = later();
  const { app, names, move, requestOpenProject } = await start(() => ({ setInstanceTransform: () => moved.reply }));
  const opening = requestOpenProject(() => downloaded.reply);
  await tick();
  assert.equal(app.confirms, 1);
  const moving = move();
  app.confirm = false;
  downloaded.arrive(project('download.3mf'));
  await tick();
  moved.arrive({});
  await moving;
  assert.equal(await opening, false);
  assert.equal(app.confirms, 2);
  assert.deepEqual(names(), ['cube']);
});

test('a change that lands while the question is open is asked about again', async () => {
  const { app, names, move, requestOpenProject } = await start();
  // The first question is answered with yes, just after an edit. The second one with no.
  Object.defineProperty(app, 'confirm', { get: () => {
    if (app.confirms > 1) return false;
    void move();
    return true;
  } });
  assert.equal(await requestOpenProject(project('other.3mf')), false);
  assert.equal(app.confirms, 2);
  assert.deepEqual(names(), ['cube']);
});

test('New project also removes what a paste on its way adds', async () => {
  const pasted = later();
  const { names, requestNewProject, usePlateStore, useHistoryStore } = await start(add => ({
    pasteSelection: async () => { await pasted.reply; return { objectIds: [add('copy').objects.at(-1).id] }; },
  }));
  usePlateStore.setState({ clipboard: [{ objectId: 1, instanceId: 1 }] });
  const pasting = usePlateStore.getState().pasteClipboard();
  await tick();
  const replacing = requestNewProject();
  await tick();
  pasted.arrive();
  await pasting;
  assert.equal(await replacing, true);
  assert.deepEqual(names(), []);
  assert.deepEqual(usePlateStore.getState().objects, []);
  assert.equal(useHistoryStore.getState().currentSnapshot.isEmpty, true);
});

test('another project closes the STEP options, and the files after it are not imported', async () => {
  const { getState, names, importDroppedFiles, requestOpenProject } = await start();
  const dropping = importDroppedFiles([project('a.step'), project('b.stl')]);
  await tick();
  const dialog = getState().stepImportState;
  assert.equal(dialog.file.name, 'a.step');
  assert.equal(await requestOpenProject(project('other.3mf')), true);
  assert.equal(getState().stepImportState, null);
  await dropping;
  // An Import button that was pressed just before has no effect either.
  await getState().importModelFile(dialog.file, {}, false, { target: dialog.target });
  assert.deepEqual(names(), ['other']);
  assert.equal(getState().isModelLoading, false);
});

test('a save counts for the project and the state it exported, and says whether Recent Files has a copy', async t => {
  const exported = later();
  const { app, getState, move, useChanges } = await start(() => ({
    saveProject: ({ path }) => path.startsWith('/out/web_project') ? exported.reply : {},
  }));
  globalThis.document = { createElement: () => ({ click() {} }) };
  t.after(() => { delete globalThis.document; });
  const [revision, number] = [app.revision, useChanges.getState().project];
  const saving = getState().saveProjectFile();
  await tick();
  await move();
  await getState().openProjectFile(project('other.3mf'));
  exported.arrive({});
  await saving;
  assert.notEqual(useChanges.getState().project, number);
  assert.deepEqual(app.saved, [revision, number, false]);
  app.stored = true;
  await getState().saveProjectFile();
  assert.deepEqual(app.saved, [app.revision, useChanges.getState().project, true]);
});

test('a model goes to the plate that was open when the user asked for it', async () => {
  const { getState, names, placed, showPlate } = await start();
  const read = later();
  const slow = project('slow.svg');
  slow.arrayBuffer = () => read.reply;
  const importing = getState().requestImportFile(slow);
  showPlate(1);
  read.arrive(new ArrayBuffer(1));
  await importing;
  assert.deepEqual(names(), ['cube', 'slow.svg']);
  assert.deepEqual(placed(), [0]);
});

test('a model finds its plate after another was deleted, and the active one when its own is gone', async () => {
  const plates = ['A', 'B', 'C'];
  const { getState, importTarget, placed, showPlate, usePlatesStore } = await start(() => ({
    listPlates: () => plates.map((name, index) => ({ index, name, instances: [] })),
    deletePlate: ({ plateIndex }) => { plates.splice(plateIndex, 1); return {}; },
  }));
  const load = target => getState().importModelFile(project('late.stl'), undefined, false, { target });
  showPlate(1);
  const target = importTarget();
  await usePlatesStore.getState().deletePlate(0);
  showPlate(1);
  await load(target);
  assert.deepEqual(placed(), [plates.indexOf('B')]);
  await usePlatesStore.getState().deletePlate(plates.indexOf('B'));
  await load(target);
  assert.deepEqual([plates[placed()[1]], placed().length], ['C', 2]);
});

test('a recent file that is slow to read does not replace what was opened or chosen since', async t => {
  const reads = {};
  globalThis.indexedDB = { open() {
    const opening = { result: { transaction: () => ({ objectStore: () => ({ get: name => reads[name] = {} }) }) } };
    queueMicrotask(() => opening.onsuccess());
    return opening;
  } };
  t.after(() => { delete globalThis.indexedDB; });
  const answer = name => { reads[name].result = { bytes: new Uint8Array([1]) }; reads[name].onsuccess(); };
  for (const [type, extension] of [['project', '3mf'], ['gcode', 'gcode'], ['model', 'stl']]) {
    const { app, getState, names, openRecentFile, requestOpenProject } = await start();
    const slow = openRecentFile({ type, name: `slow.${extension}` });
    await tick();
    await requestOpenProject(project('other.3mf'));
    answer(`slow.${extension}`);
    await slow;
    assert.deepEqual([names(), getState().modelFile.name, app.confirms], [['other'], 'other.3mf', 1], type);

    // Of two recent files the one clicked last is opened.
    const first = openRecentFile({ type, name: `first.${extension}` });
    const second = openRecentFile({ type: 'model', name: 'second.stl' });
    await tick();
    answer('second.stl');
    await second;
    answer(`first.${extension}`);
    await first;
    assert.deepEqual([names(), getState().modelFile.name, app.confirms], [['other', 'second.stl'], 'second.stl', 1], type);
  }
});

test('another project closes the SVG dialog with its file', async () => {
  const { requestOpenProject, useEditOpsStore } = await start();
  const dialog = useEditOpsStore.getState;
  dialog().openSvgDialog();
  dialog().setSvgData('<svg/>', 'old.svg');
  assert.ok(dialog().activeDialog);
  await requestOpenProject(project('other.3mf'));
  assert.deepEqual([dialog().activeDialog, dialog().svgText, dialog().svgFileName], [null, '', '']);
});
