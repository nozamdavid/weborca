/** Saving one preset in two tabs, and the printer bundle for desktop: the real stores over the real engine. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startStores, loadStores, removeStores, realEngine } from './lib/storeHarness.mjs';

const V24 = 'Voron 2.4 300 0.4 nozzle';
const PLA = 'Generic PLA @System';
const STANDARD = '0.20mm Standard @Voron';
const systemBase = { process: STANDARD, filament: PLA, printer: V24 };
let core;
after(async () => { core?.dispose(); await removeStores(); });
const preset = (kind, name, inherits, values = {}) => ({ kind, name, inherits, values });

async function start(userPresets) {
  core ??= await realEngine();
  const stores = await startStores({}, core, { orca_user_presets: { version: 2, updatedAt: 1, presets: userPresets, cloud: { accounts: {} } } });
  stores.useAppStore.setState({ userPresets: await stores.loadUserPresets(), modelFile: null });
  const stored = async name => (await stores.loadUserPresets()).find(p => p.name === name);
  const app = stores.useAppStore.getState;
  /** Brings what another tab or a pull stored onto the screen. */
  const refresh = async () => app().applyUserPresets(await stores.loadUserPresets());
  return { ...stores, app, stored, refresh };
}
/** An edited value as it is stored: a filament also has values for the nozzles this printer does not have. */
const asStored = async (kind, key, value) => kind !== 'filament' ? value
  : [value, ...(await core.call('getPresetConfig', { kind, name: PLA }))[key].split(',').slice(1)].join(',');
/** The same preset open in a second tab. Both share the engine here, so each edit is put back before the other tab works. */
async function secondTab(app) {
  const other = await loadStores();
  other.useAppStore.setState(Object.fromEntries(Object.entries(app()).filter(([, value]) => typeof value !== 'function')));
  return other.useAppStore.getState;
}

for (const [kind, scope, name, values, first, second] of [
  ['process', 'print', 'Draft', { wall_loops: '5', layer_height: '0.2000' }, ['wall_loops', '8'], ['layer_height', '0.14']],
  ['filament', 'filament', 'Mine', { nozzle_temperature: '215', filament_flow_ratio: '0.9500' }, ['nozzle_temperature', '230'], ['filament_flow_ratio', '0.97']],
  ['printer', 'printer', 'My printer', { printable_height: '200', retract_lift_below: '0' }, ['printable_height', '180'], ['retract_lift_below', '3']],
]) test(`${kind}: edits of two tabs to one preset are both kept`, async () => {
  const { app, stored } = await start([preset(kind, name, systemBase[kind], values)]);
  await app().selectUserPreset(kind, name, 0);
  assert.equal(app().engineError, null);
  const tab = await secondTab(app);
  await app().applyOptionChange(...first, scope, undefined, 0);
  await app().saveCurrentUserPreset(kind, name);
  // The second tab has its own engine in a browser; here its values are set again.
  await tab().selectUserPreset(kind, name, 0);
  await tab().applyOptionChange(...second, scope, undefined, 0);
  await tab().saveCurrentUserPreset(kind, name);
  const saved = await stored(name);
  assert.equal(saved.values[first[0]].split(',')[0], first[1], 'the first tab');
  assert.equal(saved.values[second[0]].split(',')[0], second[1], 'the second tab');
});

for (const [kind, scope, key, parent, own, remote, [edited, value]] of [
  ['process', 'print', 'wall_loops', '3', '5', '9', ['layer_height', '0.14']],
  ['printer', 'printer', 'printable_height', '180', '201', '220', ['retract_lift_below', '3']],
  ['filament', 'filament', 'nozzle_temperature', '215', '219', '228', ['filament_flow_ratio', '0.97']],
]) {
  const slot = kind === 'filament' ? 1 : 0;
  /** A child of a user preset, selected and then changed by the cloud. */
  const child = async (values, change) => {
    const stores = await start([preset(kind, 'Base', systemBase[kind], { [key]: parent }), preset(kind, 'Child', 'Base', values)]);
    if (slot) await stores.app().addFilamentSlot(PLA);
    await stores.app().selectUserPreset(kind, 'Child', slot);
    if (slot) stores.useAppStore.setState({ activeFilamentSlot: slot });
    if (change) {
      await stores.transactPresetStorage(state => change(...state.presets));
      await stores.refresh();
    }
    return stores;
  };
  const save = async ({ app, stored }, ...option) => {
    await app().applyOptionChange(...option, scope, undefined, slot);
    await app().saveCurrentUserPreset(kind, 'Child');
    return [(await stored('Child')).values, app().currentConfig[key].split(',').at(-1)];
  };

  test(`${kind}: a save does not bring back a setting that the cloud removed, nor freeze an old one of the parent`, async () => {
    const removed = await child({ [key]: own }, (_, preset) => { delete preset.values[key]; });
    const saved = { [edited]: await asStored(kind, edited, value) };
    assert.deepEqual(await save(removed, edited, value), [saved, parent]);
    const changed = await child({}, base => { base.values[key] = remote; });
    assert.deepEqual(await save(changed, edited, value), [saved, remote]);
  });

  test(`${kind}: a setting put back to the value it inherits leaves the preset`, async () => {
    assert.deepEqual(await save(await child({ [key]: own }), key, parent), [{}, parent]);
    const stores = await child({ [edited]: value });
    const { value: system } = await core.call('getOption', { key: edited, baseline: true, ...(slot && { filamentIndex: slot }) });
    assert.deepEqual(await save(stores, edited, system), [{}, parent]);
  });
}

test('a value the cloud brought while the preset was open is kept', async () => {
  const { app, stored, transactPresetStorage, refresh } = await start([preset('process', 'Draft', STANDARD, { wall_loops: '5', layer_height: '0.2' })]);
  await app().selectUserPreset('process', 'Draft');
  await transactPresetStorage(state => { state.presets[0].values.wall_loops = '3'; state.presets[0].values.brim_width = '6'; });
  await refresh();
  assert.equal(app().currentConfig.wall_loops, '5', 'the screen keeps what it shows');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  await app().saveCurrentUserPreset('process', 'Draft');
  assert.deepEqual((await stored('Draft')).values, { wall_loops: '3', layer_height: '0.14', brim_width: '6' });
  assert.equal(app().currentConfig.wall_loops, '3');
});

test('a preset renamed in another tab is saved under its new name', async () => {
  const { app, loadUserPresets } = await start([preset('process', 'Draft', STANDARD, { wall_loops: '5' })]);
  await app().selectUserPreset('process', 'Draft');
  const tab = await secondTab(app);
  await app().renameUserPresetAction('process', 'Draft', 'New');
  await tab().applyOptionChange('layer_height', '0.14', 'print');
  await tab().saveCurrentUserPreset('process', 'Draft');
  assert.deepEqual((await loadUserPresets()).map(p => [p.name, p.values]), [['New', { wall_loops: '5', layer_height: '0.14' }]]);
  assert.deepEqual([tab().selectedProcess, tab().selectedUserPresets.process?.values, tab().engineError], ['New', (await loadUserPresets())[0].values, null]);
});

test('actions of a stale tab never reach another preset that took the name', async () => {
  const { app, loadUserPresets } = await start([preset('process', 'Fast', STANDARD, { wall_loops: '5' })]);
  await app().selectUserPreset('process', 'Fast');
  const tab = await secondTab(app);
  await app().renameUserPresetAction('process', 'Fast', 'New');
  await app().duplicateUserPresetAction('process', STANDARD, 'Fast');
  await tab().deleteUserPresetAction('process', 'Fast');
  assert.deepEqual((await loadUserPresets()).map(p => p.name), ['Fast'], 'it deletes the one it showed');
  const before = await loadUserPresets();
  for (const [action, ...names] of [['renameUserPresetAction', 'New', 'Newer'], ['duplicateUserPresetAction', 'New', 'Copy'], ['deleteUserPresetAction', 'New']]) {
    const again = await secondTab(app);
    if (action === 'duplicateUserPresetAction') await again().chooseProcess(STANDARD);
    await assert.rejects(again()[action]('process', ...names), /'New' was deleted in another tab/);
    assert.deepEqual(await loadUserPresets(), before);
    assert.deepEqual(again().userPresets, before, 'its list is up to date afterwards');
  }
});

test('a preset that another tab deleted is not saved, and its settings stay as edits of the system preset', async () => {
  const { app, stored, loadUserPresets, deleteUserPreset } = await start([preset('process', 'Base', STANDARD, { wall_loops: '5' }), preset('process', 'Draft', 'Base', { brim_width: '4' })]);
  await app().selectUserPreset('process', 'Draft');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  await deleteUserPreset(await stored('Draft'));
  const message = "'Draft' was deleted in another tab. Your settings are kept. Save them under a new name.";
  await assert.rejects(app().saveCurrentUserPreset('process', 'Draft'), { message });
  assert.equal(app().engineError, message);
  assert.deepEqual((await loadUserPresets()).map(p => p.name), ['Base']);
  assert.deepEqual([app().selectedProcess, app().selectedUserPresets.process, app().userPresets.map(p => p.name)], [STANDARD, undefined, ['Base']]);
  const own = { wall_loops: '5', brim_width: '4', layer_height: '0.14' };
  for (const [key, value] of Object.entries(own)) assert.equal(app().currentConfig[key], value);
  await app().saveCurrentUserPreset('process', 'New');
  const { inherits, values } = await stored('New');
  assert.deepEqual([inherits, values, app().selectedProcess, app().engineError], [STANDARD, own, 'New', null]);
});

test('a filament that another tab deleted can be saved under a new name at once', async () => {
  const { useAppStore, app, stored, loadUserPresets, deleteUserPreset } = await start([preset('filament', 'Mine', PLA, { nozzle_temperature: '215' })]);
  await app().addFilamentSlot(PLA);
  await app().selectUserPreset('filament', 'Mine', 1);
  useAppStore.setState({ activeFilamentSlot: 1 });
  await app().applyOptionChange('filament_flow_ratio', '0.97', 'filament', undefined, 1);
  await deleteUserPreset(await stored('Mine'));
  await app().saveCurrentUserPreset('filament', 'New');
  assert.deepEqual((await loadUserPresets()).map(p => p.name), ['New']);
  assert.deepEqual((await stored('New')).values, { nozzle_temperature: await asStored('filament', 'nozzle_temperature', '215'), filament_flow_ratio: await asStored('filament', 'filament_flow_ratio', '0.97') });
  assert.deepEqual([app().selectedFilaments, app().engineError], [[PLA, 'New'], null]);
});

for (const [how, bring] of [
  ['a refresh', ({ refresh }) => refresh()],
  ['the import of another preset', ({ app }) => app().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [preset('process', 'Unrelated', STANDARD, { brim_width: '3' })] })],
]) test(`edits follow their preset when ${how} brings its new name and another preset with the old one`, async () => {
  const stores = await start([preset('process', 'Draft', STANDARD, { wall_loops: '5' })]);
  const { app, stored, renameUserPreset, saveUserPreset } = stores;
  await app().selectUserPreset('process', 'Draft');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  await renameUserPreset(await stored('Draft'), 'New');
  await saveUserPreset(preset('process', 'Draft', STANDARD, { wall_loops: '7' }));
  await bring(stores);
  assert.deepEqual([app().selectedProcess, app().currentConfig.wall_loops, app().currentConfig.layer_height], ['New', '5', '0.14']);
  await app().saveCurrentUserPreset('process', app().selectedProcess);
  assert.deepEqual((await stored('New')).values, { wall_loops: '5', layer_height: '0.14' });
  assert.deepEqual((await stored('Draft')).values, { wall_loops: '7' });
});

test('edits are compared with the system preset they were made over, also after the cloud changed parent, name and settings', async () => {
  const { app, stored, refresh, transactPresetStorage } = await start([preset('process', 'Draft', STANDARD, { layer_height: '0.24', wall_loops: '5' })]);
  const fine = app().processes.find(p => p.name.startsWith('0.12mm')).name;
  await app().selectUserPreset('process', 'Draft');
  await transactPresetStorage(({ presets: [draft] }) => { draft.name = 'New'; draft.inherits = fine; draft.values.wall_loops = '7'; });
  await refresh();
  assert.equal(app().currentConfig.wall_loops, '5', 'the screen keeps what it shows');
  await app().applyOptionChange('layer_height', '0.2', 'print');
  await app().saveCurrentUserPreset('process', 'New');
  assert.deepEqual((await stored('New')).values, { layer_height: '0.2', wall_loops: '7' }, 'only the edit is saved, though its value was that of the old parent');
  assert.deepEqual([app().currentConfig.layer_height, app().currentConfig.wall_loops], ['0.2', '7']);
});

test('an import that overwrites the selected preset leaves the screen and its edits as they are', async () => {
  const cloudRef = { accountId: 'alice', id: 'one' };
  const { app, stored } = await start([{ ...preset('process', 'Draft', STANDARD, { wall_loops: '5' }), cloudRef }]);
  await app().selectUserPreset('process', 'Draft');
  const { id } = await stored('Draft');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  await app().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [preset('process', 'Draft', STANDARD, { wall_loops: '7' })] });
  assert.deepEqual(await stored('Draft'), { ...preset('process', 'Draft', STANDARD, { wall_loops: '7' }), id, cloudRef });
  assert.deepEqual([app().selectedProcess, app().currentConfig.wall_loops, app().currentConfig.layer_height], ['Draft', '5', '0.14']);
  await app().saveCurrentUserPreset('process', 'Draft');
  assert.deepEqual((await stored('Draft')).values, { wall_loops: '7', layer_height: '0.14' });
});

test('a copy of the selected preset has the parent that another tab renamed', async () => {
  const { app, stored, renameUserPreset } = await start([preset('process', 'Base', STANDARD, { wall_loops: '7' }), preset('process', 'Draft', 'Base', { brim_width: '3' })]);
  await app().selectUserPreset('process', 'Draft');
  await renameUserPreset(await stored('Base'), 'Moved');
  await app().duplicateUserPresetAction('process', 'Draft', 'Copy');
  assert.deepEqual([(await stored('Copy')).inherits, app().selectedProcess, app().currentConfig.wall_loops, app().engineError], ['Moved', 'Copy', '7', null]);
  // Deleting it selects the parent, by the name that has now.
  await renameUserPreset(await stored('Moved'), 'Again');
  await app().deleteUserPresetAction('process', 'Copy');
  assert.deepEqual([app().selectedProcess, app().currentConfig.brim_width === '3', app().processOverrides.wall_loops], ['Again', false, '7']);
});

test('a copy has the unsaved edits of the selected preset, and what its parents saved stays with them', async () => {
  const { app, stored } = await start([preset('process', 'Base', STANDARD, { wall_loops: '3' }), preset('process', 'Child', 'Base', { brim_width: '4' })]);
  await app().selectUserPreset('process', 'Child');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  await app().duplicateUserPresetAction('process', 'Child', 'Copy');
  const { inherits, values } = await stored('Copy');
  assert.deepEqual([inherits, values], ['Base', { brim_width: '4', layer_height: '0.14' }]);
  await app().duplicateUserPresetAction('process', 'Base', 'Base copy');
  assert.deepEqual((await stored('Base copy')).values, { wall_loops: '3' });
});

test('settings of an opened project that belong to no preset stay out of a saved one', async () => {
  const { app, stored } = await start([preset('process', 'Draft', STANDARD, { wall_loops: '5' })]);
  await app().selectUserPreset('process', 'Draft');
  // Opening a project puts these among the edits of the process.
  await app().applyOptionChange('filament_multi_colour', '#112233', 'print');
  await app().applyOptionChange('layer_height', '0.14', 'print');
  assert.equal(app().engineError, null);
  assert.equal(app().processOverrides.filament_multi_colour, '#112233');
  await app().saveCurrentUserPreset('process', 'Draft');
  assert.deepEqual((await stored('Draft')).values, { wall_loops: '5', layer_height: '0.14' });
});

test('the printer bundle includes a process based on another user process', async () => {
  const { app } = await start([preset('printer', 'Mine', V24, { printable_height: '180' }), preset('process', 'Base', STANDARD, { wall_loops: '7' }),
    preset('process', 'Fast', 'Base', { layer_height: '0.28' })]);
  const { presets } = await parse(await app().exportDesktopArchiveAction('printer', 'Mine'));
  assert.deepEqual(presets, ['Mine', 'Base', 'Fast']);
});

test('the printer bundle leaves out a process that does not fit, also when a filament with its name does', async () => {
  const { app } = await start([preset('printer', 'Mine', V24), preset('process', 'Common', STANDARD, { compatible_printers: 'Other' }),
    preset('filament', 'Common', PLA, { nozzle_temperature: '214' })]);
  const { kinds } = await parse(await app().exportDesktopArchiveAction('printer', 'Mine'));
  assert.deepEqual(kinds, ['machine', 'filament']);
});
async function parse(archive) {
  const { unzipSync, strFromU8 } = await import('../../app/node_modules/fflate/esm/index.mjs');
  const files = Object.entries(unzipSync(archive)).filter(([path]) => path !== 'bundle_structure.json').map(([, data]) => JSON.parse(strFromU8(data)));
  return { presets: files.map(file => file.name), kinds: files.map(file => file.type) };
}
