/** Typing, applying and closing a text while the engine or another edit is busy. The real stores over a fake engine. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores, slicedResult } from './lib/storeHarness.mjs';

after(removeStores);
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

const cube = { id: 1, name: 'cube', volumes: 1, size: [20, 20, 20],
  instances: [{ id: 1, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] };
const stored = { objectId: 1, volumeId: 2, text: 'Original', fontName: 'DejaVu Sans', fontPath: '/fonts/DejaVuSans.ttf',
  size: 10, depth: 1, rotation: 0.5 };

/**
 * A cube with the stored text on it, open in the panel. `model` is the text the engine holds and `updates` lists what
 * reached it. `hold` keeps the next text operation unanswered until `answer()`, or `answer(error)` for one that fails.
 * With `lose` the engine does the next one, but its reply cannot be read. With `broken` it cannot open a project.
 */
async function openText(t, prefs, fontName = stored.fontName) {
  const session = { model: stored.text, updates: [], deleted: [], exported: undefined, sliced: undefined, hold: false, answer: undefined,
    lose: false, broken: false, fontGate: undefined, fontRequests: [] };
  const files = new Map();
  const reply = result => {
    if (!session.lose) return result;
    session.lose = false;
    throw Object.assign(new Error('unreadable'), { name: 'LostReplyError' });
  };
  const answered = () => session.hold && new Promise((resolve, reject) => {
    session.hold = false;
    session.answer = error => error ? reject(error) : resolve();
  });
  const stores = await startStores({
    getText: () => ({ ...stored, fontName, fontPath: '<embedded_font>', text: session.model }),
    updateText: async params => {
      session.updates.push(params);
      await answered();
      session.model = params.text;
      return reply({ ...stored, triangleCount: 1, missingGlyphs: [] });
    },
    addText: async ({ objectId, text, plateIndex }) => {
      session.plate = plateIndex;
      await answered();
      session.model = text;
      return reply({ objectId: objectId ?? 7, volumeId: 8 });
    },
    deleteVolume: args => { session.deleted.push(['deleteVolume', args]); session.model = stored.text; return {}; },
    saveProject: ({ path }) => { files.set(path, session.model); return {}; },
    openProject: ({ path }) => {
      if (session.broken) throw new Error('broken');
      session.model = files.get(path) ?? 'Another project';
      return { objects: [cube] };
    },
    slice: async () => { session.sliced = session.model; return slicedResult().sliceResult; },
    getObjectTree: () => ({ objects: [{ id: 1, name: 'cube', volumes: [] }] }),
    normalizeOptions: ({ options }) => ({ options, errors: [] }),
    removeFilamentSlot: () =>({ baseline: {}, config: {}, overrides: {}, rules: {} }),
  });
  Object.assign(stores.engine.config, { printer_settings_id: 'Printer A', print_settings_id: '0.20mm', filament_settings_id: 'PLA' });
  const { engine, app, useTextStore, useHistoryStore, useAppStore, usePlateStore, useChanges } = stores;
  Object.assign(app.prefs, prefs);
  useAppStore.setState({ currentConfig: { ...engine.config } });
  engine.listObjects = async () => [cube];
  engine.deleteObject = async objectId => { session.deleted.push(['deleteObject', { objectId }]); session.model = stored.text; };
  engine.readFile = async path => { session.exported = files.get(path); return new Uint8Array([1]); };
  globalThis.fetch = async (url, options) => {
    if (!String(url).includes('/fonts/')) return new Response(null, { status: 404 });
    session.fontRequests.push(options);
    if (!String(url).endsWith('.ttf')) return new Response(null, { status: 404 });
    await session.fontGate;
    return new Response(new Uint8Array([1]));
  };
  globalThis.document = { createElement: () => ({ click() {} }) };
  t.after(() => { delete globalThis.document; return useTextStore.getState().close(); });
  await usePlateStore.getState().refreshObjects();
  await useHistoryStore.getState().initHistory();
  await useHistoryStore.getState().commitTransaction('Import');
  await useTextStore.getState().openForEdit(1, 2);
  assert.equal(useTextStore.getState().text, stored.text);
  return Object.assign(session, { stores, text: useTextStore.getState, app: useAppStore.getState,
    isPending: () => useChanges.getState().pending > 0,
    move: () => usePlateStore.getState().setInstanceTransform(1, 1, { offset: [5, 0, 0] }),
    /** The undo steps after the import. */
    steps: () => [...useHistoryStore.getState().past, useHistoryStore.getState().currentSnapshot].slice(2).map(({ description }) => description) });
}

const otherFont = () => ({ id: 'other', name: 'Other', fileName: 'Other.ttf', url: '/fonts/Other.ttf' });

/** Types a text and waits until it shows in the model. */
async function preview(session, text) {
  session.text().setText(text);
  await session.text().updateText();
  assert.equal(session.model, text);
}

/** A live edit, then an Apply that the engine has not answered yet. */
async function startApply(t) {
  const session = await openText(t);
  await preview(session, 'Preview');
  session.hold = true;
  session.text().setText('Applied');
  const apply = session.text().updateText(true);
  await settle();
  return { session, apply };
}

test('closing while the first live edit is still running puts the text back', async t => {
  const session = await openText(t);
  session.hold = true;
  session.text().setText('Edited');
  const update = session.text().updateText();
  await settle();
  const close = session.text().close();
  assert.equal(session.text().isOpen, false);
  await settle();
  session.answer();
  await Promise.all([update, close]);
  assert.deepEqual(session.updates.map(({ text }) => text), ['Edited', 'Original']);
  assert.deepEqual([session.steps(), session.isPending()], [[], false]);
});

for (const [title, start] of Object.entries({
  'a live edit': session => { void session.text().setFont(otherFont()); return session.text().updateText(); },
  'an Apply': session => { void session.text().setFont(otherFont()); return session.text().updateText(true); },
  'an Add': session => { session.text().openForAdd(1); void session.text().setFont(otherFont()); return session.text().addText(); },
})) {
  test(`closing and saving do not wait for the font of ${title}, which then stays away from the model`, async t => {
    const session = await openText(t);
    let release;
    session.fontGate = new Promise(resolve => { release = resolve; });
    const work = start(session);
    await settle();
    await session.text().close();
    await session.app().saveProjectFile();
    assert.deepEqual([session.exported, session.isPending()], ['Original', false]);
    release();
    await work;
    assert.deepEqual([session.model, session.updates, session.steps()], ['Original', [], []]);
    assert.ok(session.fontRequests.every(({ signal }) => signal instanceof AbortSignal), 'a download has a time limit');
  });
}

test('an applied edit survives closing before the engine has answered', async t => {
  const { session, apply } = await startApply(t);
  const close = session.text().close();
  session.answer();
  await Promise.all([apply, close]);
  assert.deepEqual([session.model, session.steps()], ['Applied', ['Update 3D text']]);
});

test('closing before a failed Apply has answered puts the text back', async t => {
  const { session, apply } = await startApply(t);
  const close = session.text().close();
  await settle();
  assert.equal(session.isPending(), true, 'the preview is still in the model');
  session.answer(new Error('failed'));
  await Promise.all([apply, close]);
  assert.deepEqual([session.model, session.steps(), session.isPending()], ['Original', [], false]);
});

test('a text opened again before a failed Apply has answered shows what the model goes back to', async t => {
  const { session, apply } = await startApply(t);
  void session.text().close();
  const reopened = session.text().openForEdit(1, 2);
  await settle();
  session.answer(new Error('failed'));
  await Promise.all([apply, reopened]);
  assert.deepEqual([session.model, session.text().text], ['Original', 'Original']);
});

test('a failed Apply in an open panel is undone when it closes', async t => {
  const { session, apply } = await startApply(t);
  session.answer(new Error('failed'));
  await apply;
  assert.equal(session.text().error, 'failed');
  assert.equal(session.isPending(), true);
  await session.text().close();
  assert.equal(session.model, 'Original');
});

test('a text counts as a change on its way from the first letter, and drops the finished slice', async t => {
  const session = await openText(t);
  session.stores.useAppStore.setState(slicedResult());
  session.text().setText('Typed');
  assert.deepEqual([session.isPending(), session.app().sliceResult, session.updates], [true, null, []]);
  await session.text().close();
  assert.deepEqual([session.isPending(), session.updates], [false, []]);
});

test('a slice has the text that was typed, and the panel stays open', async t => {
  const session = await openText(t);
  await session.app().startSlice();
  assert.deepEqual(session.updates, [], 'nothing was edited');
  await preview(session, 'Edited');
  await session.app().startSlice();
  assert.deepEqual([session.sliced, session.steps(), session.isPending()], ['Edited', ['Update 3D text'], false]);
  assert.ok(session.app().sliceResult);
  // Not even sent to the engine yet.
  session.text().setText('Typed');
  await session.app().startSlice();
  assert.deepEqual([session.sliced, session.steps().length, session.text().isOpen], ['Typed', 2, true]);
  await session.text().close();
  assert.equal(session.model, 'Typed');
  assert.ok(session.app().sliceResult, 'there was nothing to take back');
});

test('a text that cannot be applied is taken back before a slice', async t => {
  const session = await openText(t);
  await preview(session, 'Preview');
  session.hold = true;
  const slicing = session.app().startSlice();
  await settle();
  session.answer(new Error('failed'));
  await slicing;
  assert.deepEqual([session.sliced, session.steps(), session.text().error], ['Original', [], 'failed']);
});

test('a project saved while the panel closes has the text without the preview', async t => {
  const session = await openText(t);
  await preview(session, 'Preview');
  session.hold = true;
  const close = session.text().close();
  await settle();
  const save = session.app().saveProjectFile();
  await settle();
  assert.equal(session.exported, undefined);
  session.answer();
  await Promise.all([close, save]);
  assert.deepEqual([session.exported, session.text().isOpen], ['Original', false]);
});

for (const [target, deleted] of [[1, ['deleteVolume', { objectId: 1, volumeId: 8 }]], [null, ['deleteObject', { objectId: 7 }]]]) {
  test(`closing before the text is added ${target ? 'to an object' : 'as an object'} takes it out again, and a save waits`, async t => {
    const session = await openText(t);
    session.text().openForAdd(target);
    session.hold = true;
    const add = session.text().addText();
    await settle();
    const close = session.text().close();
    const save = session.app().saveProjectFile();
    await settle();
    assert.equal(session.exported, undefined);
    session.answer();
    await Promise.all([add, close, save]);
    assert.deepEqual([session.deleted, session.steps(), session.exported], [[deleted], [], 'Original']);
  });
}

for (const error of [undefined, new Error('failed')]) {
  test(`what is typed while a text is being added ${error ? 'goes with a failed Add' : 'is in the save'}`, async t => {
    const session = await openText(t);
    session.text().openForAdd(1);
    session.text().setText('Early');
    session.hold = true;
    const add = session.text().addText();
    await settle();
    session.text().setText('Final');
    const save = session.app().saveProjectFile();
    await settle();
    assert.equal(session.exported, undefined);
    session.answer(error);
    await Promise.all([add, save]);
    assert.deepEqual([session.exported, session.steps(), session.text().text, session.text().error, session.isPending()], error
      ? ['Original', [], 'Final', 'failed', false] : ['Final', ['Add 3D text', 'Update 3D text'], 'Final', null, false]);
    assert.deepEqual(session.updates.map(({ volumeId }) => volumeId), error ? [] : [8]);
  });
}

test('a save during an Apply takes that Apply, and then what was typed after it', async t => {
  const { session, apply } = await startApply(t);
  const save = session.app().saveProjectFile();
  await settle();
  session.text().setText('Later');
  session.answer();
  await Promise.all([apply, save]);
  assert.deepEqual(session.updates.map(({ text }) => text), ['Preview', 'Applied', 'Later']);
  assert.deepEqual([session.steps().length, session.exported], [2, 'Later']);
});

test('a live edit whose reply is lost is taken back when the panel closes', async t => {
  const session = await openText(t);
  session.lose = true;
  await preview(session, 'Preview');
  await session.text().close();
  assert.deepEqual([session.model, session.isPending()], ['Original', false]);
});

test('text on its own is added to the active plate', async t => {
  const session = await openText(t);
  session.stores.usePlatesStore.setState({ activePlateIndex: 1 });
  session.text().openForAdd();
  await session.text().addText();
  assert.equal(session.plate, 1);
});

test('an Add whose reply is lost goes back to the last step, and says why', async t => {
  const session = await openText(t);
  session.text().openForAdd(1);
  session.lose = true;
  await session.text().addText();
  assert.deepEqual([session.model, session.steps(), session.text().isOpen, session.app().engineError], ['Original', [], false, 'unreadable']);
  assert.equal(session.stores.useHistoryStore.getState().outOfStep, false);
});

for (const broken of [false, true]) {
  test(`a text that cannot be taken back ${broken ? 'stops slicing when the last step is lost too' : 'goes with the last step'}`, async t => {
    const session = await openText(t);
    await preview(session, 'Preview');
    Object.assign(session, { hold: true, broken });
    const close = session.text().close();
    await settle();
    session.answer(new Error('failed'));
    await close;
    await session.app().startSlice();
    assert.deepEqual([session.model, session.sliced, session.app().engineError, session.isPending()], broken
      ? ['Preview', undefined, 'Undo failed: failed', false] : ['Original', 'Original', null, false]);
  });
}

test('a stopped engine ends the text, and the next one gets nothing of it', async t => {
  const session = await openText(t);
  const { useEngineStatus } = session.stores;
  await preview(session, 'Preview');
  session.text().setText('Typed');
  useEngineStatus.setState({ stopped: true });
  await settle();
  assert.deepEqual([session.text().isOpen, session.isPending()], [false, false]);
  useEngineStatus.setState({ stopped: false });
  await session.app().openProjectFile(new File(['x'], 'other.3mf'));
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(session.updates.map(({ text }) => text), ['Preview']);
});

test('without its font a text changes only when another font is applied, so Close and Reset have nothing to take back', async t => {
  const session = await openText(t, undefined, 'Slow Serif');
  const missing = () => [session.text().fontMissingName, session.text().selectedFont, session.isPending(), session.updates];
  // The list of fonts can arrive late.
  await session.text().loadFonts();
  assert.deepEqual(missing(), ['Slow Serif', null, false, []]);
  const pick = async text => {
    await session.text().setFont(otherFont());
    session.text().setText(text);
    await session.text().updateText();
    assert.deepEqual([session.isPending(), session.model], [true, 'Original']);
  };
  await pick('Preview');
  await session.text().resetParams();
  assert.deepEqual(missing(), ['Slow Serif', null, false, []]);
  await pick('Preview');
  await session.text().close();
  assert.deepEqual([session.isPending(), session.updates], [false, []]);

  await session.text().openForEdit(1, 2);
  await pick('Applied');
  await session.text().updateText(true);
  // The new font is there, so live edits show again.
  await preview(session, 'Live');
  await session.text().close();
  assert.deepEqual(session.updates.map(({ text, fontName }) => [text, fontName]), [['Applied', 'Other'], ['Live', 'Other'], ['Applied', 'Other']]);
});

test('Reset also goes back to the font of the text', async t => {
  const session = await openText(t);
  await session.text().setFont(otherFont());
  await preview(session, 'Preview');
  await session.text().resetParams();
  assert.deepEqual([session.text().selectedFont.name, session.updates.at(-1).fontName], ['DejaVu Sans', 'DejaVu Sans']);
});

test('a font file that was slow to read is kept for the text it was picked for', async t => {
  const session = await openText(t);
  let release;
  const loading = session.text().loadCustomFontFile({ name: 'SlowSerif.ttf', arrayBuffer: () => new Promise(resolve => { release = () => resolve(new ArrayBuffer(1)); }) });
  await session.text().openForEdit(1, 2);
  release();
  await loading;
  assert.deepEqual([session.text().selectedFont.name, session.isPending()], ['DejaVu Sans', false]);
  assert.ok(session.text().fonts.some(({ name }) => name === 'SlowSerif'), 'it can still be picked from the list');
});

test('the undo step of another edit has no text that was not applied', async t => {
  const session = await openText(t);
  const { undo, redo } = session.stores.useHistoryStore.getState();
  // The engine refuses the first text, so it is taken back before the move.
  await preview(session, 'Refused');
  session.hold = true;
  const moving = session.move();
  await settle();
  session.answer(new Error('failed'));
  await moving;
  assert.deepEqual([session.model, session.steps()], ['Original', ['Transform object']]);

  // The next one is applied, in a step of its own.
  await preview(session, 'Preview');
  await session.move();
  await session.text().close();
  assert.deepEqual([session.model, session.steps()], ['Preview', ['Transform object', 'Update 3D text', 'Transform object']]);
  await undo();
  await undo();
  assert.equal(session.model, 'Original');
  await redo();
  assert.equal(session.model, 'Preview');
});

test('Undo takes the text being typed back and closes the panel', async t => {
  const session = await openText(t);
  await session.move();
  await preview(session, 'Preview');
  await session.stores.useHistoryStore.getState().undo();
  assert.deepEqual([session.text().isOpen, session.isPending(), session.steps(), session.updates.at(-1).text], [false, false, [], 'Original']);
  await session.stores.useHistoryStore.getState().redo();
  assert.deepEqual([session.model, session.steps()], ['Original', ['Transform object']]);
});

test('New project and Open close the text before the model is replaced', async t => {
  for (const [name, replace] of Object.entries({
    'New project': ({ stores }) => stores.requestNewProject(),
    Open: ({ app }) => app().openProjectFile(new File(['x'], 'other.3mf')),
  })) await t.test(name, async t => {
    const session = await openText(t);
    await preview(session, 'Preview');
    session.updates.length = 0;
    const count = () => session.stores.engine.calls.filter(([op]) => op === 'openProject' || op === 'addPlate').length;
    const before = count();
    // Typed while the question or the file is being read.
    const replacing = replace(session);
    session.text().setText('Late');
    await replacing;
    assert.ok(count() > before);
    const after = session.updates.length;
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.deepEqual([session.text().isOpen, session.isPending(), session.updates.length], [false, false, after]);
  });
});

test('an import and the removal of a filament leave a typed text in a step of its own', async t => {
  const session = await openText(t);
  await preview(session, 'Preview');
  await session.app().importModelFile(new File(['x'], 'part.stl'));
  assert.deepEqual(session.steps(), ['Update 3D text', 'Import part.stl']);
  session.stores.useAppStore.setState({ selectedFilaments: ['PLA', 'PLA'] });
  await session.text().openForEdit(1, 2);
  await preview(session, 'Again');
  await session.app().removeFilamentSlot(1);
  assert.equal(session.app().engineError, null);
  assert.deepEqual(session.steps().slice(2), ['Update 3D text', 'Remove filament']);
});

test('a setting changed while a text is typed applies the text only when a slice follows', async t => {
  for (const autoSliceAfterChange of [false, true]) {
    const session = await openText(t, { autoSliceAfterChange });
    await preview(session, 'Preview');
    await session.app().applyOptionChange('layer_height', '0.3', 'print');
    await settle();
    assert.deepEqual([session.steps(), session.sliced], autoSliceAfterChange ? [['Update 3D text'], 'Preview'] : [[], undefined]);
    await session.text().close();
  }
});

test('opening another text while the first one closes keeps the new one open', async t => {
  const session = await openText(t);
  await preview(session, 'Edited');
  session.hold = true;
  const close = session.text().close();
  await settle();
  const open = session.text().openForEdit(1, 3);
  session.answer();
  await Promise.all([close, open]);
  assert.equal(session.text().isOpen, true);
});

test('Reset shows the text of the model, and what is typed after it stays', async t => {
  const session = await openText(t);
  await preview(session, 'Preview');
  session.hold = true;
  const reset = session.text().resetParams();
  assert.equal(session.text().text, 'Original');
  await settle();
  session.text().setText('Typed');
  session.answer();
  await reset;
  assert.deepEqual([session.model, session.text().text, session.isPending()], ['Original', 'Typed', true]);
  await session.text().updateText();
  assert.equal(session.model, 'Typed');
});

test('the rotation is sent when it was edited, also back to 0, and never on its own', async t => {
  const session = await openText(t);
  await session.text().updateText();
  session.text().setRotation(0);
  await session.text().updateText();
  assert.deepEqual(session.updates.map(({ rotation }) => rotation), [undefined, 0]);
});
