import test from 'node:test';
import assert from 'node:assert/strict';
import { PresetDeletedError, renameUserPreset, deleteUserPreset, duplicateUserPreset, loadUserPresets, mergeUserPresets, rebaseUserPreset, saveUserPreset, transactPresetStorage } from '../../app/src/presets/presetStorage.ts';
import { shownPlaces } from '../../app/src/presets/presetEdits.ts';
import { effectivePreset } from '../../app/src/presets/effectivePreset.ts';
import { verifyCloudEnrollment } from '../../app/src/orcaCloud/journal.ts';
import { createPresetSync } from '../../app/src/orcaCloud/sync.ts';

const KEY = 'orca_user_presets';
function memoryStorage(t) {
  const memory = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) } });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor); else delete globalThis.localStorage; });
  return memory;
}
/** Another tab's work: what the browser holds now. */
const store = (memory, presets, cloud = { accounts: {} }, version = 3) => memory.set(KEY, JSON.stringify({ version, updatedAt: Date.now(), presets, cloud }));
const process = (name, inherits, values = {}, more) => ({ kind: 'process', name, inherits, values, ...more });
const named = async name => (await loadUserPresets()).find(p => p.name === name);
/** What a tab changed, with the settings of the system preset it has selected. */
const edits = (values, system = {}, preset = 'System') => ({ values, system: { preset, values: system } });

test('local parent rename preserves inheritance and referenced deletion is atomic', async t => {
  const memory = memoryStorage(t);
  memory.set(KEY, JSON.stringify([
    process('Parent', 'System', { layer_height: '0.16' }),
    process('Child', 'Parent', { wall_loops: '4' }),
    process('Grandchild', 'Child', { fill_density: '20%' }),
    { kind: 'filament', name: 'Parent', inherits: 'PLA', values: {} }
  ]));
  await renameUserPreset(await named('Parent'), 'Renamed');
  const loaded = await loadUserPresets();
  assert.deepEqual(effectivePreset('process', 'Grandchild', loaded), { preset: 'System', values: { layer_height: '0.16', wall_loops: '4', fill_density: '20%' } });
  assert.equal(loaded.find(p => p.kind === 'filament').name, 'Parent');
  const before = [...memory.entries()];
  await assert.rejects(deleteUserPreset(await named('Renamed')), /inherit/);
  assert.deepEqual([...memory.entries()], before);
  await deleteUserPreset(await named('Grandchild'));
  await deleteUserPreset(await named('Child'));
  await deleteUserPreset(await named('Renamed'));
  assert.deepEqual((await loadUserPresets()).map(p => p.kind), ['filament']);
});

test('presets of an earlier version get an id once, and an import that overwrites one keeps it', async t => {
  const memory = memoryStorage(t);
  const cloudRef = { accountId: 'alice', id: 'one' };
  store(memory, [process('Draft', 'System', { layer_height: '0.3' }, { cloudRef }), process('Fine', 'Draft')], undefined, 2);
  const first = await loadUserPresets();
  assert.equal(new Set(first.map(p => p.id)).size, 2);
  assert.ok(first.every(p => typeof p.id === 'string' && p.id));
  assert.deepEqual(await loadUserPresets(), first);
  const { allPresets } = await mergeUserPresets(stored => ({ allPresets: [process('Draft', 'System', { layer_height: '0.1' }), stored[1], { ...process('Draft', 'PLA'), kind: 'filament' }] }));
  assert.deepEqual(allPresets.slice(0, 2).map(p => p.id), first.map(p => p.id));
  assert.deepEqual(allPresets[0].cloudRef, cloudRef);
  assert.ok(allPresets[2].id && !first.some(p => p.id === allPresets[2].id));
});

test('a new preset never takes the place of one that another tab stored', async t => {
  const memory = memoryStorage(t);
  store(memory, [process('Draft', 'System', { layer_height: '0.3' }, { id: 'a' })]);
  await assert.rejects(saveUserPreset(process(' Draft ', 'System')), /already exists/);
  await assert.rejects(saveUserPreset(process(' ', 'System')), /empty/);
  assert.equal((await named('Draft')).values.layer_height, '0.3');
});

test('saving changes only the settings this tab changed', async t => {
  const memory = memoryStorage(t);
  const cloudRef = { accountId: 'alice', id: 'one' };
  const known = process('Draft', 'System', { wall_loops: '5', layer_height: '0.2', brim_width: '3' }, { id: 'a' });
  // Another tab or the cloud has set the walls, removed the brim, added the skirt and changed the base.
  store(memory, [process('Base', 'System', { top_shell_layers: '9' }, { id: 'b' }),
    { ...known, inherits: 'Base', cloudRef, values: { wall_loops: '8', layer_height: '0.2', skirt_loops: '1' } }]);
  const mine = { ...known, values: { ...known.values, layer_height: '0.14' } };
  const saved = (await saveUserPreset(mine, edits({ layer_height: '0.14' }))).find(p => p.id === 'a');
  assert.deepEqual(saved, { ...known, inherits: 'Base', cloudRef, values: { wall_loops: '8', layer_height: '0.14', skirt_loops: '1' } });
  assert.deepEqual((await loadUserPresets())[1], saved);
  // Both tabs changed the same setting: the later save wins.
  await saveUserPreset(mine, edits({ wall_loops: '2' }));
  assert.equal((await named('Draft')).values.wall_loops, '2');
});

test('a setting back at the value it inherits leaves the preset', async t => {
  const memory = memoryStorage(t);
  const child = process('Child', 'Base', { wall_loops: '5', layer_height: '0.1', brim_width: '3' }, { id: 'a' });
  store(memory, [process('Base', 'System', { wall_loops: '4' }, { id: 'b' }), child]);
  const system = { wall_loops: '2', layer_height: '0.2', brim_width: '0' };
  await saveUserPreset(child, edits({ wall_loops: '4', layer_height: '0.2' }, system));
  assert.deepEqual((await named('Child')).values, { brim_width: '3' }, 'the walls are those of the user base, the height that of the system preset');
  // The base has moved to another system preset meanwhile. What that one gives is not known here.
  store(memory, [process('Base', 'Other system', {}, { id: 'b' }), child]);
  await saveUserPreset(child, edits({ layer_height: '0.2' }, system));
  assert.equal((await named('Child')).values.layer_height, '0.2');
});

test('a save follows its preset, and never a new one with the same name', async t => {
  const memory = memoryStorage(t);
  const known = process('Draft', 'System', { wall_loops: '5' }, { id: 'a', cloudRef: { accountId: 'alice', id: 'one' } });
  const mine = { ...known, values: { wall_loops: '6' } };
  const save = () => saveUserPreset(mine, edits({ wall_loops: '6' }));
  store(memory, [{ ...known, name: 'New' }]);
  await save();
  assert.deepEqual(await loadUserPresets(), [{ ...mine, name: 'New' }], 'renamed in another tab');
  // Deleted, by itself and with another preset under its name.
  for (const left of [[], [process('Draft', 'System', {}, { id: 'b' })]]) {
    store(memory, left);
    await assert.rejects(save(), { constructor: PresetDeletedError, message: "'Draft' was deleted in another tab." });
    assert.deepEqual(await loadUserPresets(), left);
  }
});

test('a preset that another tab deleted is not saved for the account that is signed in now', async t => {
  const memory = memoryStorage(t);
  t.after(() => verifyCloudEnrollment());
  verifyCloudEnrollment('bob');
  const cloud = { activeAccount: 'bob', accounts: { alice: { records: {} }, bob: { records: {} } } };
  store(memory, [], cloud);
  await assert.rejects(saveUserPreset(process('Draft', 'System', { wall_loops: '9' }, { id: 'a', cloudRef: { accountId: 'alice', id: 'one' } }), edits({ wall_loops: '9' })));
  assert.deepEqual(JSON.parse(memory.get(KEY)).cloud, cloud);
});

test('an edit changes only the values of its nozzle, and a setting leaves only when all of them are inherited', async t => {
  const memory = memoryStorage(t);
  const types = { flow: { type: 'floats' }, speed: { type: 'floats' }, model: { type: 'strings' } };
  const system = { flow: '25,40,25', speed: '1,2,3,4,5,6', model: 'a;b;c' };
  const known = process('Draft', 'System', { flow: '33,45,38', brim_width: '3' }, { id: 'a' });
  const save = async (values, places, count = 3, own = known) => {
    store(memory, [own]);
    const [saved] = await saveUserPreset(own, { ...edits(values, system), types, shown: Object.fromEntries(Object.keys(values).map(key => [key, { places, count }])) });
    return saved.values;
  };
  assert.deepEqual(await save({ flow: '25' }, [0]), { flow: '25,45,38', brim_width: '3' });
  assert.deepEqual(await save({ flow: '30' }, [1]), { flow: '33,30,38', brim_width: '3' });
  assert.deepEqual(await save({ flow: '40' }, [1], 3, { ...known, values: { flow: '25,45,25' } }), {}, 'back at the system preset');
  assert.deepEqual(await save({ flow: '30' }, [2], 3, { ...known, values: {} }), { flow: '25,40,30' });
  assert.deepEqual(await save({ flow: '30' }, [1], 3, { ...known, values: { flow: '33' } }), { flow: '33,30,33' }, 'one value is that of every nozzle');
  assert.deepEqual(await save({ flow: '40' }, [1], 3, { ...known, values: { flow: '33' } }), {}, 'also when it is put back');
  assert.deepEqual(await save({ flow: '30' }, [1], 3, { ...known, values: { flow: '33;45;38' } }), { flow: '33,30,38' }, 'joined by the published version');
  assert.deepEqual(await save({ speed: '1,9' }, [2, 3], 6, { ...known, values: {} }), { speed: '1,2,1,9,5,6' }, 'two values per variant');
  assert.deepEqual(await save({ model: '"x y"' }, [1], 3, { ...known, values: {} }), { model: 'a;"x y";c' });
});

test('a save changes only the entries of a list that were edited, and another tab may have changed the others', async t => {
  const memory = memoryStorage(t);
  const types = { flow: { type: 'floats' }, corners: { type: 'points' }, fits: { type: 'strings' }, note: { type: 'string' } };
  const save = async (stored, key, before, value, extra = {}) => {
    store(memory, [process('Base', 'System', extra.base ?? {}, { id: 'b' }), process('Draft', 'Base', stored, { id: 'a' })]);
    const own = { ...edits({ [key]: value }, extra.system), types, before: { [key]: before }, shown: extra.shown && { [key]: extra.shown } };
    return (await saveUserPreset(process('Draft', 'Base', {}, { id: 'a' }), own)).find(p => p.id === 'a').values[key];
  };
  // A preset for more nozzles than the printer has.
  const shown = { places: [0, 3], count: 6 };
  assert.equal(await save({ flow: '44,2,3,4,5,6' }, 'flow', '1,4', '1,9', { shown }), '44,2,3,9,5,6');
  assert.equal(await save({}, 'flow', '1,4', '1,9', { shown, base: { flow: '44,2,3,4,5,6' } }), '44,2,3,9,5,6', 'of the parent');
  assert.equal(await save({ flow: '44' }, 'flow', '1,1', '1,7', { shown, system: { flow: '1,2,3,7,5,6' } }), '44,44,44,7,44,44', 'one value for all of them');
  // All values are shown.
  assert.equal(await save({ flow: '44,2' }, 'flow', '1,2', '1,9'), '44,9');
  assert.equal(await save({}, 'flow', '1,2', '1,9', { base: { flow: '44,2' } }), '44,9', 'of the parent');
  assert.equal(await save({ flow: '44,2' }, 'flow', '44,3', '44,2', { system: { flow: '44,2' } }), undefined, 'back at the inherited values');
  assert.equal(await save({ flow: '7,8,9' }, 'flow', '1,2', '1,9'), '1,9', 'a list of another length has other entries');
  // Whole: the corners of a bed, names and texts.
  assert.equal(await save({ corners: '0x0,2x0,2x3,0x3' }, 'corners', '0x0,2x0,2x2,0x2', '0x0,4x0,4x2,0x2'), '0x0,4x0,4x2,0x2');
  assert.equal(await save({ fits: 'c;b' }, 'fits', 'a;b', 'a;c'), 'a;c');
  assert.equal(await save({ note: 'x,b' }, 'note', 'a,b', 'a,c'), 'a,c');
});

test('the places of the shown values come from the variants that the preset and the setup name', () => {
  const types = { flow: { type: 'floats' }, one: { type: 'float' }, limit: { type: 'floats' }, list: { type: 'strings' }, corners: { type: 'points' } };
  const values = count => Array(count).fill('1').join(',');
  const variants = '"Direct Drive Standard";"Direct Drive High Flow";Bowden';
  const of = (kind, system, preset, setup) => shownPlaces(kind, system, preset, setup, ['flow', 'one', 'limit', 'list', 'corners'].filter(key => key in setup), types);
  const filament = { filament_extruder_variant: variants, flow: values(3), one: '1', list: 'a' };
  assert.deepEqual(of('filament', filament, {}, { filament_extruder_variant: '"Direct Drive High Flow"', flow: '1', one: '1', list: 'a' }), { flow: { places: [1], count: 3 } });
  assert.deepEqual(of('filament', filament, {}, { filament_extruder_variant: 'Other', flow: '1' }), { flow: { places: [0], count: 3 } }, 'the engine takes the first one for an unknown nozzle');
  assert.deepEqual(of('filament', { flow: '1' }, { filament_extruder_variant: 'A;B', flow: '1,2' }, { filament_extruder_variant: 'B', flow: '2' }), { flow: { places: [1], count: 2 } }, 'a preset without a parent names its own');
  const machine = { printer_extruder_id: '1,1,2,2', printer_extruder_variant: 'A;B;A;B', flow: values(4), limit: values(8), corners: '0x0,1x0,1x1,0x1' };
  assert.deepEqual(of('printer', machine, {}, { printer_extruder_id: '1,2', printer_extruder_variant: 'B;A', flow: '1,1', limit: values(4), corners: machine.corners }),
    { flow: { places: [1, 2], count: 4 }, limit: { places: [2, 3, 4, 5], count: 8 } });
  assert.deepEqual(of('process', { print_extruder_id: '1', print_extruder_variant: 'A', flow: '1', list: 'a;b' }, {}, { print_extruder_id: '1', print_extruder_variant: 'A', flow: '1', list: 'a' }), {}, 'all are shown');
});

test('a new parent and a copy follow their preset by id, not by a name that another one has now', async t => {
  const memory = memoryStorage(t);
  const child = process('Child', 'System', { wall_loops: '2' }, { id: 'c' }), base = process('Base', 'System', { brim_width: '1' }, { id: 'a' });
  const stored = [child, { ...base, name: 'New' }, process('Base', 'Other', { brim_width: '9' }, { id: 'b' })];
  store(memory, stored);
  await rebaseUserPreset(child, base);
  assert.equal((await named('Child')).inherits, 'New');
  await rebaseUserPreset(child, 'System');
  assert.equal((await named('Child')).inherits, 'System');
  store(memory, [child, stored[2]]);
  await assert.rejects(rebaseUserPreset(child, base), /'Base' was deleted in another tab/);
  await assert.rejects(rebaseUserPreset(base, child), /'Base' was deleted in another tab/);
  // The copy has the parent and settings the preset has now, and the edits of this tab.
  store(memory, [{ ...child, inherits: 'New', values: { wall_loops: '4', top_shell_layers: '9' } }, stored[1]]);
  await duplicateUserPreset(child, 'Copy', edits({ brim_width: '1', layer_height: '0.1' }));
  const { inherits, values } = await named('Copy');
  assert.deepEqual([inherits, values], ['New', { wall_loops: '4', top_shell_layers: '9', layer_height: '0.1' }]);
  assert.equal('layer_height' in (await named('Child')).values, false);
});

test('delete, rename and duplicate stop when their preset was replaced by another one with its name', async t => {
  const memory = memoryStorage(t);
  const known = process('Fast', 'System', { wall_loops: '2' }, { id: 'a' });
  const stored = [{ ...known, name: 'New' }, process('Fast', 'System', { wall_loops: '9' }, { id: 'b' })];
  store(memory, stored.slice(1));
  for (const action of [deleteUserPreset, preset => renameUserPreset(preset, 'Faster'), preset => duplicateUserPreset(preset, 'Copy')]) {
    await assert.rejects(action(known), /'Fast' was deleted in another tab/);
    assert.deepEqual(await loadUserPresets(), stored.slice(1));
  }
  // Renamed only: the action goes to the preset the user meant.
  store(memory, stored);
  await duplicateUserPreset(known, 'Copy');
  assert.equal((await named('Copy')).values.wall_loops, '2');
  await assert.rejects(renameUserPreset(known, 'Fast'), /already exists/);
  await deleteUserPreset(known);
  assert.deepEqual((await loadUserPresets()).map(p => p.name), ['Fast', 'Copy']);
});

test('a save is only backed up to the account this tab is signed in to', async t => {
  const memory = memoryStorage(t);
  t.after(() => verifyCloudEnrollment());
  verifyCloudEnrollment('alice');
  // Another tab has signed in as somebody else.
  store(memory, [], { activeAccount: 'bob', accounts: { alice: { records: {} }, bob: { records: {} } } });
  const [draft] = await saveUserPreset(process('Draft', 'System', { wall_loops: '5' }));
  assert.equal(draft.cloudRef, undefined);
  assert.deepEqual(JSON.parse(memory.get(KEY)).cloud.accounts, { alice: { records: {} }, bob: { records: {} } });
  await transactPresetStorage(state => { state.cloud.activeAccount = 'alice'; });
  assert.equal((await saveUserPreset(process('Fine', 'System')))[1].cloudRef.accountId, 'alice');
});

test('presets that inherit from themselves are not stored', async t => {
  const memory = memoryStorage(t);
  store(memory, [process('Base', 'System', {}, { id: 'a' }), process('Child', 'Base', {}, { id: 'b' })]);
  const before = memory.get(KEY);
  for (const imported of [[process('Mine', 'Mine')], [process('A', 'B'), process('B', 'A')]])
    await assert.rejects(mergeUserPresets(stored => ({ allPresets: [...stored, ...imported] })), /'(Mine|A)' inherits from itself/);
  await assert.rejects(mergeUserPresets(([, child]) => ({ allPresets: [process('Base', 'Child'), child] })), /inherits from itself/);
  assert.equal(memory.get(KEY), before);
});

test('a long chain of presets is checked in one pass', async t => {
  memoryStorage(t);
  let reads = 0;
  const chain = Array.from({ length: 400 }, (_, i) => ({ kind: 'process', get name() { reads++; return `P${i}`; }, inherits: i ? `P${i - 1}` : 'System', values: {} }));
  await mergeUserPresets(() => ({ allPresets: chain }));
  assert.ok(reads < 400 * 20, `${reads} names read`);
});

/** A tab of the published version: a transaction reads and writes the presets while it has this lock. */
const published = (memory, name, until = Promise.resolve()) => navigator.locks.request('orca-user-presets', async () => {
  const { presets, cloud } = JSON.parse(memory.get(KEY));
  await until;
  store(memory, [...presets, process(name, 'System')], cloud, 2);
});

test('a tab of the published version and this one save in turn, and both saves stay', async t => {
  const memory = memoryStorage(t);
  store(memory, []);
  // The published tab is in the middle of its save.
  let finish;
  const old = published(memory, 'Old 1', new Promise(resolve => { finish = resolve; }));
  const mine = saveUserPreset(process('New 1', 'System'));
  assert.equal(await Promise.race([mine, new Promise(resolve => setTimeout(resolve, 50, 'waits'))]), 'waits');
  finish();
  await Promise.all([old, mine]);
  // This tab is in the middle of one, and stays open afterwards.
  const next = transactPresetStorage(async state => { await new Promise(resolve => { finish = resolve; }); state.presets.push(process('New 2', 'System')); });
  await new Promise(resolve => setTimeout(resolve, 10));
  const waiting = published(memory, 'Old 2');
  finish();
  await Promise.all([next, waiting]);
  assert.deepEqual((await loadUserPresets()).map(p => p.name), ['Old 1', 'New 1', 'New 2', 'Old 2']);
});

test('lists the published version wrote after this one are corrected again', async t => {
  const memory = memoryStorage(t);
  const types = { nozzle_diameter: { type: 'floats' }, printable_area: { type: 'points' }, layer_height: { type: 'float' } };
  const cloudRef = { accountId: 'alice', id: 'p' };
  const preset = { kind: 'printer', name: 'Mine', inherits: 'Base', values: { nozzle_diameter: '0.4;0.6', printable_area: '0x0;9x0', layer_height: '0.3' }, cloudRef, id: 'a' };
  // Its own upload has replaced the lists of the cloud copy by text.
  const record = { id: 'p', preset, raw: { type: 'printer', name: 'Mine', inherits: 'Base', nozzle_diameter: '0.4;0.6', printable_area: ['0x0', '9x0'] }, revision: 1, dirty: true };
  store(memory, [preset], { accounts: { alice: { cursor: 1, records: { p: record } } } }, 2);
  const pushed = [];
  const sync = createPresetSync({ transaction: transactPresetStorage }, { push: async body => { pushed.push(body.content); return { status: 200, data: { updated_time: 2 } }; } }, 'alice', async () => types);
  await sync.push();
  assert.deepEqual([pushed[0].nozzle_diameter, pushed[0].printable_area], ['0.4,0.6', '0x0,9x0']);
  assert.equal((await named('Mine')).values.nozzle_diameter, '0.4,0.6');
  assert.equal(JSON.parse(memory.get(KEY)).version, 3);
});

for (const failing of [false, true]) test(`a pull that is cancelled while it is written leaves nothing behind${failing ? ', also when the file cannot be written again' : ''}`, async t => {
  const memory = memoryStorage(t);
  const cloudRef = { accountId: 'alice', id: 's' };
  const preset = process('Mine', 'System', {}, { cloudRef, id: 'a' });
  store(memory, [preset], { accounts: { alice: { cursor: 1, records: { s: { id: 's', preset, raw: {}, revision: 1, dirty: false } } } } });
  let file = '', closed = () => {}, broken = false;
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => ({ getFileHandle: async () => ({
    getFile: async () => ({ lastModified: 0, text: async () => file }),
    createWritable: async () => {
      if (broken) throw new Error('disk failed');
      let text; return { write: async data => { text = data; }, abort: async () => {}, close: async () => { file = text; closed(); } };
    }
  }) }) } });
  t.after(() => delete navigator.storage);
  // Both writes in the same millisecond.
  t.mock.method(Date, 'now', () => 1e12);
  await transactPresetStorage(() => {});
  const abort = new AbortController();
  closed = () => { closed = () => {}; broken = failing; abort.abort(); };
  const sync = createPresetSync({ transaction: transactPresetStorage }, { pull: async () => ({ status: 200, data: { next_cursor: 2, upserts: [], deletes: ['s'] } }) }, 'alice');
  await assert.rejects(sync.pull(abort.signal), { name: 'AbortError' });
  assert.deepEqual(await loadUserPresets(), [preset]);
  if (!failing) assert.equal(JSON.parse(file).cloud.accounts.alice.cursor, 1);
});
