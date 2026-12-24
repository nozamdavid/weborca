/**
 * Autosave with several tabs and failing storage. Every "tab" is its own instance of the real
 * shell/autosave.ts; all of them share one in-memory IndexedDB and one lock manager.
 * wasm/tests/app/recovery-sessions.mjs repeats the important cases with a real browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { memoryIndexedDB } from './lib/memoryIndexedDB.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app');

const stubs = {
  orcaEngine: `
    import { create } from 'zustand';
    export const useEngineStatus = create(() => ({ stopped: false }));
    export const getEngine = async () => ({
      call: async (op, args) => { if (op === 'saveProject') await tab.saving?.(); return op === 'resolvePreset' ? { name: args.name } : null; },
      readFile: async () => new Uint8Array([1, 2, 3]) });`,
  appStore: `
    import { create } from 'zustand';
    import { usePlateStore } from './plateStore';
    import { startProject } from './src/store/changes';
    export const useAppStore = create(() => ({
      isEngineReady: true, isSlicing: false, isModelLoading: false, isSelectingPreset: false, pendingOptions: {}, modelFile: null,
      selectedVendor: 'Voron', selectedPrinter: 'Printer', selectedProcess: 'Process', selectedFilaments: ['PLA'], userPresets: [], filaments: [],
      selectedUserPresets: { filaments: [] }, currentConfig: { layer_height: '0.2' }, presetConfig: { layer_height: '0.2' },
      processOverrides: {}, filamentOverrides: {}, printerOverrides: {}, engineError: null,
      openProjectFile: async file => { startProject(); usePlateStore.setState({ objects: [{ id: 9, name: file.name }] }); return true; },
    }));
    export const presetChoice = (kind, name) => ({ name });
    export const selectedPresets = () => ({ printer: { name: 'Printer' }, process: { name: 'Process' }, filaments: [{ name: 'PLA' }] });
    export const followPresets = presets => presets;
    export const select = change => change();
    export const selectPresetsUnder = async () => {};
    export const findPresets = async () => ({ process: { name: 'Process' }, filaments: [{ name: 'PLA' }] });
    export const loadPrinter = async request => request;
    export const projectPrinter = () => undefined;
    export const dropOtherDevice = () => {}, persistLastSetup = () => {};`,
  plateStore: `import { create } from 'zustand'; export const usePlateStore = create(() => ({ objects: [], refreshObjects: async () => {} }));`,
  platesStore: `import { create } from 'zustand'; export const usePlatesStore = create(() => ({ plates: [], activePlateIndex: 0, setActivePlate() {} }));`,
  projectActions: `import { usePlateStore } from './plateStore'; export const closeProject = async () => { usePlateStore.setState({ objects: [] }); return true; };`,
  prefsStore: `import { create } from 'zustand';
    export const usePrefsStore = create(() => ({ general: { autosave: true, autosaveIntervalSeconds: 60, rememberRecentFiles: true } }));`,
  history: `
    import { create } from 'zustand';
    export const useHistoryStore = create(() => ({ currentSnapshot: null, isRestoring: false, clearHistory: async () => {}, commitTransaction: async () => {} }));
    export const isInStep = () => !useHistoryStore.getState().outOfStep;
    export const capturePlateState = () => ({ plates: [{ index: 0, name: 'Plate 1', config: {}, filamentMaps: [] }], activePlateIndex: 0 });
    export const restorePlatesOnEmptyCanvas = async () => {};`,
  AutosaveStatus: `import { create } from 'zustand'; export const useAutosaveStatus = create(() => ({ saving: false, startedAt: 0, savedAt: null, failed: false }));`,
};

const bundle = await build({
  stdin: { resolveDir: appDir, loader: 'ts', contents: `
    export * from './src/shell/autosave';
    export { useAutosaveStatus } from './src/shell/AutosaveStatus';
    export { storeRecentFile } from './src/shell/recentFiles';
    export { useEngineStatus } from './src/engine/orcaEngine';
    export { useAppStore } from './src/store/appStore';
    export { useHistoryStore } from './src/history';
    export { currentProject, startProject, useChanges } from './src/store/changes';
    export { usePlateStore } from './src/plate/plateStore';
    export { usePrefsStore } from './src/prefs/prefsStore';` },
  bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
  plugins: [{ name: 'stubs', setup(builder) {
    builder.onResolve({ filter: /^\.\.?\// }, args => {
      const name = args.path.split('/').at(-1);
      return name in stubs ? { path: name, namespace: 'stub' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js', resolveDir: appDir }));
  } }]
});

/** Web Locks whose holders are tabs, so that closing a tab releases them. */
function lockManager() {
  const holders = new Map();
  const waiting = [];
  const run = (tab, name, callback) => {
    holders.set(name, tab);
    return Promise.resolve(callback({ name })).finally(() => release(name));
  };
  const release = name => {
    holders.delete(name);
    const next = waiting.findIndex(request => request.name === name);
    if (next >= 0) waiting.splice(next, 1)[0].start();
  };
  return {
    forTab: tab => ({ async request(name, options, callback = options) {
      if (!holders.has(name)) return run(tab, name, callback);
      if (options.ifAvailable) return callback(null);
      return new Promise((resolve, reject) => {
        const request = { name, start: () => resolve(run(tab, name, callback)) };
        waiting.push(request);
        options.signal?.addEventListener('abort', () => { waiting.splice(waiting.indexOf(request), 1); reject(options.signal.reason); });
      });
    } }),
    close: tab => { for (const [name, holder] of [...holders]) if (holder === tab) release(name); },
  };
}

const require = createRequire(import.meta.url);

function browser({ webLocks = true } = {}) {
  const indexedDB = memoryIndexedDB();
  const localStorage = { full: false, getItem: () => null, setItem() { if (localStorage.full) throw new Error('full'); } };
  const locks = lockManager();
  /** Opens a tab and lets its engine start. */
  const startTab = async () => {
    const tab = openTab();
    await tab.initializeAutosaveSession();
    return tab;
  };
  return { indexedDB, localStorage, openTab, startTab };
  function openTab() {
    const tab = {};
    const events = new EventTarget();
    const navigator = { locks: webLocks ? locks.forTab(tab) : undefined };
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', 'navigator', 'indexedDB', 'localStorage', 'window', 'document', 'tab', bundle.outputFiles[0].text)(
      module, module.exports, require, navigator, indexedDB, localStorage, events, document, tab);
    return Object.assign(tab, module.exports, {
      addObject: name => module.exports.usePlateStore.setState(({ objects }) => ({ objects: [...objects, { id: objects.length + 1, name }] })),
      edit: () => module.exports.useAppStore.setState(({ currentConfig }) => ({ currentConfig: { ...currentConfig, layer_height: String(Math.random()) } })),
      /** Whether the browser would ask before leaving the page. */
      warnsOnLeave() {
        const event = new Event('beforeunload', { cancelable: true });
        events.dispatchEvent(event);
        return event.defaultPrevented;
      },
      close: () => locks.close(tab),
    });
  }
}

/** Lets promises settle while the clock stands still, or moves the clock in small steps. */
async function advance(t, ms = 0) {
  for (let left = ms; ; left -= 100) {
    for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
    if (left <= 0) return;
    t.mock.timers.tick(Math.min(left, 100));
  }
}
const mockClock = t => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });

test('each tab keeps its own backup and clears only that one', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const [a, b] = [await startTab(), await startTab()];
  a.addObject('a');
  b.addObject('b1'); b.addObject('b2');
  await a.writeAutosave();
  await advance(t, 1000);
  await b.writeAutosave();
  assert.deepEqual([...indexedDB.records.values()].map(record => record.objects), [1, 2]);
  // A project saved in A must not take B's backup away.
  await a.clearAutosave();
  assert.deepEqual([...indexedDB.records.values()].map(record => record.objects), [2]);
});

test('a new tab is offered the backups of closed tabs, newest first, and never of an open one', async t => {
  mockClock(t);
  const { openTab, startTab } = browser();
  const [a, b, c] = [await startTab(), await startTab(), await startTab()];
  for (const [index, tab] of [a, b, c].entries()) {
    for (let i = 0; i <= index; i++) tab.addObject('part');
    await tab.writeAutosave();
    await advance(t, 1000);
  }
  a.close(); c.close();
  const next = openTab();
  const listing = next.listAutosaves();
  await advance(t, 1000);
  assert.deepEqual((await listing).map(session => session.objects), [3, 1]);
  assert.equal((await listing)[0].bytes, undefined);
});

test('a page that is still closing is waited for', async t => {
  mockClock(t);
  const { openTab, startTab } = browser();
  const old = await startTab();
  old.addObject('part');
  await old.writeAutosave();
  const listing = openTab().listAutosaves();
  await advance(t, 200);
  old.close();
  await advance(t);
  assert.equal((await listing).length, 1);
});

test('the single backup of earlier versions is still offered', async t => {
  mockClock(t);
  const { indexedDB, openTab } = browser();
  indexedDB.records.set('latest', { savedAt: 5, objects: 1, bytes: new Uint8Array([1]) });
  const tab = openTab();
  assert.deepEqual((await tab.listAutosaves()).map(session => session.key), ['latest']);
  assert.equal(await tab.restoreAutosave('latest'), true);
  assert.equal(tab.usePlateStore.getState().objects.length, 1);
});

test('a restored backup is only dropped by the write that replaces it', async t => {
  mockClock(t);
  const { indexedDB, openTab, startTab } = browser();
  const old = await startTab();
  old.addObject('part');
  await old.writeAutosave();
  old.close();
  const tab = await startTab();
  const [session] = await tab.listAutosaves();
  await tab.restoreAutosave(session.key);
  assert.deepEqual([...indexedDB.records.keys()], [session.key]);
  tab.edit();
  for (const mode of ['quota', 'putThrows']) {
    indexedDB.mode = mode;
    await assert.rejects(tab.writeAutosave());
    await advance(t);
    assert.deepEqual([...indexedDB.records.keys()], [session.key], `${mode}: a write that fails must not cost the only copy`);
  }
  indexedDB.mode = 'ok';
  await tab.writeAutosave();
  assert.equal(indexedDB.records.size, 1);
  assert.notEqual([...indexedDB.records.keys()][0], session.key);
  // Another tab cannot take over what this one has open.
  const other = openTab();
  const [[key, record]] = indexedDB.records;
  assert.equal(await other.restoreAutosave(key), false);
  await other.discardAutosave({ ...record, key });
  assert.equal(indexedDB.records.size, 1);
});

// The previous release has no locks and one shared backup, and some browsers have no Web Locks.
for (const [title, end] of [
  ['the next backup', tab => tab.writeAutosave()],
  ['saving the project', tab => tab.clearAutosave()],
]) {
  test(`${title} does not remove what another tab stored over the restored backup`, async t => {
    mockClock(t);
    const { indexedDB, startTab } = browser();
    const saved = (savedAt, name) => ({ savedAt, name, objects: 1, bytes: new Uint8Array([1]) });
    indexedDB.records.set('latest', saved(5, 'restored'));
    const tab = await startTab();
    await tab.restoreAutosave('latest');
    indexedDB.records.set('latest', saved(6, 'later'));
    tab.edit();
    await end(tab);
    assert.equal(indexedDB.records.get('latest')?.name, 'later');
    // Without that, the restored backup goes.
    await tab.restoreAutosave('latest');
    tab.edit();
    await end(tab);
    assert.equal(indexedDB.records.has('latest'), false);
  });
}

/** The objects of each backup, oldest first. */
const backups = indexedDB => [...indexedDB.records.values()].map(({ objects }) => objects);

test('after a sign-out, the next start in the same tab has a backup of its own', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const other = await startTab();
  other.addObject('b');
  await other.writeAutosave();
  other.close();
  await advance(t, 1000);
  const tab = await startTab();
  tab.addObject('a1'); tab.addObject('a2');
  await tab.writeAutosave();
  await tab.endAutosaveSession();
  tab.usePlateStore.setState({ objects: [] });
  await tab.initializeAutosaveSession();
  const offered = await tab.recoverableSessions();
  assert.deepEqual(offered.map(({ objects }) => objects), [2, 1]);

  await tab.restoreAutosave(offered[1].key);
  tab.edit();
  await tab.writeAutosave();
  assert.deepEqual(backups(indexedDB), [2, 1]);
  await tab.projectSaved(tab.autosaveRevision(), tab.currentProject(), true);
  assert.deepEqual(backups(indexedDB), [2]);
  // The one that was not chosen can be opened in another tab.
  assert.deepEqual((await (await startTab()).listAutosaves()).map(({ objects }) => objects), [2]);
});

test('a save that ends after another project was restored leaves that one its backup', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const old = await startTab();
  old.addObject('old');
  await old.writeAutosave();
  old.close();
  const tab = await startTab();
  const [session] = await tab.recoverableSessions();
  tab.addObject('new'); tab.addObject('new');
  const [exported, project] = [tab.autosaveRevision(), tab.currentProject()];
  await tab.restoreAutosave(session.key);
  await tab.projectSaved(exported, project, true);
  assert.deepEqual(backups(indexedDB), [1]);
  // Nor does it count the edits made to the other project as saved.
  tab.edit();
  await tab.projectSaved(tab.autosaveRevision(), project, true);
  assert.equal(tab.warnsOnLeave(), true);
});

test('settings are restored on an empty workspace, and the backup of what was open goes', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  indexedDB.records.set('settings', { savedAt: 5, objects: 0 });
  const tab = await startTab();
  tab.addObject('open');
  await tab.writeAutosave();
  assert.equal(await tab.restoreAutosave('settings'), true);
  assert.deepEqual(tab.usePlateStore.getState().objects, []);
  assert.deepEqual([...indexedDB.records.keys()], ['settings']);
  assert.equal(tab.useAutosaveStatus.getState().savedAt, 5);
});

test('Restore waits for a running backup, which leaves the restored one alone', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  indexedDB.records.set('session-closed', { savedAt: 5, objects: 1, bytes: new Blob(['x']) });
  const tab = await startTab();
  tab.addObject('open'); tab.addObject('open');
  let finish;
  tab.saving = () => new Promise(resolve => { finish = resolve; });
  const write = tab.writeAutosave();
  await advance(t);
  const restore = tab.restoreAutosave('session-closed');
  await advance(t);
  assert.equal(tab.usePlateStore.getState().objects.length, 2, 'the engine is still exporting this project');
  finish();
  await Promise.all([write, restore]);
  assert.deepEqual([[...indexedDB.records.keys()], tab.usePlateStore.getState().objects.length], [['session-closed'], 1]);
  assert.equal(tab.warnsOnLeave(), false);
});

test('the backup of the open project is never offered, pruned or discarded', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.addObject('open');
  await tab.writeAutosave();
  const [own] = await tab.listAutosaves();
  // It is the oldest of six.
  for (let i = 1; i < 6; i++) indexedDB.records.set(`closed-${i}`, { savedAt: Date.now() + i, objects: 1 });
  assert.deepEqual((await tab.recoverableSessions()).map(({ key }) => key), [5, 4, 3, 2, 1].map(i => `closed-${i}`));
  assert.equal(await tab.discardAutosave(own), undefined);
  assert.equal(indexedDB.records.has(own.key), true);
});

test('a recent file counts as stored only with its place in the list and its bytes', async () => {
  const { indexedDB, localStorage, openTab } = browser();
  const store = () => openTab().storeRecentFile('part.3mf', new Uint8Array([1]), 'project');
  assert.equal(await store(), true);
  localStorage.full = true;
  assert.equal(await store(), false);
  localStorage.full = false;
  indexedDB.mode = 'quota';
  assert.equal(await store(), false);
});

test('a backup asked for before a slice or a sign-out is skipped when the project is already saved', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.addObject('part');
  assert.equal(await tab.writeAutosave(), true);
  const [backup] = indexedDB.records.values();
  assert.equal(await tab.writeAutosave(), true);
  assert.equal([...indexedDB.records.values()][0], backup, 'it is not written again');
  await tab.projectSaved(tab.autosaveRevision(), tab.currentProject(), true);
  assert.equal(await tab.writeAutosave(), false);
  assert.equal(indexedDB.records.size, 0, 'the saved project is not offered at the next start');
  tab.edit();
  assert.equal(await tab.writeAutosave(), true);
  assert.equal(indexedDB.records.size, 1);
});

test('a saved project without a copy in Recent Files keeps its backup', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  tab.addObject('part');
  await tab.projectSaved(tab.autosaveRevision(), tab.currentProject(), false);
  await advance(t, 100);
  assert.deepEqual(backups(indexedDB), [2], 'the download may have been canceled');
  assert.equal(tab.warnsOnLeave(), false);
  // Without autosave there is no backup to fall back on, and the save counts.
  tab.usePrefsStore.setState({ general: { autosave: false, autosaveIntervalSeconds: 60 } });
  tab.edit();
  assert.equal(tab.warnsOnLeave(), true);
  await tab.projectSaved(tab.autosaveRevision(), tab.currentProject(), false);
  assert.equal(tab.warnsOnLeave(), false);
  stop();
});

test('Discard only removes the backup that was shown and returns a later one', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser({ webLocks: false });
  const [old, tab] = [await startTab(), await startTab()];
  old.addObject('part');
  await old.writeAutosave();
  const [shown] = await tab.listAutosaves();
  old.addObject('later part');
  await old.writeAutosave();
  const newer = await tab.discardAutosave(shown);
  assert.equal(newer?.objects, 2);
  assert.equal(indexedDB.records.size, 1);
  assert.equal(await tab.discardAutosave(newer), undefined);
  assert.equal(indexedDB.records.size, 0);
});

test('a clock that was set back does not make the newest backup the oldest', async t => {
  mockClock(t);
  const { indexedDB, openTab, startTab } = browser();
  for (let i = 0; i < 5; i++) indexedDB.records.set(`old-${i}`, { savedAt: Date.now() + 86_400_000 + i, objects: 1, name: `old ${i}` });
  const tab = await startTab();
  tab.addObject('newest'); tab.addObject('newest');
  await tab.writeAutosave();
  tab.close();
  const offered = await openTab().recoverableSessions();
  assert.deepEqual(offered.map(session => session.name ?? session.objects), [2, 'old 4', 'old 3', 'old 2', 'old 1']);
  assert.equal(offered[0].savedAt, Date.now(), 'the time that is shown is the real one');
  assert.equal(indexedDB.records.size, 5);
});

test('a backup is stored as a Blob, which a list does not have to load', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.addObject('part');
  await tab.writeAutosave();
  const [record] = indexedDB.records.values();
  assert.ok(record.bytes instanceof Blob);
  assert.deepEqual([...new Uint8Array(await record.bytes.arrayBuffer())], [1, 2, 3]);
});

test('leaving asks from the moment the engine is ready, also for a setting on its way to the engine', async t => {
  mockClock(t);
  const { startTab } = browser();
  const tab = await startTab();
  assert.equal(tab.warnsOnLeave(), false);
  tab.useChanges.setState({ pending: 1 });
  assert.equal(tab.warnsOnLeave(), true);
  tab.useChanges.setState({ pending: 0 });
  assert.equal(tab.warnsOnLeave(), false);
  tab.addObject('part');
  assert.equal(tab.warnsOnLeave(), true, 'the lookup of old backups has not finished');
  // What was edited before autosave starts is saved by it.
  const stop = tab.startAutosave();
  await advance(t, 4000);
  assert.equal(tab.warnsOnLeave(), false);
  stop();
});

for (const autosave of [true, false]) {
  test(`a restored project asks before leaving only once it is edited, with autosave ${autosave ? 'on' : 'off'}`, async t => {
    mockClock(t);
    const { indexedDB, startTab } = browser();
    indexedDB.records.set('session-closed', { savedAt: 5, objects: 1, bytes: new Blob(['x']) });
    const tab = await startTab();
    tab.usePrefsStore.setState({ general: { autosave, autosaveIntervalSeconds: 60 } });
    await tab.restoreAutosave('session-closed');
    const stop = tab.startAutosave();
    assert.equal(tab.warnsOnLeave(), false);
    await advance(t, 70_000);
    assert.deepEqual([...indexedDB.records.keys()], ['session-closed'], 'the backup it came from is still there');
    tab.edit();
    assert.equal(tab.warnsOnLeave(), true);
    stop();
  });
}

test('a live text edit is not backed up before it is applied or undone', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.useChanges.setState({ pending: 1 });
  tab.addObject('text in progress');
  await advance(t, 70_000);
  assert.equal(await tab.writeAutosave(), false, 'the backup before slicing');
  assert.equal(indexedDB.records.size, 0);
  assert.equal(tab.warnsOnLeave(), true);
  tab.useChanges.setState({ pending: 0 });
  await advance(t);
  assert.equal(indexedDB.records.size, 1);
  assert.equal(tab.warnsOnLeave(), false);
  stop();
});

test('a change that failed halfway leaves the last good backup in place until the project is in order again', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  const [good] = indexedDB.records.values();
  tab.useHistoryStore.setState({ outOfStep: true });
  tab.addObject('of another project');
  await advance(t, 70_000);
  assert.equal(await tab.writeAutosave(), false, 'the backup before a sign-out');
  assert.equal([...indexedDB.records.values()][0], good);
  assert.equal(tab.warnsOnLeave(), true);
  assert.match(tab.describeLastBackup(), /failed halfway\. The backup from .* is kept/);
  tab.useHistoryStore.setState({ outOfStep: false });
  await advance(t);
  assert.deepEqual(backups(indexedDB), [2]);
  stop();
});

test('a retry of the backup reports success when the storage answers again', async t => {
  mockClock(t);
  t.mock.method(console, 'warn', () => {});
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.useAutosaveStatus.setState({ failed: true });
  indexedDB.mode = 'openFails';
  await assert.rejects(tab.retryAutosave());
  assert.equal(tab.useAutosaveStatus.getState().failed, true);
  indexedDB.mode = 'ok';
  await tab.retryAutosave();
  assert.equal(tab.useAutosaveStatus.getState().failed, false, 'there is nothing to back up');
  indexedDB.mode = 'quota';
  tab.edit();
  await assert.rejects(tab.retryAutosave());
  assert.equal(tab.useAutosaveStatus.getState().failed, true);
  indexedDB.mode = 'ok';
  await tab.retryAutosave();
  assert.equal(tab.useAutosaveStatus.getState().failed, false);
  assert.equal(indexedDB.records.size, 1);
});

test('a retry that cannot write yet leaves the warning', async t => {
  mockClock(t);
  t.mock.method(console, 'warn', () => {});
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  indexedDB.mode = 'quota';
  tab.edit();
  await assert.rejects(tab.writeAutosave());
  // A list can still be read from a full disk.
  tab.useAppStore.setState({ isSelectingPreset: true });
  await tab.retryAutosave();
  assert.equal(tab.useAutosaveStatus.getState().failed, true);
  tab.useAppStore.setState({ isSelectingPreset: false });
  await assert.rejects(tab.retryAutosave());
  indexedDB.mode = 'ok';
  await tab.retryAutosave();
  assert.deepEqual([tab.useAutosaveStatus.getState().failed, indexedDB.records.size], [false, 1]);
});

test('a sign-out after the engine stopped says which state was kept', async t => {
  mockClock(t);
  const tab = await browser().startTab();
  assert.match(tab.describeLastBackup(), /were saved/);
  // A text that is being typed ends with the engine and never gets into the project.
  tab.useChanges.setState({ pending: 1 });
  tab.useEngineStatus.setState({ stopped: true });
  tab.useChanges.setState({ pending: 0 });
  assert.match(tab.describeLastBackup(), /before a backup was made/);
  tab.useEngineStatus.setState({ stopped: false });
  assert.match(tab.describeLastBackup(), /were saved/);
  tab.addObject('part');
  assert.match(tab.describeLastBackup(), /before a backup was made/);
  await tab.writeAutosave();
  assert.match(tab.describeLastBackup(), /were saved/);
  tab.edit();
  assert.ok(tab.describeLastBackup().includes(`The backup from ${new Date(1_800_000_000_000).toLocaleString()} is kept`));
});

test('only the newest closed sessions are kept, and open tabs do not count', async t => {
  mockClock(t);
  const { indexedDB, openTab, startTab } = browser();
  const open = await startTab();
  open.addObject('open');
  await open.writeAutosave();
  for (let i = 0; i < 7; i++) {
    await advance(t, 1000);
    const tab = await startTab();
    tab.addObject(`closed ${i}`);
    await tab.writeAutosave();
    tab.close();
  }
  const listing = openTab().recoverableSessions();
  await advance(t, 1000);
  assert.equal((await listing).length, 5);
  assert.equal(indexedDB.records.size, 6);
  assert.ok([...indexedDB.records.values()].some(record => record.savedAt === 1_800_000_000_000), 'the open tab keeps its older backup');
});

test('without Web Locks every backup is offered and none is dropped', async t => {
  mockClock(t);
  const { indexedDB, openTab, startTab } = browser({ webLocks: false });
  for (let i = 0; i < 6; i++) { const tab = await startTab(); tab.addObject('part'); await tab.writeAutosave(); }
  assert.equal((await openTab().recoverableSessions()).length, 6);
  assert.equal(indexedDB.records.size, 6);
});

test('an edit after the first backup is saved a few seconds later, and leaving before that asks', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  assert.equal(indexedDB.records.size, 1, 'an import is saved at once');
  assert.equal(tab.warnsOnLeave(), false);
  const first = [...indexedDB.records.values()][0].savedAt;
  await advance(t, 10_000);
  tab.edit();
  const edited = tab.useAppStore.getState().currentConfig.layer_height;
  await advance(t, 1000);
  assert.equal(tab.warnsOnLeave(), true, 'the edit is not saved yet');
  tab.edit();
  await advance(t, 2500);
  assert.equal([...indexedDB.records.values()][0].setup.options.layer_height, edited, 'leaving saved the first edit, the second one waits for calm');
  await advance(t, 1000);
  const record = [...indexedDB.records.values()][0];
  assert.ok(record.savedAt > first);
  assert.equal(record.setup.options.layer_height, tab.useAppStore.getState().currentConfig.layer_height);
  assert.equal(tab.warnsOnLeave(), false);
  stop();
});

test('with autosave off, unsaved changes still ask before leaving', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.usePrefsStore.setState({ general: { autosave: false, autosaveIntervalSeconds: 60 } });
  const stop = tab.startAutosave();
  assert.equal(tab.warnsOnLeave(), false);
  tab.addObject('part');
  await advance(t, 120_000);
  assert.equal(indexedDB.records.size, 0);
  assert.equal(tab.warnsOnLeave(), true);
  await tab.clearAutosave();
  assert.equal(tab.warnsOnLeave(), false, 'the project was saved to a file');
  stop();
});

test('nothing is saved while slicing, and the edit is saved afterwards', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.useAppStore.setState({ isSlicing: true });
  tab.addObject('part');
  await advance(t, 90_000);
  assert.equal(indexedDB.records.size, 0);
  tab.useAppStore.setState({ isSlicing: false });
  await advance(t);
  assert.equal(indexedDB.records.size, 1);
  stop();
});

test('a slow backup waits longer for calm', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  tab.saving = () => new Promise(resolve => setTimeout(resolve, 1500));
  t.mock.method(performance, 'now', () => Date.now());
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 2000);
  const { savedAt } = [...indexedDB.records.values()][0];
  tab.edit();
  await advance(t, 10_000);
  assert.equal([...indexedDB.records.values()][0].savedAt, savedAt);
  await advance(t, 8000);
  assert.ok([...indexedDB.records.values()][0].savedAt > savedAt);
  stop();
});

test('edits made while the project is being exported stay unsaved', async t => {
  mockClock(t);
  const { startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  const exported = tab.autosaveRevision();
  tab.edit();
  await tab.clearAutosave(exported);
  assert.equal(tab.warnsOnLeave(), true);
  stop();
});

test('an older save leaves the backup of later changes alone', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  const exported = tab.autosaveRevision();
  tab.edit();
  await advance(t, 4000);
  const edited = tab.useAppStore.getState().currentConfig.layer_height;
  await tab.clearAutosave(exported);
  assert.equal([...indexedDB.records.values()][0]?.setup.options.layer_height, edited);
  assert.equal(tab.warnsOnLeave(), false, 'the later edit is backed up');

  // The same while the backup of the later edit is still being written.
  let finish;
  tab.saving = () => new Promise(resolve => { finish = resolve; });
  tab.edit();
  await advance(t, 4000);
  await tab.clearAutosave(tab.autosaveRevision() - 1);
  finish();
  await advance(t);
  assert.equal([...indexedDB.records.values()][0]?.setup.options.layer_height, tab.useAppStore.getState().currentConfig.layer_height);

  // New Project, another model, and only then the end of a save of the first project.
  await tab.clearAutosave();
  assert.equal(indexedDB.records.size, 0);
  tab.saving = undefined;
  tab.usePlateStore.setState({ objects: [] });
  tab.addObject('another');
  await advance(t, 100);
  await tab.clearAutosave(exported);
  assert.equal(indexedDB.records.size, 1);
  assert.equal(tab.warnsOnLeave(), false);
  stop();
});

for (const [mode, wait] of [['quota', 100], ['putThrows', 100], ['openFails', 100], ['blocked', 11_000]]) {
  test(`a backup that fails (${mode}) is reported until one works again`, async t => {
    mockClock(t);
    t.mock.method(console, 'warn', () => {});
    const { indexedDB, startTab } = browser();
    const tab = await startTab();
    const stop = tab.startAutosave();
    indexedDB.mode = mode;
    tab.addObject('part');
    await advance(t, wait);
    assert.equal(tab.useAutosaveStatus.getState().failed, true);
    assert.equal(tab.useAutosaveStatus.getState().saving, false);
    assert.equal(tab.warnsOnLeave(), true);
    await advance(t, wait);
    indexedDB.mode = 'ok';
    await advance(t, 61_000);
    assert.equal(tab.useAutosaveStatus.getState().failed, false);
    assert.equal(indexedDB.records.size, 1);
    assert.equal(tab.warnsOnLeave(), false);
    stop();
  });
}

test('after the engine stopped, leaving does not ask and nothing is written', async t => {
  mockClock(t);
  const { indexedDB, startTab } = browser();
  const tab = await startTab();
  const stop = tab.startAutosave();
  tab.addObject('part');
  await advance(t, 100);
  const { savedAt } = [...indexedDB.records.values()][0];
  tab.useEngineStatus.setState({ stopped: true });
  tab.edit();
  await advance(t, 70_000);
  assert.equal(tab.warnsOnLeave(), false);
  // The crash page asks for one more.
  assert.equal(await tab.writeAutosave(), false);
  assert.equal([...indexedDB.records.values()][0].savedAt, savedAt);
  stop();
});
