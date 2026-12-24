import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { tempFolder } from './lib/bundles.mjs';

let client, directory;
const storage = new Map();
const app = {
  vendors: [{ name: 'Prusa' }], printers: [], selectedVendor: 'Prusa', selectedPrinter: 'MK4 profile',
  currentConfig: {}, configDefs: {}, userPresets: [], selectedUserPresets: { filaments: [] }, selectedFilaments: [],
  filaments: [], processes: [], isEngineReady: true
};

// A bounded hook adapter: run the actual component functions and their effects, then
// inspect native/control props and invoke the real click closures. No DOM or network.
function renderer(component) {
  const slots = [];
  let cursor, effects, dirty;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => {
        const next = typeof value === 'function' ? value(slots[index]) : value;
        if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps?.[i]))) {
        effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
      }
    }
  };
  return () => {
    let tree;
    for (let pass = 0; pass < 12; pass++) {
      cursor = 0; effects = []; dirty = false;
      globalThis.__componentHooks = hooks;
      tree = component();
      for (const effect of effects) effect();
      if (!dirty) return tree;
    }
    assert.fail('component did not settle');
  };
}

function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (Array.isArray(tree)) return tree.map(child => find(child, predicate)).find(Boolean);
  if (predicate(tree)) return tree;
  return Object.values(tree.props ?? {}).map(child => find(child, predicate)).find(Boolean);
}
const control = (tree, id) => {
  const element = find(tree, item => item.props?.id === id);
  assert.ok(element, `missing control ${id}`);
  return element.props;
};
const saved = {
  id: 'saved-prusa', name: 'Synthetic MK4', preset: 'MK4 profile', vendor: 'Prusa',
  host_type: 'prusalink', print_host: 'http://printer.invalid:8017/path',
  print_host_webui: 'https://printer.invalid/ui', use_gateway: true,
  local_gateway: 'https://gateway.invalid', printhost_apikey: 'synthetic-key',
  printhost_user: 'synthetic-user', printhost_password: 'synthetic-password',
  cloud_device_id: 'synthetic-device', serial: 'synthetic-serial', cloud_refresh_token: 'synthetic-refresh'
};

before(async () => {
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  globalThis.window = { localStorage: globalThis.localStorage, location: { origin: 'https://app.invalid' } };
  globalThis.__fixtureApp = app;
  globalThis.__fixtureFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('fixture must never use the network');
  const resolveDir = new URL('../../app', import.meta.url).pathname;
  const stubs = {
    appStore: `export const useAppStore = (select = s => s) => select(globalThis.__fixtureApp);
      export const pendingOptionKey = (...parts) => parts.join(':');`,
    i18n: `export const translate = key => key;export const useTranslation = () => ({ t: translate });`,
    prefs: `export const usePrefsStore = select => select({display: {sidebarWidth: 280, sidebarSections: {}}});`,
    history: `export const useHistoryStore = select => select({isRestoring: false}); export const OUT_OF_STEP = ""; export const isInStep = () => true;`,
    platesStore: `export const usePlatesStore = select => select({activePlateIndex: 0});`,
    wizard: `export const useWizardStore = select => select({addedFilaments: []});`,
    systemProfiles: `export const systemProfiles = async () => [];`,
    printerCatalog: `export const loadPrinterCatalog = async () => {};
      export const usePrinterCatalog = (select = s => s) => select({ vendors: [{name: 'Prusa'}], loading: false, error: false });`,
    calibrationRunner: `export const endCalibration = async () => {};`,
    gatewayUrl: `export * from '${resolveDir}/src/printers/gatewayUrl.ts';
      export const fetchGatewayStatus = async () => globalThis.__fixtureGateway ?? null;`
  };
  const inert = {
    FilamentSyncDialog: ['FilamentSyncButton'], ModifiedSettingsDialog: ['ModifiedSettingsDialog'],
    modifiedSettings: ['modifiedSettings'], FlushVolumesDialog: ['FlushVolumesDialog'],
    ObjectListPanel: ['ObjectListPanel'], SavedPrinterSelector: ['SavedPrinterSelector', 'bindDeviceProfile'],
    SettingsPanel: ['SettingsPanel'], exportGcode: ['exportGcode'],
    glyphs: ['EditIcon', 'GearIcon', 'PlugIcon', 'SaveIcon', 'TrashIcon'], Toolbar: ['Toolbar'],
    MobileInput: ['MobileInput'], MobileSelect: ['MobileSelect'], Dialog: ['Dialog'],
    CrealityCloudLogin: ['CrealityCloudLogin'], PrusaConnectLogin: ['PrusaConnectLogin'], SnapmakerCloudLogin: ['SnapmakerCloudLogin'], OctoEverywhereConnection: ['OctoEverywhereConnection'],
    bambuCloud: ['loginBambuCloud', 'fetchBambuCloudSession'], api: ['createPrinterApi']
  };
  for (const [name, exports] of Object.entries(inert))
    stubs[name] = exports.map(name => `export const ${name} = () => null;`).join('\n');
  const result = await build({ stdin: { contents: `export { PrepareSidebar } from './src/shell/PrepareSidebar';
    export { PrinterConnectionDialog } from './src/printers/PrinterConnectionDialog';
    export { usePrinterConnectionStore } from './src/printers/connectionStore';`, resolveDir },
    bundle: true, platform: 'node', format: 'esm', write: false, tsconfigRaw: { compilerOptions: { jsx: 'react' } },
    plugins: [{ name: 'bounded-component-hooks', setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'fixture' }));
      build.onResolve({ filter: /\// }, args => {
        const name = args.path.split('/').at(-1);
        if (name in stubs) return { path: name, namespace: 'fixture' };
      });
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'react'
        ? `import React from ${JSON.stringify(join(resolveDir, 'node_modules/react/index.js'))};
           const adapter = { ...React, useCallback: fn => fn,
             useDebugValue: () => {}, useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
           export default adapter;
           export const useState = (...args) => globalThis.__componentHooks.useState(...args);
           export const useEffect = (...args) => globalThis.__componentHooks.useEffect(...args);
           export const useRef = (...args) => globalThis.__componentHooks.useRef(...args);
           export const useDebugValue = () => {};
           export const useSyncExternalStore = (_subscribe, snapshot) => snapshot();`
        : stubs[args.path], resolveDir }));
    } }], banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(new URL('../../app/package.json', import.meta.url).href)});` } });
  directory = tempFolder('printer-settings');
  const file = join(directory, 'client.mjs');
  await writeFile(file, result.outputFiles[0].text);
  client = await import(pathToFileURL(file).href);
});
after(async () => {
  globalThis.fetch = globalThis.__fixtureFetch;
  for (const key of ['localStorage', 'window', '__fixtureApp', '__fixtureFetch', '__componentHooks']) delete globalThis[key];
});
/** Waits for the saves that are queued for the cross-tab write lock, and for the form that waits for them. */
const settled = async () => {
  await navigator.locks.request('orca-printers', () => {});
  await new Promise(resolve => setImmediate(resolve));
};
beforeEach(async () => {
  await settled();
  storage.clear();
  app.selectedPrinter = saved.preset;
  client.usePrinterConnectionStore.setState({ printers: [saved], selectedPrinterId: saved.id,
    status: 'online', dialogOpen: false, editingId: null });
});

function clickConnection() {
  const tree = renderer(client.PrepareSidebar)();
  const button = control(tree, 'printer-connection-btn');
  const status = client.usePrinterConnectionStore.getState().status;
  assert.equal(find(button.children, item => item.props?.className === 'status-dot')?.props['data-status'],
    status === 'none' ? undefined : status);
  button.onClick();
}
function assertSavedDraft(tree, expected = saved) {
  assert.equal(client.usePrinterConnectionStore.getState().editingId, expected.id);
  for (const [id, value] of Object.entries({ 'pc-name': expected.name, 'pc-preset': expected.preset,
    'pc-brand': expected.vendor, 'pc-host-type': expected.host_type, 'pc-host': expected.print_host,
    'pc-webui': expected.print_host_webui, 'pc-apikey': expected.printhost_apikey,
    'pc-user': expected.printhost_user, 'pc-password': expected.printhost_password })) assert.equal(control(tree, id).value, value, id);
  assert.equal(find(tree, item => item.props?.id === 'pc-local-gateway'), undefined);
  assert.equal(find(tree, item => item.props?.id === 'pc-local-gateway-url'), undefined);
  assert.equal(find(tree, item => item.props?.id === 'pc-discover'), undefined);
}

test('green sidebar connection settings opens saved non-Klipper host and survives close/reload', async () => {
  const dialog = renderer(client.PrinterConnectionDialog);
  dialog();
  clickConnection();
  const tree = dialog();
  // Exact user symptom first: saved PrusaLink must not become blank Klipper.
  assert.equal(control(tree, 'pc-host-type').value, saved.host_type);
  assertSavedDraft(tree);
  control(tree, 'pc-cancel').onClick();
  dialog();
  clickConnection();
  assertSavedDraft(dialog());
  const persisted = storage.get('orca-printers');
  client.usePrinterConnectionStore.setState({ printers: [], selectedPrinterId: null, dialogOpen: false });
  storage.set('orca-printers', persisted);
  await client.usePrinterConnectionStore.persist.rehydrate();
  dialog();
  clickConnection();
  const restored = dialog();
  assertSavedDraft(restored);
  control(restored, 'pc-save').onClick();
  const { local_gateway, ...retained } = saved;
  assert.deepEqual(client.usePrinterConnectionStore.getState().printers, [retained], 'all saved device/credential fields retained after transport migration');
});

test('sidebar edits the selected status device when a different saved printer matches the slicer preset', () => {
  const other = { ...saved, id: 'other', name: 'Other printer', print_host: 'http://other.invalid', preset: 'Other profile' };
  client.usePrinterConnectionStore.setState({ printers: [other, saved] });
  app.selectedPrinter = other.preset;
  clickConnection();
  assertSavedDraft(renderer(client.PrinterConnectionDialog)());
  const tree = renderer(client.PrinterConnectionDialog)();
  const otherButton = find(tree, item => item.type === 'button' && item.props.onClick && item.props.children === other.name);
  assert.ok(otherButton, 'explicit saved printer selector');
  otherButton.props.onClick();
  assertSavedDraft(renderer(client.PrinterConnectionDialog)(), other);
});

test('a finished slice is offered to a chosen device that takes files; a monitored cloud device keeps Slice plate', t => {
  app.sliceResult = { gcode: new Uint8Array([71]), plateIndex: 0 };
  t.after(() => { delete app.sliceResult; });
  const mainButton = printer => {
    client.usePrinterConnectionStore.setState({ printers: [{ ...saved, ...printer }] });
    const footer = find(renderer(client.PrepareSidebar)(), item => item.props?.className === 'sidebar-footer');
    return find(footer, item => item.props?.className?.includes('ds-btn--hero')).props.id;
  };
  assert.equal(mainButton({}), 'send-to-printer-btn');
  assert.equal(mainButton({ host_type: 'prusaconnect' }), 'send-to-printer-btn', 'this cloud takes files');
  for (const host_type of ['bambu-cloud', 'creality-cloud', 'snapmaker-cloud']) {
    assert.equal(mainButton({ host_type }), 'slice-btn', host_type);
    assert.ok(find(renderer(client.PrepareSidebar)(), item => item.props?.id === 'send-to-printer-btn'), 'the send dialog, which says why, stays reachable');
  }
  assert.equal(mainButton({ host_type: 'bambu-cloud', octoeverywhere: { mode: 'remote' } }), 'send-to-printer-btn', 'OctoEverywhere takes files for it');
});

test('explicit Add stays blank and no selected saved connection opens Add', () => {
  const dialog = renderer(client.PrinterConnectionDialog);
  clickConnection();
  control(dialog(), 'pc-add').onClick();
  let tree = dialog();
  assert.equal(client.usePrinterConnectionStore.getState().editingId, null);
  assert.equal(control(tree, 'pc-host').value, '');
  assert.equal(control(tree, 'pc-name').value, '');
  client.usePrinterConnectionStore.setState({ printers: [], selectedPrinterId: null, status: 'none', dialogOpen: false });
  dialog();
  clickConnection();
  tree = dialog();
  assert.equal(control(tree, 'pc-host').value, '');
  assert.equal(control(tree, 'pc-host-type').value, 'moonraker');
});

test('add steps validate, preserve provider fields, reset on reopen and save the final draft', async () => {
  globalThis.requestAnimationFrame = () => {};
  const store = client.usePrinterConnectionStore;
  store.getState().openDialog(null);
  const dialog = renderer(client.PrinterConnectionDialog);
  let tree = dialog();
  assert.equal(find(tree, item => item.props?.className === 'printer-connection-list'), undefined);
  assert.equal(find(tree, item => item.props?.id === 'pc-validation'), undefined);
  control(tree, 'pc-next').onClick();
  tree = dialog();
  assert.equal(control(tree, 'pc-connection-step').hidden, true);
  assert.ok(control(tree, 'pc-validation'));
  control(tree, 'pc-name').onChange({ target: { value: 'Synthetic steps' } });
  tree = dialog();
  control(tree, 'pc-host-type').onValueChange('prusalink');
  tree = dialog();
  control(tree, 'pc-next').onClick();
  tree = dialog();
  assert.equal(control(tree, 'pc-save').disabled, true);
  assert.ok(control(tree, 'pc-validation'));
  for (const [id, value] of Object.entries({ 'pc-host': 'https://steps.invalid', 'pc-user': 'synthetic-user', 'pc-password': 'synthetic-password', 'pc-apikey': 'synthetic-key' })) {
    control(tree, id).onChange({ target: { value } }); tree = dialog();
  }
  assert.equal(find(tree, item => item.props?.id === 'pc-validation'), undefined);
  assert.equal(control(tree, 'pc-save').disabled, false);
  control(tree, 'pc-back').onClick(); tree = dialog();
  assert.equal(control(tree, 'pc-name').value, 'Synthetic steps');
  control(tree, 'pc-next').onClick(); tree = dialog();
  assert.equal(control(tree, 'pc-password').value, 'synthetic-password');
  control(tree, 'pc-save').onClick(); await settled(); dialog();
  const added = store.getState().printers.find(p => p.name === 'Synthetic steps');
  assert.equal(added.printhost_password, 'synthetic-password');
  assert.equal(added.printhost_user, 'synthetic-user');
  assert.equal(added.printhost_apikey, 'synthetic-key');
  assert.equal(added.preset, saved.preset);
  store.getState().openDialog(null); tree = dialog();
  control(tree, 'pc-name').onChange({ target: { value: 'Discard me' } }); tree = dialog();
  control(tree, 'pc-cancel').onClick(); dialog();
  store.getState().openDialog(null); tree = dialog();
  assert.equal(control(tree, 'pc-name').value, '');
  assert.equal(control(tree, 'pc-connection-step').hidden, true);
  assert.equal(find(tree, item => item.props?.id === 'pc-validation'), undefined);
  delete globalThis.requestAnimationFrame;
});

test('new printer can be configured and saved in remote OctoEverywhere mode without a local host or Bambu LAN credentials', async () => {
  globalThis.requestAnimationFrame = () => {};
  const store = client.usePrinterConnectionStore;
  const oeConnection = {
    connectionId: 'synthetic-oe',
    url: 'https://synthetic.octoeverywhere.com/',
    appApiToken: 'synthetic-app-token',
    auth: { type: 'bearer', token: 'synthetic-bearer' },
    printerName: 'Remote Bambu',
    userFacingUrl: 'https://octoeverywhere.com/view/Synthetic'
  };
  store.getState().openDialog(null);
  const dialog = renderer(client.PrinterConnectionDialog);
  let tree = dialog();
  control(tree, 'pc-name').onChange({ target: { value: 'Remote Bambu' } });
  tree = dialog();
  control(tree, 'pc-host-type').onValueChange('bambu');
  tree = dialog();
  control(tree, 'pc-next').onClick();
  tree = dialog();
  const findOe = t => find(t, item => item.type?.name === 'OctoEverywhereConnection');
  let oe = findOe(tree);
  assert.ok(oe, 'OctoEverywhereConnection must be rendered in Step 2 for a new printer');
  assert.equal(control(tree, 'pc-save').disabled, true, 'local mode without print_host must be rejected');
  assert.ok(control(tree, 'pc-validation'));

  oe.props.onChange({ ...oe.props.printer, octoeverywhere: { mode: 'remote', connection: oeConnection } });
  tree = dialog();
  assert.equal(find(tree, item => item.props?.id === 'pc-validation'), undefined);
  assert.equal(control(tree, 'pc-save').disabled, false, 'remote OE mode must allow saving without print_host or Bambu LAN credentials');
  assert.equal(control(tree, 'pc-gateway-status').children, 'Using OctoEverywhere remote gateway.');
  assert.equal(find(tree, item => item.type === 'details' && find(item.props?.children, c => c?.type?.name === 'OctoEverywhereConnection')), undefined,
    'OctoEverywhere settings must not be wrapped in a collapsible section');

  oe = findOe(tree);
  oe.props.onConfig({ enabled: false, portalAvailable: false });
  tree = dialog();
  assert.equal(control(tree, 'pc-gateway-status').children, 'OctoEverywhere gateway is disabled on this server.');

  control(tree, 'pc-host').onChange({ target: { value: 'not a valid host' } });
  tree = dialog();
  assert.equal(control(tree, 'pc-save').disabled, true, 'invalid print_host must still be rejected in remote OE mode');
  assert.ok(control(tree, 'pc-validation'));

  control(tree, 'pc-host').onChange({ target: { value: '' } });
  tree = dialog();
  assert.equal(control(tree, 'pc-save').disabled, false);

  oe = findOe(tree);
  oe.props.onChange({ ...oe.props.printer, octoeverywhere: { mode: 'local', connection: oeConnection } });
  tree = dialog();
  assert.equal(control(tree, 'pc-save').disabled, true, 'switching back to local mode without print_host must reject save');

  oe = findOe(tree);
  oe.props.onChange({ ...oe.props.printer, octoeverywhere: { mode: 'remote', connection: oeConnection } });
  tree = dialog();
  control(tree, 'pc-save').onClick();
  dialog();
  const added = store.getState().printers.find(p => p.name === 'Remote Bambu');
  assert.ok(added, 'new remote OE printer must be saved');
  assert.equal(added.host_type, 'bambu');
  assert.equal(added.print_host, '');
  assert.equal(added.octoeverywhere?.mode, 'remote');
  assert.equal(added.octoeverywhere?.connection?.connectionId, 'synthetic-oe');
  delete globalThis.requestAnimationFrame;
});

test('an edit of a printer removed in another tab adds nothing, and offers it as new without its sign-in', async () => {
  const store = client.usePrinterConnectionStore;
  const record = { ...saved, host_type: 'moonraker' };
  store.setState({ printers: [record], selectedPrinterId: record.id });
  store.getState().openDialog(record.id);
  const dialog = renderer(client.PrinterConnectionDialog);
  dialog();
  control(dialog(), 'pc-name').onChange({ target: { value: 'Renamed here' } });
  await navigator.locks.request('orca-printers', () => {});
  // Removed elsewhere; this tab has not had the storage event yet.
  storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: [], selectedPrinterId: null } }));
  control(dialog(), 'pc-save').onClick(); await settled();
  assert.deepEqual(store.getState().printers, []);
  let tree = dialog();
  assert.ok(control(tree, 'pc-removed'));
  assert.equal(control(tree, 'pc-save').disabled, true);
  assert.equal(control(tree, 'pc-test').disabled, true);

  control(tree, 'pc-add-again').onClick();
  tree = dialog();
  assert.equal(control(tree, 'pc-apikey').value, '');
  control(tree, 'pc-save').onClick();
  const [added, ...others] = store.getState().printers;
  assert.deepEqual(others, []);
  assert.notEqual(added.id, record.id);
  assert.equal(added.name, 'Renamed here');
  for (const secret of ['printhost_apikey', 'printhost_password', 'cloud_refresh_token']) assert.equal(added[secret], undefined, secret);
});

const editor = record => {
  client.usePrinterConnectionStore.setState({ printers: Array.isArray(record) ? record : [record], selectedPrinterId: saved.id });
  client.usePrinterConnectionStore.getState().openDialog(saved.id);
  const dialog = renderer(client.PrinterConnectionDialog);
  dialog();
  return dialog;
};
const isOpen = () => client.usePrinterConnectionStore.getState().dialogOpen;
const stored = () => JSON.parse(storage.get('orca-printers')).state.printers;

test('Save and Delete close the form only once the browser has the change', async t => {
  for (const [button, check] of [['pc-save', printers => assert.equal(printers[0].name, 'Renamed')], ['pc-delete', printers => assert.deepEqual(printers, [])]]) {
    const dialog = editor({ ...saved, host_type: 'moonraker' });
    control(dialog(), 'pc-name').onChange({ target: { value: 'Renamed' } });
    await settled();
    let release;
    void navigator.locks.request('orca-printers', () => new Promise(resolve => { release = resolve; }));
    t.after(() => release());
    control(dialog(), button).onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(isOpen(), true, `${button}: another tab is still writing`);
    assert.equal(control(dialog(), 'pc-save').disabled, true);
    assert.equal(control(dialog(), 'pc-delete').disabled, true);
    release();
    await settled();
    assert.equal(isOpen(), false);
    check(stored());
    dialog();
  }
});

test('a change the browser refuses to store keeps the form open and says so', async t => {
  for (const [button, check] of [['pc-save', printers => assert.equal(printers[0].name, 'Renamed')], ['pc-delete', printers => assert.deepEqual(printers, [])]]) {
    const dialog = editor({ ...saved, host_type: 'moonraker' });
    control(dialog(), 'pc-name').onChange({ target: { value: 'Renamed' } });
    await settled();
    const full = t.mock.method(localStorage, 'setItem', () => { throw new DOMException('full', 'QuotaExceededError'); });
    control(dialog(), button).onClick();
    await settled();
    assert.equal(isOpen(), true);
    assert.match([control(dialog(), 'pc-not-stored').children].flat().join(''), /This tab keeps it, and stores it with your next change/);
    assert.equal(find(dialog(), item => item.props?.id === 'pc-removed'), undefined, 'the user removed it here, not in another tab');
    full.mock.restore();
    control(dialog(), button).onClick();
    await settled();
    assert.equal(isOpen(), false, 'the same button tries again');
    check(stored());
    dialog();
  }
});

const cloud = { ...saved, host_type: 'snapmaker-cloud', print_host: 'id.snapmaker.com', print_host_webui: undefined, cloud_region: 'global',
  cloud_account: 'ann@example.invalid', cloud_device_id: 'D', serial: undefined, printhost_apikey: 'ann-access', cloud_refresh_token: 'ann-refresh' };
/** Snapmaker accounts by access token, each with its devices. Refresh tokens in `renewed` still work. */
const snapmaker = (t, accounts, renewed = {}) => t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
  if (url.endsWith('/auth/refresh')) {
    const next = renewed[JSON.parse(body).refresh_token];
    return next ? Response.json({ code: 200, data: { access_token: `${next}-access`, refresh_token: `${next}-refresh` } }) : new Response('{}', { status: 401 });
  }
  const devices = accounts[headers.Authorization.replace(/^Bearer (.*)-access$/, '$1')];
  return !devices ? new Response('{}', { status: 401 }) : Response.json(url.endsWith('/account') ? { code: 200, data: { id: 'A' } }
    : { code: 200, data: devices.map(deviceId => ({ deviceId, name: deviceId })) });
});
/** The sign-in part of the form, once the check of the sign-in is done. */
const login = async dialog => {
  for (let i = 0; i < 50; i++) {
    const element = find(dialog(), item => item.type?.name === 'SnapmakerCloudLogin' && item.props.initialSession);
    if (element) return element.props;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('no sign-in worked');
};

test('a sign-in renewed while the form is open is the one it saves', async t => {
  snapmaker(t, { new: ['D'] }, { 'ann-refresh': 'new' });
  const dialog = editor(cloud);
  control(dialog(), 'pc-name').onChange({ target: { value: 'Renamed' } });
  await login(dialog);
  assert.equal(find(dialog(), item => item.props?.id === 'printer-connection-dialog').props.dirty, true);
  control(dialog(), 'pc-name').onChange({ target: { value: cloud.name } });
  assert.equal(find(dialog(), item => item.props?.id === 'printer-connection-dialog').props.dirty, false, 'the renewal itself is no edit');
  control(dialog(), 'pc-save').onClick();
  await settled();
  assert.equal(isOpen(), false);
  assert.deepEqual(stored().map(p => [p.printhost_apikey, p.cloud_refresh_token]), [['new-access', 'new-refresh']]);
});

test("a refused sign-in makes the form offer the one of the account's other printer, and saves it only on Save", async t => {
  snapmaker(t, { good: ['D', 'E'] });
  const dialog = editor([cloud, { ...cloud, id: 'second', cloud_device_id: 'E', printhost_apikey: 'good-access', cloud_refresh_token: 'good-refresh' }]);
  assert.equal((await login(dialog)).target.printhost_apikey, 'good-access');
  await settled();
  assert.deepEqual(stored().map(p => p.printhost_apikey), [undefined, 'good-access']);
  control(dialog(), 'pc-save').onClick();
  await settled();
  assert.deepEqual(stored().map(p => [p.id, p.cloud_device_id, p.printhost_apikey]), [['saved-prusa', 'D', 'good-access'], ['second', 'E', 'good-access']]);
});

test('a missing permission keeps the sign-in, says so, and offers a retry and another sign-in', async t => {
  let allowed;
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/login') ? Response.json({ user: {} })
    : allowed ? Response.json({ printers: [] }) : new Response('{}', { status: 403 }));
  for (const next of ['retry', 'drop']) {
    allowed = false;
    const dialog = editor({ ...cloud, host_type: 'prusaconnect', print_host: 'connect.prusa3d.com' });
    const shown = id => find(dialog(), item => item.props?.id === id)?.props;
    const until = async ready => { for (let i = 0; i < 50 && !ready(); i++) await new Promise(resolve => setImmediate(resolve)); assert.ok(ready()); };
    await until(() => shown('pc-session-drop'));
    assert.match([shown('pc-session-status').children].flat()[0], /Access was denied \(403\)/);
    allowed = next === 'retry';
    shown(`pc-session-${next}`).onClick();
    await until(() => !shown('pc-session-status'));
    const login = find(dialog(), item => item.type?.name === 'PrusaConnectLogin').props;
    assert.equal(!!login.initialSession, allowed, 'after "Use another sign-in" the login is offered');
    await settled();
    assert.deepEqual(stored().map(p => p.printhost_apikey), ['ann-access'], 'nothing is saved before Save');
  }
});

test('Bambu Cloud on a server without monitoring says what it is good for', async t => {
  t.after(() => { delete globalThis.__fixtureGateway; });
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 500 }));
  for (const bambuMonitoring of [undefined, false]) {
    globalThis.__fixtureGateway = { enabled: true, mode: 'cloud', cloud: ['bambu-cloud'], readOnly: false, bambuMonitoring };
    const dialog = editor({ ...cloud, host_type: 'bambu-cloud', print_host: 'us.mqtt.bambulab.com' });
    dialog();
    await settled();
    assert.equal(!!find(dialog(), item => item.props?.id === 'pc-account-only'), bambuMonitoring === false);
  }
});

test('switching a printer to another account takes the name of that account along, and Cancel leaves everything as it was', async t => {
  snapmaker(t, { ann: ['D', 'E'], bob: ['B'] });
  const dialog = editor([cloud, { ...cloud, id: 'second', cloud_device_id: 'E' }]);
  const { onCredentials } = await login(dialog);
  await settled();
  const before = storage.get('orca-printers');
  onCredentials({ ...cloud, id: '', cloud_account: 'bob@example.invalid', printhost_apikey: 'bob-access', cloud_refresh_token: 'bob-refresh' });
  const { target, selectedDeviceId } = await login(dialog);
  assert.deepEqual([target.cloud_account, target.printhost_apikey, selectedDeviceId], ['bob@example.invalid', 'bob-access', undefined]);
  assert.equal(control(dialog(), 'pc-save').disabled, true, "Ann's printer is not in Bob's account");
  control(dialog(), 'pc-cancel').onClick();
  dialog();
  await settled();
  assert.equal(storage.get('orca-printers'), before);
});

test('the connection dialog works where crypto.randomUUID is missing, as on a page served over plain http', t => {
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  t.after(() => delete globalThis.crypto.randomUUID);
  const store = client.usePrinterConnectionStore;
  store.getState().openDialog(null);
  const tree = renderer(client.PrinterConnectionDialog)();
  assert.equal(control(tree, 'pc-host').value, '');
});
