/** Presets with a value for each nozzle variant, of which the setup shows those of its nozzles: the real stores over the real engine. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, removeStores, realEngine } from './lib/storeHarness.mjs';

const X1C = { printer: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C', filament: 'Bambu PLA Basic @BBL X1C' };
const H2D = { printer: 'Bambu Lab H2D 0.4 nozzle', process: '0.20mm Standard @BBL H2D', filament: 'Bambu PLA Basic @BBL H2D' };
let core;
after(async () => { core?.dispose(); await removeStores(); });

/** Selects `machine` and saves an edit of the preset that `values` were stored for. */
async function start(machine, kind, values, inherits = machine[kind]) {
  core ??= await realEngine();
  const presets = [{ kind, name: 'Mine', inherits, values }];
  const stores = await startStores({}, core, { orca_user_presets: { version: 3, updatedAt: 1, presets, cloud: { accounts: {} } } });
  stores.useAppStore.setState({ userPresets: await stores.loadUserPresets(), modelFile: null });
  const app = stores.useAppStore.getState;
  await globalThis.__app.loadVendors(['BBL']);
  await stores.withPrinterProfileSelection({ printer: machine.printer });
  await app().selectUserPreset(kind, 'Mine');
  assert.equal(app().engineError, null);
  const stored = async (name = 'Mine') => (await stores.loadUserPresets()).find(p => p.name === name).values;
  const scope = kind === 'process' ? 'print' : kind;
  return { app, stores, stored, edit: async (key, value, index) => {
    await app().applyOptionChange(key, value, scope, index, kind === 'filament' ? 0 : undefined);
    assert.equal(app().engineError, null);
  } };
}
const system = async (kind, name, key) => (await core.call('getPresetConfig', { kind, name }))[key];

for (const [kind, machine, key, values, shown, edited, saved] of [
  ['filament', X1C, 'filament_max_volumetric_speed', '33,45', '33', '30', '30,45'],
  ['filament', H2D, 'filament_max_volumetric_speed', '33,45,38', '33', '30', '30,45,38'],
  ['process', X1C, 'outer_wall_speed', '150,160', '150', '140', '140,160'],
  ['process', H2D, 'outer_wall_speed', '60,61,62,70,71,72,73', '60,70', ['80', 1], '60,61,62,80,71,72,73'],
  ['printer', X1C, 'machine_max_speed_x', '400,150,410,160', '400,150', ['390', 0], '390,150,410,160'],
]) test(`${machine.printer}, ${kind}: a list of the preset is stored word for word, and an edit changes the value of its nozzle`, async () => {
  const { app, stored, edit } = await start(machine, kind, { [key]: values });
  assert.equal(app().currentConfig[key], shown);
  await app().duplicateUserPresetAction(kind, 'Mine', 'Copy');
  assert.deepEqual(await stored('Copy'), { [key]: values }, 'a copy');
  await app().saveCurrentUserPreset(kind, 'Copy');
  assert.deepEqual(await stored('Copy'), { [key]: values }, 'a save without edits');
  const other = kind === 'process' ? ['wall_loops', '4'] : kind === 'filament' ? ['filament_cost', '31'] : ['printable_height', '200'];
  await edit(...other);
  await app().saveCurrentUserPreset(kind, 'Copy');
  assert.equal((await stored('Copy'))[key], values, 'a save of something else');
  await edit(key, ...[edited].flat());
  await app().saveCurrentUserPreset(kind, 'Copy');
  assert.equal((await stored('Copy'))[key], saved);
  assert.deepEqual(await stored(), { [key]: values }, 'the original');
});

test('an edit for one nozzle keeps what another tab saved for the other one, in the preset and in a copy', async () => {
  for (const [kind, key, values, edited, other, saved] of [
    ['process', 'outer_wall_speed', '60,61,62,70,71,72,73', ['80', 1], '44,61,62,70,71,72,73', '44,61,62,80,71,72,73'],
    ['printer', 'retraction_length', '0.8,0.8,0.8,0.8,0.8,0.8,0.8', ['0.6', 0], '0.8,0.8,0.8,0.5,0.8,0.8,0.8', '0.6,0.8,0.8,0.5,0.8,0.8,0.8']
  ]) for (const name of ['Mine', 'Copy']) {
    const { app, stores, stored, edit } = await start(H2D, kind, { [key]: values });
    await edit(key, ...edited);
    await stores.transactPresetStorage(state => { state.presets[0].values[key] = other; });
    await app().applyUserPresets(await stores.loadUserPresets());
    await app().saveCurrentUserPreset(kind, name);
    assert.deepEqual(await stored(name), { [key]: saved });
  }
});

test('a value that is back at the one of the system preset leaves only with the values of all nozzles', async () => {
  const key = 'filament_max_volumetric_speed', base = await system('filament', H2D.filament, key);
  const [first, ...rest] = base.split(',');
  for (const [values, saved] of [[['33', ...rest].join(','), undefined], [`33,45,${rest.at(-1)}`, `${first},45,${rest.at(-1)}`], ['33', undefined]]) {
    const { app, stored, edit } = await start(H2D, 'filament', { [key]: values, filament_cost: '31' });
    await edit(key, first);
    await app().saveCurrentUserPreset('filament', 'Mine');
    assert.deepEqual(await stored(), { ...(saved && { [key]: saved }), filament_cost: '31' }, values);
  }
});

test('a new preset gets the values of the other nozzles from the system preset', async () => {
  const { app, stored, edit } = await start(H2D, 'filament', {});
  const key = 'filament_max_volumetric_speed', [, ...rest] = (await system('filament', H2D.filament, key)).split(',');
  await app().chooseFilament(H2D.filament, 0);
  await edit(key, '19');
  await app().saveCurrentUserPreset('filament', 'New');
  assert.deepEqual(await stored('New'), { [key]: ['19', ...rest].join(',') });
});
