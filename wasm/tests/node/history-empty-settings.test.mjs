import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores, realEngine, loadBoxes } from './lib/storeHarness.mjs';

const STANDARD = '0.20mm Standard @Voron';
const PLA = 'Generic PLA @System';
let core;
after(async () => { core?.dispose(); await removeStores(); });

/** Presets saved in this browser. The engine only knows the system presets that they are based on. */
const saved = [
  { kind: 'process', name: 'Parent', inherits: STANDARD, values: { layer_height: '0.16' } },
  { kind: 'process', name: 'Child', inherits: 'Parent', values: { wall_loops: '4' } },
  { kind: 'filament', name: 'Hot PLA', inherits: PLA, values: { nozzle_temperature: '235' } },
];

async function start() {
  core ??= await realEngine();
  const stores = await startStores({}, core);
  stores.useAppStore.setState({ userPresets: saved });
  await loadBoxes(stores, [20]);
  const app = stores.useAppStore.getState;
  const native = async () => {
    const { layer_height, wall_loops, nozzle_temperature } = await core.call('getConfig', {});
    return [layer_height, wall_loops, nozzle_temperature];
  };
  return { ...stores, app, native, history: stores.useHistoryStore.getState };
}

test('undo to the empty bed keeps saved presets with the values they inherit, per filament slot', async () => {
  const { app, native, history } = await start();
  await app().addFilamentSlot();
  await app().chooseFilament('Hot PLA', 1);
  await app().selectUserPreset('process', 'Child');
  const chosen = await native();
  assert.deepEqual(chosen.slice(0, 2), ['0.16', '4']);
  assert.match(chosen[2], /,235$/);

  while (history().canUndo) await history().undo();
  assert.equal((await core.call('listObjects', {})).length, 0);
  assert.deepEqual(await native(), chosen);
  assert.deepEqual([app().selectedProcess, app().selectedFilaments], ['Child', [PLA, 'Hot PLA']]);
  assert.equal(app().currentConfig.layer_height, '0.16');
  while (history().canRedo) await history().redo();
  assert.equal((await core.call('listObjects', {})).length, 1);
  assert.deepEqual(await native(), chosen);
});

test('undo works while a deleted preset is still active in an earlier step', async () => {
  const { app, native, history, useAppStore, useObjectListStore } = await start();
  const [box] = useObjectListStore.getState().objects;
  await app().addFilamentSlot();
  await app().chooseFilament('Hot PLA', 1);
  await useObjectListStore.getState().setObjectExtruder(box.id, 2);
  // The slot goes with its step, and its preset is deleted afterwards.
  await app().removeFilamentSlot();
  useAppStore.setState({ userPresets: saved.filter(preset => preset.name !== 'Hot PLA') });
  assert.equal(await history().undo(), true);
  assert.equal(app().engineError, null);
  // The values it had come back, under the name of the preset it was based on.
  assert.deepEqual(app().selectedFilaments, [PLA, PLA]);
  assert.match((await native())[2], /,235$/);
});
