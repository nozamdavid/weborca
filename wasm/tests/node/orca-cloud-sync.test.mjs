import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrcaCloudClient } from '../../app/src/orcaCloud/client.ts';
import { createPresetSync } from '../../app/src/orcaCloud/sync.ts';
import { correctLists, decodeProfile, encodeRecord, listItems, listText } from '../../app/src/orcaCloud/codec.ts';
import { journalLocalChanges, verifyCloudEnrollment } from '../../app/src/orcaCloud/journal.ts';
import { effectivePreset } from '../../app/src/presets/effectivePreset.ts';
import { transactPresetStorage, saveUserPreset, deleteUserPreset, renameUserPreset, loadUserPresets } from '../../app/src/presets/presetStorage.ts';
const empty = () => ({ version: 3, updatedAt: 0, presets: [], cloud: { accounts: {} } });
test('hosted cloud status and callback completion retain same-origin alpha cookies', async () => {
  const calls = [], storage = new Map();
  const client = createOrcaCloudClient('https://app.example', async (url, init) => {
    calls.push([url.pathname, init]); return new Response('{}', { status: 200 });
  }, { storage: {getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)}, locks:{request:async(_key,fn)=>fn()}, crypto:globalThis.crypto });
  await client.status(); await client.complete('https://app.example/orca-cloud/callback?code=synthetic');
  assert.deepEqual(calls.map(([path])=>path), ['/_orca-cloud/status','/_orca-cloud/complete']);
  assert.ok(calls.every(([,init])=>init.credentials==='same-origin' && init.headers['x-orca-cloud-session']));
});
/** Desktop stores the name in this option too. For filaments it is a list, so its text quotes a name with a space. */
const settingsId = (type, name) => ({ [`${type}_settings_id`]: type === 'filament' && name.includes(' ') ? `"${name}"` : name });
const profile = (id, type = 'print', rev = 1, name = 'Same name') => ({ id, name, updated_time: rev, created_time: 1, content: { name, type, version: '2.3', ...settingsId(type, name), inherits: 'Base', base_id: 'base-id', filament_id: 'filament-id', custom_meta: { future: true }, layer_height: '0.2', temperatures: ['200', '210'] } });
function fixture() {
  let state = empty(), fail = false;
  const giveIds = presets => { for (const p of presets) p.id ??= crypto.randomUUID(); };
  const storage = { transaction: async (work, signal) => {
    const next = structuredClone(state);
    giveIds(next.presets);
    const result = await work(next);
    giveIds(next.presets);
    signal?.throwIfAborted();
    if (fail) throw new Error('disk failed');
    state = next;
    return result;
  } };
  const calls = [];
  let replies = [], pushReply = { status: 200, data: { updated_time: 9 } };
  const api = {
    pull: async cursor => { calls.push(['pull', cursor]); const r = replies.shift(); if (r instanceof Error) throw r; return r; },
    push: async (body, force) => { calls.push(['push', body, force]); return pushReply; },
    delete: async id => { calls.push(['delete', id]); return pushReply; }
  };
  return { storage, api, calls, get state() { return state; }, set fail(v) { fail = v; }, set replies(v) { replies = v; }, set pushReply(v) { pushReply = v; } };
}
const pulled = (upserts, deletes = [], cursor = 4) => ({ status: 200, data: { next_cursor: cursor, upserts, deletes } });
const recordOf = (f, id) => f.state.cloud.accounts.alice.records[id];
/** Resolves the conflict as the dialog shows it now. */
const resolve = (f, sync, id, ...choice) => sync.resolve(structuredClone(recordOf(f, id)), ...choice);
async function dirty(f, id, value = '0.3') {
  await f.storage.transaction(state => {
    const next = structuredClone(state.presets);
    next.find(p => p.cloudRef?.id === id).values.layer_height = value;
    journalLocalChanges(state, next);
  });
}

test('three native kinds, same names across kinds, raw metadata/inheritance round trip, update/delete/304', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('p', 'printer'), profile('f', 'filament'), profile('s', 'print')]), { status: 304, data: null }, pulled([profile('s', 'print', 2)], ['f'], 5)];
  await sync.pull();
  assert.deepEqual(f.state.presets.map(p => p.kind), ['printer', 'filament', 'process']);
  assert.ok(f.state.presets.every(p => p.name === 'Same name' && p.inherits === 'Base'));
  const exported = await sync.exportProfiles();
  assert.equal(exported.length, 3);
  for (const p of exported) assert.deepEqual(p.content, profile(p.id, p.content.type).content);
  const offline = fixture();
  const imported = createPresetSync(offline.storage, offline.api, 'alice');
  await imported.importProfiles(exported);
  assert.equal(offline.state.presets.length, 3);
  assert.deepEqual(await imported.exportProfiles(), exported);
  assert.equal(offline.state.cloud.accounts.alice.cursor, undefined);
  assert.equal((await sync.pull()).changed, false); assert.equal(f.state.cloud.accounts.alice.cursor, 4);
  await sync.pull(); assert.equal(f.state.presets.length, 2); assert.equal(f.state.cloud.accounts.alice.records.s.revision, 2);
  assert.equal(f.state.cloud.accounts.alice.cursor, 5);
  assert.deepEqual(f.calls, [['pull', undefined], ['pull', 4], ['pull', 4]]);
});

test('410 retries full exactly once; reset removes missing clean cloud profiles and preserves dirty', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('dirty'), profile('clean', 'printer')])]; await sync.pull(); await dirty(f, 'dirty');
  f.replies = [{ status: 410 }, pulled([], [], 20)]; await sync.pull();
  assert.deepEqual(f.calls.slice(-2), [['pull', 4], ['pull', undefined]]);
  assert.equal(f.state.cloud.accounts.alice.records.clean, undefined);
  const local = f.state.cloud.accounts.alice.records.dirty;
  assert.equal(local.dirty, true); assert.equal(local.conflict.server, null); assert.equal(local.preset.values.layer_height, '0.3');
  f.replies = [{ status: 410 }, { status: 410 }]; await assert.rejects(sync.pull(), /checkpoint retained/);
  assert.equal(f.state.cloud.accounts.alice.cursor, 20);
});

test('storage failure, cancellation and network failure retain old cursor and local writes', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])]; await sync.pull();
  const before = structuredClone(f.state);
  f.replies = [pulled([profile('new')], ['s'], 8)]; f.fail = true;
  await assert.rejects(sync.pull(), /disk failed/); assert.deepEqual(f.state, before); f.fail = false;
  const abort = new AbortController();
  f.api.pull = async () => { abort.abort(); return pulled([profile('new')], ['s'], 8); };
  await assert.rejects(sync.pull(abort.signal), { name: 'AbortError' }); assert.deepEqual(f.state, before);
  f.api.pull = async () => { throw new Error('offline'); };
  await assert.rejects(sync.pull(), /offline/); assert.deepEqual(f.state, before);
});

test('409 preserves both versions and OCC revision; explicit use-local is the sole force path', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])]; await sync.pull(); await dirty(f, 's');
  f.pushReply = { status: 409, data: { server_profile: profile('s', 'print', 7) } };
  await sync.push();
  let local = f.state.cloud.accounts.alice.records.s;
  assert.equal(local.revision, 1); assert.equal(local.dirty, true); assert.equal(local.preset.values.layer_height, '0.3');
  assert.equal(local.conflict.server.updated_time, 7);
  assert.equal(f.calls.at(-1)[1].original_updated_time, '1'); assert.equal(f.calls.at(-1)[2], false);
  const count = f.calls.length; await sync.push(); assert.equal(f.calls.length, count);
  await resolve(f, sync, 's', 'use-local');
  f.pushReply = { status: 200, data: { updated_time: 9 } }; await sync.push();
  assert.equal(f.calls.at(-1)[2], true); assert.equal(f.state.cloud.accounts.alice.records.s.dirty, false);
  assert.equal(f.state.cloud.accounts.alice.records.s.revision, 9);
});

test('null-root and null-envelope tombstone conflicts, copy and use-cloud preserve or remove intentionally', async () => {
  for (const data of [null, { server_profile: null }]) {
    const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
    f.replies = [pulled([profile('s')])]; await sync.pull(); await dirty(f, 's');
    f.pushReply = { status: 409, data }; await sync.push();
    assert.equal(f.state.cloud.accounts.alice.records.s.conflict.server, null);
    await resolve(f, sync, 's', 'copy', 'Local copy');
    assert.equal(f.state.presets.length, 1); assert.equal(f.state.presets[0].name, 'Local copy');
    const copy = Object.values(f.state.cloud.accounts.alice.records)[0];
    assert.notEqual(copy.id, 's'); assert.equal(copy.revision, undefined); assert.equal(copy.dirty, true);
    assert.equal(copy.preset.values.layer_height, '0.3');
  }
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])]; await sync.pull(); await dirty(f, 's');
  f.replies = [pulled([profile('s', 'print', 3)], [], 6)]; await sync.pull();
  await resolve(f, sync, 's', 'use-cloud'); assert.equal(f.state.presets[0].values.layer_height, '0.2');
  assert.equal(f.state.cloud.accounts.alice.records.s.revision, 3);
});

test('local deletion tombstones survive remote update and failed delete until acknowledgement', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])]; await sync.pull();
  await f.storage.transaction(state => journalLocalChanges(state, []));
  f.pushReply = { status: 503 }; await assert.rejects(sync.push(), /tombstone retained/);
  assert.equal(f.state.cloud.accounts.alice.records.s.deleted, true);
  f.replies = [pulled([profile('s', 'print', 2)], [], 5)]; await sync.pull();
  assert.equal(f.state.presets.length, 0); assert.equal(f.state.cloud.accounts.alice.records.s.dirty, true);
  await resolve(f, sync, 's', 'use-cloud'); assert.equal(f.state.presets.length, 1);
  await f.storage.transaction(state => journalLocalChanges(state, []));
  f.replies = [pulled([profile('s', 'print', 3)], [], 6)]; await sync.pull();
  await resolve(f, sync, 's', 'use-local');
  assert.equal(f.state.cloud.accounts.alice.records.s.deleted, true);
  f.pushReply = { status: 204, data: null }; await sync.push(); assert.equal(f.state.cloud.accounts.alice.records.s, undefined);
});

test('account separation, stable identity across rename, explicit backup and same-kind collision', async () => {
  const f = fixture(), alice = createPresetSync(f.storage, f.api, 'alice'), bob = createPresetSync(f.storage, f.api, 'bob');
  f.replies = [pulled([profile('same')]), pulled([profile('same')], [], 80)];
  await alice.pull(); await bob.pull();
  assert.equal(f.state.presets.length, 2); assert.notEqual(f.state.presets[0].name, f.state.presets[1].name);
  assert.equal(f.state.cloud.accounts.alice.cursor, 4); assert.equal(f.state.cloud.accounts.bob.cursor, 80);
  await bob.activate(); await dirty(f, 'same');
  assert.equal(f.state.cloud.accounts.alice.records.same.dirty, true); assert.equal(f.state.cloud.accounts.bob.records.same.dirty, false);
  await f.storage.transaction(state => {
    const next = structuredClone(state.presets); next[0].name = 'Renamed'; journalLocalChanges(state, next);
  });
  assert.equal(f.state.cloud.accounts.alice.records.same.preset.name, 'Renamed'); assert.equal(f.state.cloud.accounts.alice.records.same.deleted, false);
  await f.storage.transaction(state => { state.presets.push({ name: 'Unlinked', kind: 'process', inherits: '', values: {} }); });
  await bob.backupLocal();
  assert.equal(Object.keys(f.state.cloud.accounts.alice.records).length, 1); assert.equal(Object.keys(f.state.cloud.accounts.bob.records).length, 2);
  await bob.deactivate(); assert.equal(f.state.cloud.activeAccount, undefined);
});

test('actual fallback storage commits actions and cloud journal together, reloads and rejects failed writes', async () => {
  const data = new Map();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (_name, ...args) => args.at(-1)() } } });
  globalThis.localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  try {
    const sync = createPresetSync({ transaction: transactPresetStorage }, { pull: async () => pulled([profile('s')]), push: async () => ({ status: 200, data: { updated_time: 2 } }), delete: async () => ({ status: 204 }) }, 'alice');
    await sync.pull(); await sync.activate();
    await renameUserPreset((await loadUserPresets())[0], 'Renamed');
    const stored = JSON.parse(data.get('orca_user_presets'));
    assert.equal(stored.cloud.accounts.alice.records.s.preset.name, 'Renamed'); assert.equal(stored.cloud.accounts.alice.records.s.dirty, true);
    await saveUserPreset({ name: 'New', kind: 'filament', inherits: 'Base', values: { temperature: '200' } });
    assert.equal((await loadUserPresets()).length, 2);
    await deleteUserPreset((await loadUserPresets()).find(p => p.name === 'Renamed'));
    assert.equal(JSON.parse(data.get('orca_user_presets')).cloud.accounts.alice.records.s.deleted, true);
    const before = data.get('orca_user_presets');
    globalThis.localStorage.setItem = () => { throw new Error('quota'); };
    await assert.rejects(saveUserPreset({ name: 'Failed', kind: 'printer', inherits: '', values: {} }), /durably/);
    assert.equal(data.get('orca_user_presets'), before);
  } finally {
    delete globalThis.localStorage;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

const arrays = { printable_area: ['0x0', '2x0'], nozzle_diameter: ['0.4', '0.6'], filament_start_gcode: ['G1 X1; move', 'M117 "b"'],
  filament_end_gcode: ['M106; fan\nM107'], compatible_printers: ['A;B', 'C'], layer_height: '0.2' };
const types = { printable_area: { type: 'points' }, nozzle_diameter: { type: 'floats' }, filament_start_gcode: { type: 'strings' },
  filament_end_gcode: { type: 'strings' }, compatible_printers: { type: 'strings' }, layer_height: { type: 'float' }, wall_loops: { type: 'int' },
  inherits: { type: 'string' }, print_settings_id: { type: 'string' } };
const engineText = { printable_area: '0x0,2x0', nozzle_diameter: '0.4,0.6', filament_start_gcode: '"G1 X1; move";"M117 \\"b\\""',
  filament_end_gcode: '"M106; fan\\nM107"', compatible_printers: '"A;B";C', layer_height: '0.2' };
const listContent = { name: 'Same name', type: 'printer', inherits: 'Base', version: '2.3', printer_settings_id: 'Same name' };
const listProfile = { ...profile('p', 'printer'), content: { ...listContent, ...arrays } };
/** A setting changed in the app. */
const edit = (f, values) => f.storage.transaction(state => {
  const next = structuredClone(state.presets);
  Object.assign(next[0].values, values);
  journalLocalChanges(state, next);
});
const lastPush = f => f.calls.filter(c => c[0] === 'push').at(-1)[1].content;

test('lists arrive as the engine reads them and go back as the option text desktop uploads', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  f.replies = [pulled([listProfile])];
  await sync.pull();
  assert.deepEqual(f.state.presets[0].values, engineText);
  assert.deepEqual((await sync.exportProfiles())[0].content, { ...listContent, ...engineText });
  await edit(f, { layer_height: '0.3' });
  await sync.push();
  assert.deepEqual(lastPush(f), { ...listContent, ...engineText, layer_height: '0.3' });
});

test('an edited list of texts stays as edited, and numbers that an older version uploaded joined are read', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  f.replies = [pulled([{ ...listProfile, content: { ...listContent, compatible_printers: ['A', 'B'], nozzle_diameter: '0.4;0.6' } }]), { status: 304, data: null }];
  await sync.pull();
  assert.equal(f.state.presets[0].values.nozzle_diameter, '0.4,0.6');
  await edit(f, { compatible_printers: 'A,B' });
  await sync.pull();
  assert.deepEqual(f.state.presets[0].values, { compatible_printers: 'A,B', nozzle_diameter: '0.4,0.6' });
  await sync.push();
  assert.deepEqual([lastPush(f).compatible_printers, lastPush(f).nozzle_diameter], ['A,B', '0.4,0.6']);
});

test('a list of texts reads as it was written, also with empty ones', () => {
  for (const list of [[''], ['', ''], ['', 'a'], ['', '', 'a b'], ['a', '', 'b'], ['a;b', ''], ['say "x"\n', 'c\\d']]) assert.deepEqual(listItems(listText(list, 'strings')), list);
  assert.deepEqual(listItems(''), []);
});

test('presets stored with joined lists read the same after any number of corrections', () => {
  const preset = { name: 'Mine', kind: 'printer', inherits: 'Base', values: { nozzle_diameter: '0.4;0.6', printable_area: '0x0;2x0', compatible_printers: 'A;B', layer_height: '0.2', unknown: 'a;b' } };
  const corrected = correctLists([preset], types);
  assert.deepEqual(corrected[0], { ...preset, values: { ...preset.values, nozzle_diameter: '0.4,0.6', printable_area: '0x0,2x0' } });
  assert.deepEqual(correctLists(corrected, types), corrected);
});

test('lists joined by the published version are corrected, but not values the user changed', async () => {
  for (const dirty of [false, true]) {
    const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
    f.replies = [pulled([listProfile]), { status: 304, data: null }, { status: 304, data: null }];
    await sync.pull();
    // What the published version stored: every list joined with ";", and one value the user changed since.
    await f.storage.transaction(state => {
      const record = state.cloud.accounts.alice.records.p;
      for (const preset of [state.presets[0], record.preset]) {
        for (const [key, list] of Object.entries(arrays)) if (Array.isArray(list)) preset.values[key] = list.join(';');
        if (dirty) preset.values.nozzle_diameter = '0.8,0.8';
      }
      state.cloud.accounts.alice.records.p = { id: record.id, preset: record.preset, serverName: record.serverName, serverInherits: record.serverInherits,
        raw: record.raw, revision: record.revision, dirty };
    });
    await sync.pull();
    const corrected = dirty ? { ...engineText, nozzle_diameter: '0.8,0.8' } : engineText;
    assert.deepEqual(f.state.presets[0].values, corrected);
    assert.deepEqual(f.state.cloud.accounts.alice.records.p.preset.values, corrected);
    assert.equal(f.state.cloud.accounts.alice.records.p.dirty, dirty, 'a correction is no change of the user');
  }
});

test('a push without a pull corrects old joined lists first', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  const preset = { name: 'Same name', kind: 'printer', inherits: 'Base', values: { nozzle_diameter: '0.4;0.6', layer_height: '0.3' }, cloudRef: { accountId: 'alice', id: 'p' } };
  await f.storage.transaction(state => {
    state.presets.push(structuredClone(preset));
    state.cloud.accounts.alice = { cursor: 4, records: { p: { id: 'p', preset, raw: { ...listContent, nozzle_diameter: ['0.4', '0.6'], layer_height: '0.2' }, revision: 1, dirty: true } } };
  });
  await sync.push();
  assert.deepEqual(lastPush(f), { ...listContent, nozzle_diameter: '0.4,0.6', layer_height: '0.3' });
  assert.equal(f.state.presets[0].values.nozzle_diameter, '0.4,0.6');
});

test('a setting deleted before removals were recorded is not uploaded; other cloud data stays', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  const content = { ...listProfile.content, custom_meta: { future: true }, newer_option: ['1', '2'], base_id: 'base-id' };
  f.replies = [pulled([{ ...listProfile, content }])];
  await sync.pull();
  await f.storage.transaction(state => {
    const record = state.cloud.accounts.alice.records.p;
    for (const preset of [state.presets[0], record.preset]) { delete preset.values.nozzle_diameter; delete preset.values.layer_height; }
    record.dirty = true;
  });
  await sync.push();
  const { nozzle_diameter, layer_height, ...left } = { ...content, ...engineText };
  assert.deepEqual(lastPush(f), left);
  assert.deepEqual(f.state.cloud.accounts.alice.records.p.raw, left);
});

test('a new backup has what desktop needs to load it', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  await f.storage.transaction(state => { state.presets.push({ name: 'Mine', kind: 'process', inherits: '0.20mm Standard @Voron', values: { wall_loops: '4' } },
    { name: 'My PLA', kind: 'filament', inherits: '', values: {} }); });
  await sync.backupLocal();
  await sync.push();
  const [mine, pla] = f.calls.filter(c => c[0] === 'push').map(c => c[1].content);
  assert.deepEqual(mine, { name: 'Mine', type: 'print', inherits: '0.20mm Standard @Voron', version: '1.0.0.0', print_settings_id: 'Mine', wall_loops: '4' });
  assert.equal(pla.filament_settings_id, '"My PLA"', 'the text of a one-item list');
  // A backup made before versions were sent gets one with its next change.
  await f.storage.transaction(state => { for (const record of Object.values(state.cloud.accounts.alice.records)) delete record.raw.version; });
  await edit(f, { wall_loops: '5' });
  await sync.push();
  assert.equal(lastPush(f).version, '1.0.0.0');
});

test('a value removed from a preset does not come back from the cloud', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])];
  await sync.pull();
  await f.storage.transaction(state => {
    const next = structuredClone(state.presets);
    delete next[0].values.layer_height;
    journalLocalChanges(state, next);
  });
  assert.equal('layer_height' in encodeRecord(f.state.cloud.accounts.alice.records.s), false);
});

test('codec rejects credentials; unchanged raw arrays and metadata survive; push cap retains dirty', async () => {
  assert.throws(() => decodeProfile({ ...profile('s'), content: { type: 'printer', nested: { password: 'secret' } } }), /credentials/);
  const decoded = decodeProfile(profile('s'));
  assert.deepEqual(encodeRecord({ preset: decoded.preset, raw: decoded.profile.content }), profile('s').content);
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')])]; await sync.pull(); await dirty(f, 's', 'x'.repeat(1_048_576));
  await assert.rejects(sync.push(), /1 MiB/); assert.equal(f.state.cloud.accounts.alice.records.s.dirty, true);
  assert.ok(!f.calls.some(c => c[0] === 'push'));
});

test('actual storage binds colliding cloud parents in either batch order for all kinds', async () => {
  const data = new Map();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (_name, ...args) => args.at(-1)() } } });
  globalThis.localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  try {
    for (const type of ['printer', 'filament', 'print']) for (const childFirst of [false, true]) {
      data.clear();
      const kind = type === 'print' ? 'process' : type;
      const local = { name: 'Parent', kind, inherits: 'System', values: { layer_height: '0.8' } };
      const unrelated = { name: 'Local child', kind, inherits: 'Parent', values: {} };
      await saveUserPreset(local); await saveUserPreset(unrelated);
      const stored = await loadUserPresets();
      const parent = { ...profile('parent', type, 1, 'Parent'), content: { type, name: 'Parent', ...settingsId(type, 'Parent'), version: '2.3', inherits: 'System', layer_height: '0.12', wall_loops: '2' } };
      const child = { ...profile('child', type, 1, 'Child'), content: { type, name: 'Child', ...settingsId(type, 'Child'), version: '2.3', inherits: 'Parent', wall_loops: '7' } };
      const sync = createPresetSync({ transaction: transactPresetStorage }, { pull: async () => pulled(childFirst ? [child, parent] : [parent, child]) }, 'alice');
      await sync.pull();
      const users = await loadUserPresets();
      const cloudParent = users.find(p => p.cloudRef?.id === 'parent');
      assert.equal(users.find(p => p.cloudRef?.id === 'child').inherits, cloudParent.name);
      assert.deepEqual(effectivePreset(kind, 'Child', users), { preset: 'System', values: { layer_height: '0.12', wall_loops: '7' } });
      assert.deepEqual(users.find(p => p.name === 'Parent'), stored[0]);
      assert.deepEqual(users.find(p => p.name === 'Local child'), stored[1]);
      assert.deepEqual(effectivePreset(kind, 'System', users), { preset: 'System', values: {} });
      const exported = await sync.exportProfiles();
      for (const raw of [parent, child]) {
        const result = exported.find(p => p.id === raw.id);
        assert.equal(result.name, raw.name);
        assert.deepEqual(result.content, raw.content);
      }
      await renameUserPreset(cloudParent, 'Deliberately renamed');
      const renamed = await sync.exportProfiles();
      assert.equal(renamed.find(p => p.id === 'parent').name, 'Deliberately renamed');
      assert.equal(renamed.find(p => p.id === 'child').content.inherits, 'Deliberately renamed');
      assert.equal((await loadUserPresets()).find(p => p.name === 'Local child').inherits, 'Parent');
    }
  } finally {
    delete globalThis.localStorage;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

test('account mapping survives split imports; edited aliases push original names, deliberate rename updates children', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  await f.storage.transaction(state => { state.presets.push({ name: 'Parent', kind: 'process', inherits: 'System', values: { layer_height: '0.8' } }); });
  const parent = { ...profile('parent', 'print', 1, 'Parent'), content: { type: 'print', name: 'Parent', inherits: 'System', layer_height: '0.12' } };
  const child = { ...profile('child', 'print', 1, 'Child'), content: { type: 'print', name: 'Child', inherits: 'Parent', wall_loops: '7' } };
  await sync.importProfiles([parent]); await sync.importProfiles([child]);
  assert.equal(effectivePreset('process', 'Child', f.state.presets).values.layer_height, '0.12');
  await dirty(f, 'parent', '0.14');
  await f.storage.transaction(state => {
    const next = structuredClone(state.presets); next.find(p => p.cloudRef?.id === 'child').values.wall_loops = '8';
    journalLocalChanges(state, next);
  });
  await sync.push();
  let pushes = f.calls.filter(c => c[0] === 'push').map(c => c[1]);
  assert.equal(pushes.find(p => p.id === 'parent').name, 'Parent');
  assert.equal(pushes.find(p => p.id === 'parent').content.name, 'Parent');
  assert.equal(pushes.find(p => p.id === 'child').content.inherits, 'Parent');
  await f.storage.transaction(state => {
    const next = structuredClone(state.presets); next.find(p => p.cloudRef?.id === 'parent').name = 'Renamed';
    journalLocalChanges(state, next);
  });
  assert.equal(f.state.presets.find(p => p.cloudRef?.id === 'child').inherits, 'Renamed');
  await sync.push();
  pushes = f.calls.filter(c => c[0] === 'push').slice(-2).map(c => c[1]);
  assert.equal(pushes.find(p => p.id === 'parent').name, 'Renamed');
  assert.equal(pushes.find(p => p.id === 'child').content.inherits, 'Renamed');
});

test('a conflict is only resolved as it was shown', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s')]), pulled([profile('s', 'print', 3)], [], 5), pulled([profile('s', 'print', 4)], [], 6)];
  await sync.pull(); await dirty(f, 's', '0.8'); await sync.pull();
  const shown = structuredClone(recordOf(f, 's'));
  await dirty(f, 's', '0.9'); // in another tab
  for (const choice of ['use-cloud', 'use-local', 'copy']) {
    const before = structuredClone(f.state);
    assert.equal(await sync.resolve(shown, choice, 'Copy'), false);
    assert.deepEqual(f.state, before);
  }
  const edited = structuredClone(recordOf(f, 's'));
  await sync.pull(); // the cloud has a newer version
  assert.equal(await sync.resolve(edited, 'use-cloud'), false);
  assert.equal(await resolve(f, sync, 's', 'use-cloud'), true);
  assert.equal(recordOf(f, 's').revision, 4);
  assert.equal(await sync.resolve(edited, 'use-cloud'), false, 'it is resolved already');
});

test('an answer about another preset never replaces anything', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([profile('s'), profile('other', 'print', 1, 'Other')])];
  await sync.pull(); await dirty(f, 's'); await dirty(f, 'other', '0.7');
  f.pushReply = { status: 409, data: { server_profile: profile('other', 'print', 7, 'Other') } };
  await assert.rejects(sync.push(), /another preset/);
  assert.equal(recordOf(f, 's').conflict, undefined);
  // The published version stored such an answer.
  await f.storage.transaction(state => { state.cloud.accounts.alice.records.s.conflict = { server: profile('other', 'print', 7, 'Other') }; });
  for (const choice of ['use-cloud', 'copy']) await assert.rejects(resolve(f, sync, 's', choice, 'Copy'), /another preset/);
  assert.equal(recordOf(f, 'other').preset.values.layer_height, '0.7');
});

test('a kept copy is a preset of its own, also for desktop', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice', async () => types);
  const content = { ...profile('s').content, setting_id: 's', user_id: 'u', created_time: '1', updated_time: '1' };
  f.replies = [pulled([{ ...profile('s'), content }]), pulled([{ ...profile('s', 'print', 3), content }], [], 5)];
  await sync.pull(); await dirty(f, 's'); await sync.pull();
  await resolve(f, sync, 's', 'copy', 'Copy');
  const [original, copy] = ['Same name', 'Copy'].map(name => f.state.presets.find(p => p.name === name));
  assert.notEqual(copy.id, original.id);
  await sync.push();
  const [, body] = f.calls.find(c => c[0] === 'push');
  assert.equal(body.id, copy.cloudRef.id);
  assert.deepEqual(['setting_id', 'base_id', 'user_id', 'created_time', 'updated_time'].filter(key => key in body.content), []);
  assert.deepEqual([body.content.filament_id, body.content.custom_meta, body.content.layer_height], ['filament-id', { future: true }, '0.3']);
});

/** A cloud preset with only these settings. */
const plain = (id, name, inherits, values, rev = 1) => ({ id, name, updated_time: rev, content: { type: 'print', name, inherits, version: '2.3', print_settings_id: name, ...values } });
const effective = (f, name) => effectivePreset('process', name, f.state.presets);

test('a child in conflict keeps its settings when its parent is deleted, also beside a local preset with the parent\'s name', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  await f.storage.transaction(state => { state.presets.push({ name: 'Parent', kind: 'process', inherits: 'Other system', values: { wall_loops: '9' } }); });
  f.replies = [pulled([plain('base', 'Base', 'System', { brim_width: '4' }), plain('p', 'Parent', 'Base', { wall_loops: '2' }), plain('c', 'Child', 'Parent', { layer_height: '0.2' })]),
    pulled([plain('c', 'Child', 'System', { layer_height: '0.2' }, 2)], ['p', 'base'], 5)];
  await sync.pull(); await dirty(f, 'c');
  const before = effective(f, 'Child');
  assert.deepEqual(before, { preset: 'System', values: { brim_width: '4', wall_loops: '2', layer_height: '0.3' } });
  await sync.pull();
  assert.deepEqual(effective(f, 'Child'), before);
  await resolve(f, sync, 'c', 'copy', 'Copy');
  assert.deepEqual(effective(f, 'Copy'), before);
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { layer_height: '0.2' } }, 'the cloud version');
  await sync.push();
  const [, { content }] = f.calls.find(c => c[0] === 'push');
  assert.deepEqual([content.inherits, content.wall_loops, content.brim_width], ['System', '2', '4']);
});

test('children keep their settings when a conflict deletes their parent, and follow one that the cloud renamed', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('c', 'Child', 'Parent', { layer_height: '0.2' }), plain('r', 'Renamed', 'System', { brim_width: '4' })]),
    pulled([plain('r', 'New name', 'System', { brim_width: '4' }, 2)], ['p'], 5)];
  await sync.pull(); await dirty(f, 'p', '0.4');
  // These were never backed up.
  await f.storage.transaction(state => { state.presets.push({ name: 'Local', kind: 'process', inherits: 'Parent', values: {} }, { name: 'Follower', kind: 'process', inherits: 'Renamed', values: {} }); });
  await sync.pull();
  assert.equal(effective(f, 'Child').values.wall_loops, '2');
  assert.deepEqual(f.state.presets.find(p => p.name === 'Follower').inherits, 'New name');
  await resolve(f, sync, 'p', 'use-cloud');
  assert.equal(f.state.presets.some(p => p.name === 'Parent'), false);
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2', layer_height: '0.2' } });
  assert.deepEqual(effective(f, 'Local'), { preset: 'System', values: { wall_loops: '2', layer_height: '0.4' } });
  assert.equal(recordOf(f, 'c').dirty, false, 'the user has not changed it');
});

test('a new child of a parent that was deleted here has the settings of that parent', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' })]), pulled([plain('c', 'Child', 'Parent', { layer_height: '0.2' })], [], 5)];
  await sync.pull();
  await f.storage.transaction(state => journalLocalChanges(state, []));
  await sync.pull();
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2', layer_height: '0.2' } });
});

/** A change in the app, by the name of the preset. */
const change = (f, name, work) => f.storage.transaction(state => {
  const next = structuredClone(state.presets);
  work(next.find(p => p.name === name), next);
  journalLocalChanges(state, next);
});

test('a child follows its parent through renames in the cloud, also when another preset takes the old name', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('c', 'Child', 'Parent', {}), plain('d', 'Other child', 'Parent', {})]),
    pulled([plain('p', 'Renamed', 'System', { wall_loops: '2' }, 2)], [], 5),
    pulled([plain('q', 'Parent', 'System', { wall_loops: '9' }), plain('d', 'Other child', 'Parent', { brim_width: '4' }, 2)], [], 6)];
  await sync.pull(); await sync.pull();
  await change(f, 'Child', child => { child.values.layer_height = '0.3'; });
  await sync.push();
  assert.equal(f.calls.find(c => c[0] === 'push')[1].content.inherits, 'Renamed', 'the name the parent has on the server now');
  await sync.pull();
  assert.deepEqual(effective(f, 'Child').values, { wall_loops: '2', layer_height: '0.3' });
  assert.deepEqual(effective(f, 'Other child').values, { wall_loops: '2', brim_width: '4' }, 'the server still names the parent it had');
});

test('a child keeps the settings of a parent that was renamed and then deleted', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('c', 'Child', 'Parent', {})]),
    pulled([plain('p', 'Renamed', 'System', { wall_loops: '2' }, 2)], [], 5), pulled([], ['p'], 6)];
  await sync.pull(); await sync.pull(); await sync.pull();
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2' } });
});

test('a child keeps the settings of a deleted parent until the server has them, also when another preset takes its name', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('c', 'Child', 'Parent', {})]),
    pulled([plain('q', 'Parent', 'System', { wall_loops: '9' })], ['p'], 5),
    pulled([plain('c', 'Child', 'Parent', { brim_width: '4' }, 2)], [], 6)];
  await sync.pull(); await sync.pull();
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2' } });
  await sync.pull();
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2', brim_width: '4' } }, 'the server sent the child again');
  await sync.push();
  assert.equal(f.calls.filter(c => c[0] === 'push').length, 0, 'a pull alone changes nothing in the cloud');
  // In a conflict the cloud version has them as well.
  await dirty(f, 'c');
  f.replies = [pulled([plain('c', 'Child', 'Parent', { brim_width: '5' }, 3)], [], 7)];
  await sync.pull();
  await resolve(f, sync, 'c', 'use-cloud');
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '2', brim_width: '5' } });
  // Now the server gets them, and a parent chosen there afterwards is the one that has the name.
  await dirty(f, 'c');
  await sync.push();
  const { content } = f.calls.filter(c => c[0] === 'push').at(-1)[1];
  assert.deepEqual([content.inherits, content.wall_loops, content.brim_width, content.layer_height], ['System', '2', '5', '0.3']);
  f.replies = [pulled([plain('c', 'Child', 'Parent', {}, 10)], [], 8)];
  await sync.pull();
  assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: '9' } });
});

test('a child gets the parent that the cloud version names: the renamed one, or another one chosen there', async () => {
  for (const [inherits, parentId, walls] of [['Parent', 'p', '2'], ['Second', 'q', '5']]) {
    const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
    f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('q', 'Second', 'System', { wall_loops: '5' }), plain('c', 'Child', 'Parent', {})]),
      pulled([plain('c', 'Child', inherits, { brim_width: '4' }, 2)], [], 5)];
    await sync.pull();
    await change(f, 'Parent', parent => { parent.name = 'New'; });
    await sync.pull();
    await resolve(f, sync, 'c', 'use-cloud');
    assert.deepEqual(effective(f, 'Child'), { preset: 'System', values: { wall_loops: walls, brim_width: '4' } });
    assert.equal(recordOf(f, 'c').parentId, parentId);
  }
  // Another parent was chosen here, and the cloud version still has the first one.
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('q', 'Second', 'System', { wall_loops: '5' }), plain('c', 'Child', 'Parent', {})]),
    pulled([plain('c', 'Child', 'Parent', { brim_width: '4' }, 2)], [], 5)];
  await sync.pull();
  await change(f, 'Child', child => { child.inherits = 'Second'; });
  await sync.pull();
  assert.equal(effective(f, 'Child').values.wall_loops, '5');
  await resolve(f, sync, 'c', 'use-cloud');
  assert.equal(effective(f, 'Child').values.wall_loops, '2');
});

test('a child in another account has its journal updated when its parent goes, and one in no account stays out', async t => {
  t.after(() => verifyCloudEnrollment());
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice'), bob = createPresetSync(f.storage, f.api, 'bob');
  f.replies = [pulled([plain('p', 'Base', 'System', { wall_loops: '2' })])];
  await sync.pull();
  await bob.activate(); verifyCloudEnrollment('bob');
  await f.storage.transaction(state => { state.presets.push({ name: 'Local', kind: 'process', inherits: 'Base', values: {} }); });
  await f.storage.transaction(state => journalLocalChanges(state, [...structuredClone(state.presets), { name: 'Child', kind: 'process', inherits: 'Base', values: { layer_height: '0.2' } }]));
  await bob.push();
  f.replies = [pulled([], ['p'], 5)];
  await sync.pull();
  await bob.push();
  const sent = f.calls.filter(c => c[0] === 'push').at(-1)[1];
  assert.deepEqual([sent.content.inherits, sent.content.wall_loops, sent.content.layer_height], ['System', '2', '0.2']);
  assert.deepEqual(effective(f, 'Local'), { preset: 'System', values: { wall_loops: '2' } });
  assert.equal(f.state.presets.find(p => p.name === 'Local').cloudRef, undefined);
  assert.equal(Object.keys(f.state.cloud.accounts.bob.records).length, 1);
});

test('a copy of a deleted child has the settings of a parent that has gone meanwhile', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  const first = pulled([plain('p', 'Parent', 'System', { wall_loops: '2' }), plain('c', 'Child', 'Parent', {})]);
  f.replies = [first, pulled([plain('c', 'Child', 'Parent', { wall_loops: '3' }, 2)], ['p'], 5)];
  const remove = name => f.storage.transaction(state => journalLocalChanges(state, state.presets.filter(p => p.name !== name)));
  await sync.pull(); await remove('Child'); await sync.pull();
  await resolve(f, sync, 'c', 'copy', 'Recovered');
  assert.deepEqual(effective(f, 'Recovered'), { preset: 'System', values: { wall_loops: '2' } });
  // Both deleted here. The cloud takes the deletion of the parent, and has a newer child.
  const g = fixture(), other = createPresetSync(g.storage, g.api, 'alice');
  g.replies = [first];
  await other.pull();
  for (const name of ['Child', 'Parent']) await g.storage.transaction(state => journalLocalChanges(state, state.presets.filter(p => p.name !== name)));
  g.api.delete = async id => id === 'p' ? { status: 204 } : { status: 409, data: { server_profile: plain('c', 'Child', 'Parent', {}, 2) } };
  await other.push();
  await resolve(g, other, 'c', 'copy', 'Recovered');
  assert.deepEqual(effective(g, 'Recovered'), { preset: 'System', values: { wall_loops: '2' } });
});

test('an offline import that would make presets inherit from each other stores nothing', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  f.replies = [pulled([plain('b', 'Base', 'System', {}), plain('c', 'Child', 'Base', {})])];
  await sync.pull();
  const before = structuredClone(f.state);
  await assert.rejects(sync.importProfiles([plain('b', 'Base', 'Child', {}, 2)]), /'Base' inherits from itself/);
  assert.deepEqual(f.state, before);
});

test('a pull or a conflict that would make presets inherit from each other stores nothing', async () => {
  const f = fixture(), sync = createPresetSync(f.storage, f.api, 'alice');
  const circle = () => pulled([plain('b', 'Base', 'Child', {}, 2)], [], 5);
  f.replies = [pulled([plain('b', 'Base', 'System', {}), plain('c', 'Child', 'Base', {})]), circle(), circle()];
  await sync.pull();
  let before = structuredClone(f.state);
  await assert.rejects(sync.pull(), /'Base' inherits from itself/);
  assert.deepEqual(f.state, before, 'the same presets and the same position');
  await dirty(f, 'b');
  await sync.pull();
  before = structuredClone(f.state);
  await assert.rejects(resolve(f, sync, 'b', 'use-cloud'), /'Base' inherits from itself/);
  assert.deepEqual(f.state, before);
  await resolve(f, sync, 'b', 'use-local');
  // Each of the two edits is valid by itself: one was made here, the other in the cloud.
  const g = fixture(), other = createPresetSync(g.storage, g.api, 'alice');
  g.replies = [pulled([plain('b', 'Base', 'System', {}), plain('c', 'Child', 'System', {})]), circle(), circle()];
  await other.pull();
  const move = inherits => g.storage.transaction(state => journalLocalChanges(state, state.presets.map(p => p.name === 'Child' ? { ...p, inherits } : p)));
  await move('Base');
  before = structuredClone(g.state);
  await assert.rejects(other.pull(), /'Base' inherits from itself/);
  assert.deepEqual(g.state, before);
  await move('System');
  await other.pull();
  assert.equal(g.state.presets.find(p => p.name === 'Base').inherits, 'Child', 'after the edit here is taken back');
});

test('cancelling sends nothing more, and the answer to what was sent is kept', async () => {
  const f = fixture();
  let abort = new AbortController();
  const sync = createPresetSync(f.storage, f.api, 'alice', async () => { abort.abort(); return types; });
  f.replies = [pulled([profile('a', 'print', 1, 'A'), profile('b', 'print', 1, 'B')])];
  await createPresetSync(f.storage, f.api, 'alice').pull(); await dirty(f, 'a'); await dirty(f, 'b');
  await assert.rejects(sync.push(abort.signal), { name: 'AbortError' });
  assert.equal(f.calls.some(c => c[0] === 'push'), false, 'cancelled while the option types were read');
  abort = new AbortController();
  f.api.push = async () => { abort.abort(); return { status: 200, data: { updated_time: 9 } }; };
  await assert.rejects(createPresetSync(f.storage, f.api, 'alice').push(abort.signal), { name: 'AbortError' });
  assert.deepEqual([recordOf(f, 'a').revision, recordOf(f, 'a').dirty, recordOf(f, 'b').dirty], [9, false, true]);
  // The second request of a pull, after the first one said that its cursor is too old.
  let pulls = 0;
  abort = new AbortController();
  f.api.pull = async () => { pulls++; abort.abort(); return { status: 410 }; };
  await assert.rejects(createPresetSync(f.storage, f.api, 'alice').pull(abort.signal), { name: 'AbortError' });
  assert.equal(pulls, 1);
});

test('a push reads the option types once and corrects only what it sends', async () => {
  const f = fixture();
  let lookups = 0;
  const sync = createPresetSync(f.storage, f.api, 'alice', async () => { lookups++; return types; });
  await f.storage.transaction(state => {
    const records = {};
    state.cloud.accounts.alice = { cursor: 1, records };
    for (const id of ['a', 'b', 'clean']) {
      const preset = { name: id, kind: 'printer', inherits: 'Base', values: { nozzle_diameter: '0.4;0.6' }, cloudRef: { accountId: 'alice', id } };
      state.presets.push(preset);
      records[id] = { id, preset: structuredClone(preset), raw: {}, revision: 1, dirty: id !== 'clean' };
    }
  });
  await sync.push();
  assert.equal(lookups, 1);
  assert.deepEqual(f.calls.map(c => c[1].content.nozzle_diameter), ['0.4,0.6', '0.4,0.6']);
  assert.equal(f.state.presets[2].values.nozzle_diameter, '0.4;0.6');
  await sync.push();
  assert.equal(lookups, 1, 'nothing to send');
});
