/** Preset archives between the app and desktop: exports are read here the way desktop's importer does, with its loader. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { strFromU8, strToU8, unzipSync, zipSync } from '../../app/node_modules/fflate/esm/index.mjs';
import { startStores, removeStores, realEngine } from './lib/storeHarness.mjs';

const V24 = 'Voron 2.4 300 0.4 nozzle';
const PLA = 'Generic PLA @System';
const STANDARD = '0.20mm Standard @Voron';
const START = 'G28 ; home\\nM117 \\"hi\\"\\nM104 S200';

let core;
after(async () => { core?.dispose(); await removeStores(); });

const preset = (kind, name, inherits, values = {}) => ({ kind, name, inherits, values });
async function start(userPresets = []) {
  core ??= await realEngine();
  const { useAppStore } = await startStores({}, core, {
    ...(userPresets.length && { orca_user_presets: { version: 2, updatedAt: 1, presets: userPresets, cloud: { accounts: {} } } }) });
  useAppStore.setState({ userPresets, modelFile: null });
  return useAppStore.getState;
}
const json = data => JSON.parse(strFromU8(data));
const archiveOf = files => zipSync(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, strToU8(JSON.stringify(content))])));

/** PresetBundle::import_json_presets: which presets desktop takes from an archive, and with which values. */
async function desktopImport(archive) {
  const names = {}, imported = [], skipped = [], stored = new Set();
  for (const kind of ['printer', 'process', 'filament'])
    names[kind] = new Set((await core.call('listPresets', { kind, compatibleOnly: false })).map(p => p.name));
  const temp = {};
  for (const [path, data] of Object.entries(unzipSync(archive))) {
    const file = path.split(/[/\\]/).at(-1);
    if (file === 'bundle_structure.json') continue;
    assert.ok(!(file in temp), `${file} is extracted twice into one folder`);
    temp[file] = strFromU8(data);
  }
  for (const text of Object.values(temp)) {
    const { name, version, inherits = '' } = JSON.parse(text);
    const { config } = await core.call('parsePreset', { format: 'json', text });
    const kind = 'printer_settings_id' in config ? 'printer' : 'print_settings_id' in config ? 'process' : 'filament_settings_id' in config ? 'filament' : null;
    const usable = /^\d+\.\d+\.\d+/.test(version) && kind && !/[<>:"/\\|?*]|^\.+$/.test(name) && (!inherits || names[kind].has(inherits));
    if (usable) imported.push({ kind, name, inherits, values: config }); else skipped.push(name);
    // Desktop stores each preset in a file with its name, which Windows and macOS compare without letter case.
    const file = `${kind}/${/\.json$/i.test(name) ? name : `${name}.json`}`.toLowerCase();
    assert.ok(!stored.has(file), `${file} is stored twice`);
    stored.add(file);
  }
  return { imported, skipped };
}

test('desktop takes every exported preset, with its name, base and values', async () => {
  const app = await start([
    preset('process', 'Draft', STANDARD, { wall_loops: '7', layer_height: '0.24' }),
    preset('process', 'Fine draft', 'Draft', { layer_height: '0.12' }),
    preset('process', 'bundle_structure', STANDARD, { wall_loops: '4' }),
    preset('process', '50% / fast', 'Draft', {}),
    preset('process', '50% - fast', STANDARD, { wall_loops: '3' }),
    preset('filament', 'Draft', PLA, { nozzle_temperature: '246', filament_start_gcode: '"M106; fan\\nM107"' }),
    preset('filament', 'From scratch', '', { filament_type: 'PETG' }),
    preset('printer', '印刷/東京', V24, { machine_start_gcode: START, printable_height: '180', nozzle_diameter: '0.6', print_host: '10.0.0.1', printhost_apikey: 'synthetic' }),
  ]);
  const archive = await app().exportDesktopArchiveAction('all');
  const { imported, skipped } = await desktopImport(archive);
  assert.deepEqual(skipped, []);
  assert.deepEqual(imported.map(({ kind, name, inherits }) => [kind, name, inherits]), [
    ['process', 'Draft', STANDARD], ['process', 'Fine draft', STANDARD], ['process', 'bundle_structure', STANDARD],
    ['process', '50% - fast (2)', STANDARD], ['process', '50% - fast', STANDARD],
    ['filament', 'Draft', PLA], ['filament', 'From scratch', ''], ['printer', '印刷-東京', V24]]);
  const values = (kind, name) => imported.find(p => p.kind === kind && p.name === name).values;
  assert.deepEqual([values('process', 'Fine draft').wall_loops, values('process', 'Fine draft').layer_height], ['7', '0.12'], 'desktop keeps one level, so the values of a user base are included');
  assert.equal(values('process', '50% - fast (2)').wall_loops, '7');
  assert.equal(values('filament', 'Draft').nozzle_temperature, '246');
  assert.equal(values('filament', 'Draft').filament_start_gcode, '"M106; fan\\nM107"');
  assert.match(values('filament', 'Draft').filament_settings_id, /^"?Draft"?$/);
  assert.equal(values('printer', '印刷-東京').machine_start_gcode, START, 'lines and quotes of the start G-code');
  assert.equal(values('printer', '印刷-東京').nozzle_diameter, '0.6');
  assert.ok(!strFromU8(archive).includes('synthetic') && !('print_host' in values('printer', '印刷-東京')), 'connection details stay here');
});

test('printer and filament bundles list the files they contain', async () => {
  const stored = [preset('printer', 'Mine / 2', V24, { printable_height: '180' }), preset('process', 'Base', STANDARD, { wall_loops: '7' }),
    preset('filament', 'My/PLA', PLA, { nozzle_temperature: '211' })];
  const child = preset('filament', 'My/PLA hot', 'My/PLA', { filament_flow_ratio: '0.97' });
  for (const [type, name, users, presets] of [['printer', 'Mine / 2', stored, ['Mine - 2', 'My-PLA', 'Base']], ['filament', 'My/PLA hot', [...stored, child], ['My-PLA hot']]]) {
    const app = await start(users);
    const archive = await app().exportDesktopArchiveAction(type, name);
    const { imported, skipped } = await desktopImport(archive);
    assert.deepEqual([imported.map(p => p.name), skipped], [presets, []]);
    assert.deepEqual(imported.filter(p => p.kind === 'filament').map(p => [p.inherits, p.values.nozzle_temperature]), [[PLA, '211']]);
    const files = unzipSync(archive), structure = json(files['bundle_structure.json']);
    const listed = type === 'printer' ? [structure.printer_config, structure.filament_config, structure.process_config].flat()
      : structure.printer_vendor.flatMap(vendor => vendor.filament_path);
    assert.deepEqual(listed.sort(), Object.keys(files).filter(path => path !== 'bundle_structure.json').sort());
    assert.equal(structure.printer_preset_name ?? structure.filament_name, presets[0]);
  }
});

test('the app reads its own archives back', async () => {
  const printer = preset('printer', 'Mine', V24, { machine_start_gcode: START, printable_height: '180' });
  const presets = [printer, preset('process', 'bundle_structure', STANDARD, { wall_loops: '4' }), preset('filament', 'Mine', PLA, { nozzle_temperature: '211' })];
  const archive = await (await start(presets))().exportDesktopArchiveAction('all');
  const app = await start();
  await app().importPresetBundleAction(archive);
  assert.deepEqual(app().userPresets.map(({ kind, name, inherits, values }) => ({ kind, name, inherits, values })), presets);

  // Earlier exports used the names as file names, had no settings id and held the G-code as option text.
  const type = { printer: 'machine', process: 'process', filament: 'filament' };
  const older = archiveOf(Object.fromEntries(presets.map(({ kind, name, inherits, values }) =>
    [`${kind}/${name}.json`, { name, type: type[kind], from: 'User', inherits, version: '1.0.0.0', ...values }])));
  const again = await start();
  await again().importPresetBundleAction(older);
  assert.deepEqual(again().userPresets.map(({ kind, name, inherits, values }) => ({ kind, name, inherits, values })), presets);
});

test('archives written by desktop are read whole', async () => {
  const filament = { from: 'User', inherits: PLA, name: 'My PLA', version: '2.3.1.10', filament_settings_id: ['My PLA'], nozzle_temperature: ['215'] };
  const app = await start();
  // A filament bundle repeats the filament for every vendor. A preset made from a bundle's preset names it with the bundle.
  await app().importPresetBundleAction(archiveOf({
    'bundle_structure.json': { version: '', bundle_id: 'offline_My PLA_1', bundle_type: 'filament config bundle', filament_name: 'My PLA',
      printer_vendor: [{ vendor: 'Voron', filament_path: ['Voron/My PLA.json'] }, { vendor: 'BBL', filament_path: ['BBL/My PLA.json'] }] },
    'Voron/My PLA.json': filament, 'BBL/My PLA.json': filament,
    'Voron/Child.json': { ...filament, name: 'Child', filament_settings_id: ['Child'], inherits: '_local/offline_1/My PLA' },
  }), 'rename');
  assert.deepEqual(app().userPresets.map(p => [p.kind, p.name, p.inherits]), [['filament', 'My PLA', PLA], ['filament', 'Child', 'My PLA']]);
  assert.equal(app().userPresets[0].values.nozzle_temperature, '215');

  await app().importPresetBundleAction(archiveOf({
    'bundle_structure.json': { version: '', bundle_id: 'offline_Mine_1', bundle_type: 'printer config bundle', printer_preset_name: 'Mine',
      printer_config: ['printer/Mine.json'], filament_config: [], process_config: ['process/Fast.json'] },
    'printer/Mine.json': { from: 'User', inherits: V24, name: 'Mine', version: '2.3.1.10', printer_settings_id: 'Mine', machine_start_gcode: 'G28\nM104 S200' },
    'process/Fast.json': { from: 'User', inherits: STANDARD, name: 'Fast', version: '2.3.1.10', print_settings_id: 'Fast', wall_loops: '2' },
  }));
  const mine = app().userPresets.find(p => p.kind === 'printer');
  assert.deepEqual([mine.name, mine.inherits, mine.values.machine_start_gcode], ['Mine', V24, 'G28\\nM104 S200']);
  assert.equal(app().userPresets.find(p => p.kind === 'process').values.wall_loops, '2');
});

test('every preset keeps its own file on desktop', async () => {
  const names = ['Fast.json', 'Fast', 'FAST', 'A/B.json', 'A-B', '..'];
  const app = await start([...names.map((name, i) => preset('process', name, STANDARD, { wall_loops: String(i + 2) })), preset('filament', 'Fast', PLA)]);
  const { imported, skipped } = await desktopImport(await app().exportDesktopArchiveAction('all'));
  assert.deepEqual(skipped, []);
  assert.deepEqual(imported.map(p => [p.name, p.values.wall_loops]).slice(0, 6),
    [['Fast.json', '2'], ['Fast (2)', '3'], ['FAST (3)', '4'], ['A-B.json (2)', '5'], ['A-B', '6'], ['-', '7']]);
  assert.equal(imported[6].name, 'Fast');
});

test('presets still fit a printer and a process whose names an export changed', async () => {
  const app = await start([preset('printer', 'My / Printer', V24, { printable_height: '180' }), preset('process', 'Fast / fine', STANDARD, { compatible_printers: '"My / Printer";Other' }),
    preset('filament', 'Mine', PLA, { compatible_printers: '"My / Printer"' }), preset('filament', 'Fine', PLA, { compatible_prints: '"Fast / fine"' })]);
  const archive = await app().exportDesktopArchiveAction('printer', 'My / Printer');
  const { imported } = await desktopImport(archive);
  const values = kind => imported.find(p => p.kind === kind).values;
  assert.deepEqual([values('process').compatible_printers, values('filament').compatible_printers], ['"My - Printer";Other', '"My - Printer"']);
  // A filament exported by itself refers to the printer by the name that one gets in its own export.
  const [alone] = (await desktopImport(await app().exportDesktopArchiveAction('filament', 'Mine'))).imported;
  assert.equal(alone.values.compatible_printers, '"My - Printer"');
  const all = (await desktopImport(await app().exportDesktopArchiveAction('all'))).imported;
  assert.equal(all.find(p => p.name === 'Fine').values.compatible_prints, '"Fast - fine"');
  const again = await start();
  await again().importPresetBundleAction(archive);
  const second = await desktopImport(await again().exportDesktopArchiveAction('printer', 'My - Printer'));
  assert.deepEqual(second.imported.map(p => p.name), ['My - Printer', 'Mine', 'Fine', 'Fast - fine']);
});

test('a parent whose own name looks like one in a desktop bundle is found', async () => {
  const file = (name, inherits, values) => ({ name, type: 'process', from: 'User', inherits, version: '1.0.0.0', ...values });
  const archive = archiveOf({ 'process/1.json': file('Child', '_local/x/Base', { layer_height: '0.19' }), 'process/2.json': file('_local/x/Base', STANDARD, { wall_loops: '2' }) });
  const app = await start();
  await app().importPresetBundleAction(archive);
  assert.deepEqual(app().userPresets.map(p => [p.name, p.inherits]), [['Child', '_local/x/Base'], ['_local/x/Base', STANDARD]]);
  // The parent can also be stored already.
  const stored = await start([preset('process', '_local/x/Base', STANDARD, { wall_loops: '2' })]);
  await stored().importPresetBundleAction(archiveOf({ 'process/1.json': file('Child', '_local/x/Base', { layer_height: '0.19' }) }));
  assert.equal(stored().userPresets[1].inherits, '_local/x/Base');
});

test('a preset with the name of its system preset is renamed on import and keeps that parent', async () => {
  const app = await start();
  await app().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [
    preset('process', STANDARD, STANDARD, { wall_loops: '5' }), preset('process', 'Child', STANDARD)] }, 'rename');
  assert.deepEqual(app().userPresets.map(p => [p.name, p.inherits]), [[`${STANDARD} (Custom)`, STANDARD], ['Child', `${STANDARD} (Custom)`]]);
});

test('an archive with anything but presets leaves the stored ones as they are', async () => {
  const mine = [preset('process', 'Mine', STANDARD, { wall_loops: '7' }), preset('filament', 'Mine', PLA, { nozzle_temperature: '211' })];
  const good = { name: 'Other', type: 'process', inherits: STANDARD, wall_loops: '3' };
  for (const [files, error] of [
    [{ 'Mine.json': {} }, /"Mine" is not a valid preset: it has no settings/],
    [{ 'Mine.json': { color: 'red', wall_count: '3' } }, /no settings/],
    [{ 'Mine.json': { name: 'Mine', type: 'process', wall_loops: 8 } }, /"wall_loops" is not a text or a list of texts/],
    [{ 'Mine.json': { name: 'Mine', wall_loops: {} } }, /"wall_loops"/],
    [{ 'Mine.json': { name: 'Mine', filament_settings_id: ['Mine'], nozzle_temperature: [220] } }, /"nozzle_temperature"/],
    [{ 'Mine.json': { name: 'Mine', inherits: 9, wall_loops: '3' } }, /"inherits"/],
    [{ 'Mine.json': { name: 'Mine', type: 'machine_model', nozzle_diameter: '0.4' } }, /"machine_model" is not a type of preset/],
    [{ 'Mine.json': { name: 'Mine', type: 'process', inherits: 'Mine' } }, /'Mine' inherits from itself/],
    [{ 'a.json': { name: 'A', type: 'process', inherits: 'B' }, 'b.json': { name: 'B', type: 'process', inherits: 'A' } }, /inherits from itself/],
    ...[[['2', '3'], /^Error: Mine\.json: "Mine" is not a valid preset: "wall_loops" has 2 values/], [[], /"wall_loops" has 0 values/], ['', /wall_loops/], ['230junk', /wall_loops/], ['2,3', /wall_loops/]]
      .map(([wall_loops, error]) => [{ 'Mine.json': { name: 'Mine', type: 'process', inherits: STANDARD, wall_loops } }, error]),
    [{ 'Mine.json': { name: 'Mine', type: 'process', inherits: STANDARD, seam_position: 'nowhere' } }, /seam_position/],
    [{ 'Mine.json': { name: 'Mine', type: 'process', inherits: STANDARD, wall_count: '3' } }, /no settings that are known here, only wall_count/],
  ]) {
    const app = await start(mine);
    await assert.rejects(app().importPresetBundleAction(archiveOf({ 'Other.json': good, ...files })), error, JSON.stringify(files));
    assert.deepEqual(app().userPresets, mine);
    assert.deepEqual(JSON.parse(localStorage.getItem('orca_user_presets')).presets, mine);
  }
  const app = await start(mine);
  await assert.rejects(app().importPresetBundleAction(zipSync({ 'Mine.ini': strToU8('[notes]\ncolor = red\n') })), /no settings/);
  await assert.rejects(app().importPresetBundleAction('color = red'), /no settings/);
  await assert.rejects(app().importPresetBundleAction('[print:Mine]\nwrongkey = 7'), /only wrongkey/);
  await assert.rejects(app().importPresetBundleAction('[print:]\nwall_loops = 7'), /no name/);
  await assert.rejects(app().importPresetBundleAction('[print:Mine]\nwall_loops = 7mm'), /"Mine".*wall_loops/);
  const bundle = values => ({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [preset('process', 'Mine', STANDARD, values)] });
  await assert.rejects(app().importPresetBundleAction(bundle({ wall_loops: 'bad' })), /"Mine".*wall_loops/);
  await assert.rejects(app().importPresetBundleAction(bundle({ wall_count: '3' })), /only wall_count/);
  assert.deepEqual(app().userPresets, mine);
});

test('files that vendors and older versions write are taken', async () => {
  const app = await start();
  // The names selected in a configuration file are no setting of its last preset.
  await app().importPresetBundleAction('[print:Mine]\ninherits = 0.20mm Standard @Voron\nwall_loops = 5\n[presets]\nprint = Other\n');
  await app().importPresetBundleAction(archiveOf({ 'PLA.json': { name: 'PLA', type: 'filament', inherits: PLA, temperature_vitrification: ['59.8'], nozzle_temperature: ['215.0'], compatible_printers: [] } }));
  await app().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [preset('printer', 'Two', V24, { nozzle_diameter: '0.4;0.6', printable_area: '0x0;300x0;300x300;0x300' })] });
  assert.deepEqual(app().userPresets.map(p => [p.name, p.values]), [['Mine', { wall_loops: '5' }],
    ['PLA', { temperature_vitrification: '59', nozzle_temperature: '215', compatible_printers: '' }], ['Two', { nozzle_diameter: '0.4,0.6', printable_area: '0x0,300x0,300x300,0x300' }]]);
});

test('presets still fit the printer and process they came with when those are renamed on import', async () => {
  const app = await start([preset('printer', 'Mine', V24, { printable_height: '100' }), preset('process', 'Fast', STANDARD)]);
  await app().importPresetBundleAction({ format: 'orcaslicer-web-preset-bundle', version: 1, presets: [
    preset('process', 'Fast', STANDARD, { compatible_printers: 'Mine;Other' }), preset('printer', 'Mine', V24, { printable_height: '180' }),
    preset('filament', 'My PLA', PLA, { compatible_printers: 'Mine', compatible_prints: 'Fast;Mine' })] }, 'rename');
  const values = name => app().userPresets.find(p => p.name === name).values;
  assert.deepEqual(values('Fast (Copy)'), { compatible_printers: '"Mine (Copy)";Other' });
  assert.deepEqual(values('My PLA'), { compatible_printers: '"Mine (Copy)"', compatible_prints: '"Fast (Copy)";Mine' }, 'by kind: no process Mine was renamed');
  const { imported } = await desktopImport(await app().exportDesktopArchiveAction('printer', 'Mine (Copy)'));
  assert.deepEqual(imported.map(p => p.name), ['Mine (Copy)', 'My PLA', 'Fast', 'Fast (Copy)'], 'and the one that fits every printer');
});

test('an import with too many presets starts no work in the engine, and one within limits a little at a time', async () => {
  let calls = 0, running = 0, peak = 0;
  const work = result => async () => { calls++; peak = Math.max(peak, ++running); await new Promise(resolve => setTimeout(resolve)); running--; return result; };
  const { useAppStore } = await startStores({ parsePreset: work({ config: { wall_loops: '2' } }), normalizeOptions: work({ options: { wall_loops: '2' }, errors: [] }) });
  const sections = (count, name) => strToU8(Array.from({ length: count }, (_, i) => `[print:${name} ${i}]\nwall_loops = 2`).join('\n'));
  const load = files => useAppStore.getState().importPresetBundleAction(zipSync(files));
  await assert.rejects(load({ 'a.ini': sections(1000, 'A'), 'b.ini': sections(1001, 'B') }), /2000 presets/);
  assert.equal(calls, 0);
  await load({ 'a.ini': sections(60, 'A') });
  assert.equal(useAppStore.getState().userPresets.length, 60);
  assert.ok(peak <= 8, `${peak} at once`);
});

test('an archive is only unpacked as far as it has presets, within limits', async () => {
  const good = strToU8(JSON.stringify({ name: 'Other', type: 'process', inherits: STANDARD, wall_loops: '3' }));
  /** Sets the unpacked size that the directory of a ZIP gives for its last file. */
  const claim = (archive, size) => {
    const view = new DataView(archive.buffer);
    let at = archive.length - 22;
    while (view.getUint32(at, true) !== 0x02014b50) at--;
    view.setUint32(at + 24, size, true);
    return archive;
  };
  const app = await start();
  await app().importPresetBundleAction(claim(zipSync({ 'Other.json': good, 'photo.png': new Uint8Array(1000) }), 0xfffffff0));
  assert.deepEqual(app().userPresets.map(p => p.name), ['Other']);
  await assert.rejects(app().importPresetBundleAction(claim(zipSync({ 'Other.json': good }), 129 * 1024 * 1024)), /128 MB/);
  const files = count => zipSync(Object.fromEntries(Array.from({ length: count }, (_, i) => [`${i}.json`, good])), { level: 0 });
  await assert.rejects(app().importPresetBundleAction(files(2001)), /2000 presets/);
  await app().importPresetBundleAction(files(300));
  assert.equal(app().userPresets.length, 1, 'the same preset many times is one');
});
