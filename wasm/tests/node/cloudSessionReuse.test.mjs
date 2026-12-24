import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { tempFolder } from './lib/bundles.mjs';

let client;
let directory;
let clientUrl;
const storage = new Map();
const prusa = { id: 'fixture', name: 'Edited name', host_type: 'prusaconnect', print_host: 'connect.prusa3d.com',
  use_gateway: true, printhost_apikey: 'fixture-access', cloud_refresh_token: 'fixture-refresh', cloud_device_id: 'device' };
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
const validate = (printer = prusa, signal = new AbortController().signal) => client.validateCloudSession(printer, signal);

before(async () => {
  // In-memory synthetic storage only. Never read a browser profile or credential file.
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  globalThis.window = { localStorage: globalThis.localStorage, matchMedia: () => ({ matches: false }) };
  const result = await build({ stdin: { contents: `export * from './src/printers/cloudSessionReuse';
    export * from './src/printers/connectionStore';
    export { createPortalFlow, completePortalCallback, listenPortalFlow } from './src/printers/octoEverywherePortal';
    export { fetchBambuCloudSession, loginBambuCloud } from './src/printers/bambuCloud';
    export { CrealityCloudApi } from './src/printers/crealityCloud';
    export { PrusaConnectApi } from './src/printers/prusaConnect';
    export { submitPrusaConnectLogin, completePrusaConnectLogin } from './src/printers/prusaConnect';
    export { PrusaConnectLogin } from './src/printers/PrusaConnectLogin';
    export { CrealityCloudLogin } from './src/printers/CrealityCloudLogin';
    export { renderToStaticMarkup } from 'react-dom/server';
    export { createElement } from 'react';`, resolveDir: new URL('../../app', import.meta.url).pathname },
    bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
    plugins: [{ name: 'static-login-controls', setup(build) {
      // SSR needs only labels and native controls, not locale loading or the portal-based select menu.
      build.onResolve({ filter: /\/(i18n|MobileSelect|useMobile)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'i18n'
        ? 'export const translate = key => key; export const useTranslation = () => ({ t: key => key });'
        : args.path === 'useMobile' ? 'export const useMobile = () => false;'
        : `import React from 'react'; export const MobileSelect = ({ onValueChange, ...props }) => React.createElement('select', { ...props, onChange() {} });`,
        resolveDir: new URL('../../app', import.meta.url).pathname }));
    } }],
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(new URL('../../app/package.json', import.meta.url).href)});` } });
  directory = tempFolder('session-reuse');
  const compiled = join(directory, 'client.mjs');
  await writeFile(compiled, result.outputFiles[0].text);
  clientUrl = pathToFileURL(compiled).href;
  client = await import(clientUrl);
});
after(async () => { delete globalThis.localStorage; delete globalThis.window; });
/** Waits for the saves that are queued for the cross-tab write lock. */
const settled = () => navigator.locks.request('orca-printers', () => {});
beforeEach(async () => {
  // A save still queued by the last test must not land in this one.
  await settled();
  storage.clear();
  client.usePrinterConnectionStore.setState({ printers: [], selectedPrinterId: null });
});
/** Stores printers as another session of the browser left them, and loads them. */
const saved = async (...printers) => {
  storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers, selectedPrinterId: printers[0].id } }));
  await client.usePrinterConnectionStore.persist.rehydrate();
};
const stored = () => JSON.parse(storage.get('orca-printers')).state;
const signIn = name => ({ printhost_apikey: `${name}-access`, cloud_refresh_token: `${name}-refresh` });
const signIns = printers => printers.map(p => [p.id, p.printhost_apikey, p.cloud_refresh_token]);
/** Runs a job while another tab holds a lock, and lets that tab write before it lets go. */
const whileLocked = async (name, job, write = () => {}) => {
  let release;
  const held = new Promise(resolve => {
    void navigator.locks.request(name, () => new Promise(done => { release = done; resolve(); }));
  });
  await held;
  const result = job();
  write();
  release();
  return result;
};
/** Prusa Connect with one valid access token. Each refresh token works once and `renewed` is what it is exchanged for. */
const prusaCloud = (t, { valid = 'renewed', renewed = 'renewed', onRequest = () => {} } = {}) => {
  const cloud = { refreshes: 0 };
  const used = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const answer = await onRequest(url, options);
    if (answer) return answer;
    if (url.endsWith('/auth/refresh')) {
      cloud.refreshes++;
      const { refresh_token } = JSON.parse(options.body);
      if (used.has(refresh_token)) return response({}, 401);
      used.add(refresh_token);
      return response({ access_token: `${renewed}-access`, refresh_token: `${renewed}-refresh` });
    }
    if (options.headers.Authorization !== `Bearer ${valid}-access`) return response({}, 401);
    return response(url.endsWith('/login') ? { user: {} } : { printers: [] });
  });
  return cloud;
};

test('a new sign-in belongs to the form until it is saved, also when it is renewed', async t => {
  const ann = { ...prusa, cloud_account: 'Ann' };
  await saved(ann, { ...ann, id: 'second' });
  prusaCloud(t, { onRequest: url => {
    if (url.endsWith('/auth/password')) return response({ access_token: 'bob-access', refresh_token: 'bob-refresh' });
  } });
  const bob = await client.submitPrusaConnectLogin({ print_host: prusa.print_host, cloud_account: 'Ann' }, 'synthetic-state',
    { email: 'bob@example.invalid', password: 'synthetic-password' });
  // The form still has the id and the account of the printer it was opened for.
  const session = await validate({ ...ann, printhost_apikey: bob.access_token, cloud_refresh_token: bob.refresh_token });
  assert.equal(session.data.tokens.refresh_token, 'renewed-refresh');
  await settled();
  const unchanged = [['fixture', 'fixture-access', 'fixture-refresh'], ['second', 'fixture-access', 'fixture-refresh']];
  assert.deepEqual(signIns(client.usePrinterConnectionStore.getState().printers), unchanged);
  assert.deepEqual(signIns(stored().printers), unchanged);
  assert.doesNotMatch(storage.get('orca-printers'), /bob|renewed|synthetic/);
});

test('a login without a saved printer leaves nothing in storage', async t => {
  t.mock.method(globalThis, 'fetch', async () => response({ access_token: 'login-access', refresh_token: 'login-refresh' }));
  await client.submitPrusaConnectLogin(undefined, 'synthetic-state', { email: 'ann@example.invalid', password: 'synthetic-password' });
  await client.completePrusaConnectLogin(undefined, { pasted: 'synthetic-callback', state: 'synthetic-state', verifier: 'synthetic-verifier' });
  await settled();
  assert.doesNotMatch(storage.get('orca-printers') ?? '', /login|synthetic/);
});

test('a renewal reaches every saved printer with the same sign-in, and is stored before the request goes on', async t => {
  const ann = { ...prusa, cloud_account: 'Ann' };
  await saved(ann, { ...ann, id: 'same' }, { ...ann, id: 'own', ...signIn('own') },
    { ...ann, id: 'bob', cloud_account: 'Bob', ...signIn('bob') }, { ...ann, id: 'elsewhere', cloud_region: 'china' });
  const expected = [['fixture', 'renewed-access', 'renewed-refresh'], ['same', 'renewed-access', 'renewed-refresh'],
    ['own', 'own-access', 'own-refresh'], ['bob', 'bob-access', 'bob-refresh'], ['elsewhere', 'fixture-access', 'fixture-refresh']];
  const controller = new AbortController();
  const cloud = prusaCloud(t, { onRequest: (url, { headers }) => {
    if (headers.Authorization !== 'Bearer renewed-access') return;
    assert.deepEqual(signIns(stored().printers), expected);
    // The form closes here. The old refresh token is used up, so the new sign-in has to stay.
    controller.abort();
  } });
  await assert.rejects(validate(ann, controller.signal), { name: 'AbortError' });
  assert.equal(cloud.refreshes, 1);
  assert.deepEqual(signIns(stored().printers), expected);
  assert.equal(stored().selectedPrinterId, 'fixture');
});

test('two tabs renew an expired Prusa sign-in once', async t => {
  await saved(prusa);
  const tabs = await Promise.all(['renew-a', 'renew-b'].map(tab => import(`${clientUrl}?${tab}`)));
  const cloud = prusaCloud(t);
  const sessions = await Promise.all(tabs.map(tab => tab.validateCloudSession(prusa, new AbortController().signal)));
  assert.equal(cloud.refreshes, 1);
  assert.deepEqual(sessions.map(s => s.credentials.cloud_refresh_token), ['renewed-refresh', 'renewed-refresh']);
});

test('two tabs renew an expired Bambu sign-in once, for every printer of the account', async t => {
  const bambu = { ...prusa, host_type: 'bambu-cloud', print_host: 'us.mqtt.bambulab.com', cloud_account: 'ann@example.invalid', serial: 'SER1' };
  await saved(bambu, { ...bambu, id: 'second', serial: 'SER2' });
  const tabs = await Promise.all(['bambu-a', 'bambu-b'].map(tab => import(`${clientUrl}?${tab}`)));
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/refreshtoken')) return ++refreshes === 1
      ? response({ accessToken: 'renewed-access', refreshToken: 'renewed-refresh' }) : response({}, 401);
    if (options.headers.authorization !== 'Bearer renewed-access') return response({}, 401);
    return response(url.endsWith('/preference') ? { uid: 1 } : { devices: [] });
  });
  await Promise.all(tabs.map((tab, i) => tab.fetchBambuCloudSession(tab.usePrinterConnectionStore.getState().printers[i])));
  assert.equal(refreshes, 1);
  assert.deepEqual(signIns(stored().printers), [['fixture', 'renewed-access', 'renewed-refresh'], ['second', 'renewed-access', 'renewed-refresh']]);
});

test('a fresh Bambu login works for a printer whose saved sign-in has expired', async t => {
  const bambu = { ...prusa, host_type: 'bambu-cloud', print_host: 'us.mqtt.bambulab.com', cloud_account: 'ann@example.invalid', serial: 'SER1' };
  await saved(bambu);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/user/login')) return response({ accessToken: 'new-access', refreshToken: 'new-refresh' });
    if (options.headers.authorization !== 'Bearer new-access') return response({}, 401);
    return response(url.endsWith('/preference') ? { uid: 1 } : { devices: [{ dev_id: 'SER1', name: 'P1S' }] });
  });
  const login = await client.loginBambuCloud(bambu, bambu.cloud_account, { password: 'synthetic-password' });
  assert.deepEqual([login.token, login.username, login.devices.length], ['new-access', 'u_1', 1]);
  assert.deepEqual(signIns(stored().printers), [['fixture', 'fixture-access', 'fixture-refresh']], 'nothing is saved before Save');
});

test("a saved printer is never reached with another printer's sign-in", async t => {
  const ann = { ...prusa, cloud_account: 'Ann' };
  const other = { ...ann, id: 'other', cloud_device_id: 'other', ...signIn('other') };
  // While its command waits for an answer, the printer is signed out, or set up for another device.
  for (const meanwhile of [{ printhost_apikey: undefined, cloud_refresh_token: undefined }, { cloud_device_id: 'replaced', ...signIn('other') }]) {
    await saved(ann, other);
    const sent = [];
    prusaCloud(t, { valid: 'other', onRequest: (url, { headers }) => {
      sent.push(`${url.split('/').at(-1)} ${headers?.Authorization}`);
      client.usePrinterConnectionStore.setState({ printers: [{ ...ann, ...meanwhile }, other] });
    } });
    await assert.rejects(new client.PrusaConnectApi(ann).cancelPrint(), { status: 401 });
    assert.deepEqual(sent, ['sync Bearer fixture-access']);
  }
});

test('a control is checked again before it is sent with a renewed sign-in', async t => {
  for (const control of ['pausePrint', 'resumePrint', 'cancelPrint']) {
    await saved(prusa);
    let job = 'first', commands = 0;
    prusaCloud(t, { onRequest: url => {
      if (url.endsWith('/sync')) commands++;
      // The next job starts during the renewal.
      if (url.endsWith('/auth/refresh')) job = 'second';
    } });
    const api = new client.PrusaConnectApi(prusa);
    await assert.rejects(api[control](() => { if (job !== 'first') throw new Error('The printer state changed.'); }), /state changed/);
    assert.equal(commands, 1, control);
  }
});

for (const status of [401, 403]) {
  test(`a late ${status} to a request with the old sign-in leaves the newer one alone`, async t => {
    await saved(prusa);
    let finish;
    const cloud = prusaCloud(t, { valid: 'newer', onRequest: (_url, { headers }) =>
      headers?.Authorization === 'Bearer fixture-access' ? new Promise(resolve => { finish = resolve; }) : undefined });
    const pending = validate();
    // Another tab renewed it meanwhile; this one has had no storage event.
    storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: [{ ...prusa, ...signIn('newer') }], selectedPrinterId: 'fixture' } }));
    finish(response({}, status));
    // The form's request has no id: it takes the newer sign-in when its own was the saved one.
    if (status === 401) assert.equal((await pending).data.tokens.access_token, 'newer-access');
    else await assert.rejects(pending, { status });
    await settled();
    assert.equal(cloud.refreshes, 0);
    assert.deepEqual(signIns(stored().printers), [['fixture', 'newer-access', 'newer-refresh']]);
  });
}

test('only a definite refusal of the renewal signs a printer out', async t => {
  await saved(prusa);
  for (const [answer, message] of [[() => response({}, 503), /could not be renewed \(503\)/], [() => { throw new TypeError('Synthetic offline'); }, /./]]) {
    prusaCloud(t, { onRequest: url => url.endsWith('/auth/refresh') ? answer() : undefined });
    await assert.rejects(validate(), error => !client.rejectedCloudSession(error) && message.test(error.message));
    await settled();
    assert.deepEqual(signIns(stored().printers), [['fixture', 'fixture-access', 'fixture-refresh']]);
  }
  prusaCloud(t, { onRequest: url => url.endsWith('/auth/refresh') ? response({}, 401) : undefined });
  await assert.rejects(validate(), client.rejectedCloudSession);
  await settled();
  assert.deepEqual(signIns(stored().printers), [['fixture', undefined, undefined]]);
});

for (const [change, left] of [['deletes the printer', []], ['signs the printer out', [{ ...prusa, printhost_apikey: undefined, cloud_refresh_token: undefined }]]]) {
  for (const moment of ['before', 'during']) {
    test(`another tab ${change} ${moment} the renewal: no second try`, async t => {
      await saved(prusa);
      const other = () => storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: left, selectedPrinterId: null } }));
      const sent = [];
      const cloud = prusaCloud(t, { onRequest: (url, { headers }) => {
        if (url.endsWith('/auth/refresh')) { if (moment === 'during') other(); return; }
        sent.push(headers.Authorization);
        if (moment === 'before') other();
      } });
      await assert.rejects(new client.PrusaConnectApi({ ...prusa }).pausePrint(), error => error.status === 401);
      await settled();
      assert.deepEqual(sent, ['Bearer fixture-access']);
      assert.equal(cloud.refreshes, moment === 'before' ? 0 : 1);
      assert.deepEqual(stored().printers.map(p => p.printhost_apikey), left.map(() => undefined));
    });
  }
}

test('a printer whose sign-in is refused for good is signed out, unless another tab has renewed it', async t => {
  await saved(prusa, { ...prusa, id: 'same' }, { ...prusa, id: 'own', ...signIn('own') });
  let failure = () => response({}, 503);
  prusaCloud(t, { valid: 'newer', onRequest: url => url.endsWith('/auth/refresh') ? failure() : undefined });
  const pause = () => new client.PrusaConnectApi({ ...prusa }).pausePrint();
  await assert.rejects(pause(), /could not be renewed \(503\)/);
  // The tester gate of the site in front of the gateway says nothing about the Prusa account.
  failure = () => new Response('{}', { status: 401, headers: { 'X-Orca-Tester-Session': 'required' } });
  await assert.rejects(pause(), /tester sign-in/);
  await settled();
  assert.deepEqual(signIns(stored().printers).map(p => p[1]), ['fixture-access', 'fixture-access', 'own-access']);

  // Plain http has no navigator.locks. There another tab can be the first to use the refresh token.
  const before = storage.get('orca-printers');
  failure = () => {
    storage.set('orca-printers', before.replaceAll('"fixture-access"', '"newer-access"').replaceAll('"fixture-refresh"', '"newer-refresh"'));
    return response({}, 401);
  };
  // The mock accepts only the newer sign-in.
  await pause();
  await settled();
  assert.deepEqual(signIns(stored().printers).map(p => p[1]), ['newer-access', 'newer-access', 'own-access']);

  storage.set('orca-printers', before);
  failure = () => response({}, 401);
  await assert.rejects(pause(), error => error.refused && /signed you out/.test(error.message));
  await settled();
  assert.deepEqual(signIns(stored().printers), [['fixture', undefined, undefined], ['same', undefined, undefined], ['own', 'own-access', 'own-refresh']]);
});

test('Creality: a refused sign-in is dropped by the monitor and by the form; other failures keep it', async t => {
  const creality = { ...prusa, host_type: 'creality-cloud', print_host: 'api.crealitycloud.com', cloud_refresh_token: undefined,
    printhost_user: 'fixture-user', serial: 'DN1', cloud_device_id: 'TB1' };
  const monitor = () => new Promise(resolve => { const stop = new client.CrealityCloudApi(creality).connect(() => {}, error => { stop(); resolve(error); }); });
  const device = response => url => url.endsWith('/pollState') ? Response.json({ code: 0, result: [{ deviceName: 'DN1' }] }) : response();
  const expired = () => Response.json({ code: 4 });
  for (const [ask, answer, dropped] of [
    [monitor, expired, true], [monitor, () => response({}, 401), true], [() => validate(creality), expired, true], [() => validate(creality), () => response({}, 401), true],
    [monitor, () => response({}, 403), false], [monitor, () => response({}, 503), false], [() => validate(creality), () => response({}, 503), false],
    // The account was accepted a moment before.
    [monitor, device(expired), false],
    [monitor, () => new Response('{}', { status: 401, headers: { 'X-Orca-Tester-Session': 'required' } }), false]
  ]) {
    await saved(creality);
    t.mock.method(globalThis, 'fetch', async url => answer(url));
    await Promise.resolve(ask()).catch(() => {});
    await settled();
    assert.equal(stored().printers[0].printhost_apikey, dropped ? undefined : 'fixture-access', `${ask} ${answer}`);
  }
});

test('a start whose answer is lost is not sent again, and does not look refused', async t => {
  await saved(prusa);
  const queued = [];
  prusaCloud(t, { onRequest: (url, options) => {
    if (url.endsWith('/storages')) return response({ storages: [] });
    if (url.endsWith('/uploads')) return response({ id: 7 });
    if (options.method === 'PUT') return response({ hash: 'file-hash' });
    if (!url.endsWith('/queue')) return;
    queued.push(options.headers.Authorization);
    // The first is refused. Prusa takes the second, but its answer never arrives.
    if (queued.length === 2) throw new TypeError('Synthetic connection loss');
  } });
  await assert.rejects(new client.PrusaConnectApi({ ...prusa }).upload({ filename: 'a.gcode', gcode: new Uint8Array([71]), print: true }),
    error => error.status === undefined && !error.refused);
  assert.deepEqual(queued, ['Bearer fixture-access', 'Bearer renewed-access']);
});

test('a print is not queued once the check before the start fails', async t => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    sent.push(`${options.method ?? 'GET'} ${url.split('/').at(-1)}`);
    return response(url.endsWith('/uploads') ? { id: 7 } : options.method === 'PUT' ? { hash: 'file-hash' } : {});
  });
  await assert.rejects(new client.PrusaConnectApi({ ...prusa }).upload({ filename: 'a.gcode', gcode: new Uint8Array([71]), print: true,
    beforeStart: () => { assert.ok(sent.some(s => s.startsWith('PUT'))); throw new Error('The printer is gone.'); } }), /The printer is gone/);
  assert.ok(!sent.includes('POST queue'), sent.join('\n'));
});

test('one transfer at a time per machine, across tabs', async () => {
  const [a, b] = await Promise.all(['send-a', 'send-b'].map(tab => import(`${clientUrl}?${tab}`)));
  // A printer linked through OctoEverywhere, as its portal leaves it. Each link has an id and a token of its own.
  let links = 0;
  const linked = async (url, userPrinterAccessUrl = '') => {
    const flow = client.createPortalFlow('weborca', { origin: 'https://app.invalid' });
    const callback = new URL(`https://app.invalid/octoeverywhere/callback/${flow.flowId}`);
    for (const [name, value] of Object.entries({ success: 'true', id: `link-${++links}`, url, appApiToken: `token-${links}`, printername: 'Garage', userPrinterAccessUrl }))
      callback.searchParams.set(name, value);
    client.completePortalCallback(callback.href);
    const { connection } = await new Promise(resolve => client.listenPortalFlow(flow, resolve));
    return { id: 'remote', host_type: 'moonraker', print_host: '', octoeverywhere: { mode: 'remote', connection } };
  };
  const lan = { id: 'lan', host_type: 'bambu', print_host: 'P1S.invalid', serial: 'SER1' };
  const klipper = { id: 'klipper', host_type: 'moonraker', print_host: 'http://farm.invalid/one/' };
  const flashforge = { id: 'ff', host_type: 'flashforge', print_host: 'ff.invalid' };
  // Another record of the same machine, and records of other machines.
  for (const [printer, same, others] of [
    [prusa, { ...prusa, name: 'Again' }, [{ ...prusa, cloud_device_id: 'other' }]],
    [lan, { ...lan, print_host: '192.0.2.7', serial: 'SER1 ' }, [{ ...lan, print_host: 'x1c.invalid', serial: 'SER2' }]],
    [lan, { ...lan, print_host: 'http://p1s.invalid:8883/lan', serial: 'typo' }, []],
    [klipper, { ...klipper, print_host: 'FARM.invalid:80/one' }, [{ ...klipper, print_host: 'farm.invalid/two' }, { ...klipper, print_host: 'farm.invalid:7126' }]],
    [flashforge, { ...flashforge, print_host: 'ff.invalid:8898' }, [{ ...flashforge, print_host: 'ff2.invalid' }]],
    [await linked('https://app-one.octoeverywhere.com'), await linked('https://APP-one.octoeverywhere.com/'), [await linked('https://app-two.octoeverywhere.com/')]],
    [await linked('https://app-one.octoeverywhere.com/', 'https://octoeverywhere.com/view/Garage'), await linked('https://app-two.octoeverywhere.com/', 'https://octoeverywhere.com/view/Garage'),
      [await linked('https://app-three.octoeverywhere.com/', 'https://octoeverywhere.com/view/Office')]]
  ]) {
    let finish;
    const first = a.transferTo(printer, () => new Promise(resolve => { finish = resolve; }));
    while (!finish) await new Promise(resolve => setImmediate(resolve));
    for (const again of [printer, { ...same, id: 'same' }]) for (const tab of [a, b])
      assert.equal(await tab.transferTo(again, () => assert.fail('a second transfer started')), undefined);
    for (const other of others) assert.equal(await b.transferTo({ ...other, id: 'other' }, async () => 'other machine'), 'other machine');
    finish('sent');
    assert.equal(await first, 'sent');
    assert.equal(await b.transferTo({ ...same, id: 'same' }, async () => 'next'), 'next');
  }
});

test('a change is reported as saved only once storage has it', async t => {
  const store = client.usePrinterConnectionStore.getState();
  let release;
  void navigator.locks.request('orca-printers', () => new Promise(resolve => { release = resolve; }));
  t.after(() => release());
  let done = false;
  const saving = store.savePrinter(prusa).finally(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false, 'still waiting for another tab');
  release();
  assert.equal(await saving, true);
  assert.equal(stored().printers.length, 1);

  // The browser refuses: storage is full, or blocked.
  const full = t.mock.method(localStorage, 'setItem', () => { throw new DOMException('full', 'QuotaExceededError'); });
  assert.equal(await store.updatePrinter(prusa, { ...prusa, name: 'Renamed' }), false);
  assert.equal(await store.deletePrinter('fixture'), false);
  assert.deepEqual(client.usePrinterConnectionStore.getState().printers, [], 'the change stays in this tab');
  assert.equal(stored().printers[0].name, 'Edited name');
  full.mock.restore();
  assert.equal(await store.savePrinter({ ...prusa, id: 'next' }), true);
  assert.deepEqual(stored().printers.map(p => p.id), ['next'], 'what was refused is written with the next change');

  const locks = t.mock.method(navigator.locks, 'request', async () => { throw new DOMException('no locks', 'SecurityError'); });
  assert.equal(await store.savePrinter({ ...prusa, id: 'refused' }), false);
  locks.mock.restore();
  assert.equal(await store.deletePrinter('refused'), true);
});

test('an edit of a printer that another tab deleted does not choose it', async () => {
  await saved(prusa, { ...prusa, id: 'second' });
  const store = client.usePrinterConnectionStore.getState();
  await whileLocked('orca-printers', () => { void store.updatePrinter(prusa, { ...prusa, name: 'Renamed' }); }, () =>
    storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: [{ ...prusa, id: 'second' }], selectedPrinterId: 'second' } })));
  await settled();
  assert.deepEqual(stored().printers.map(p => p.id), ['second']);
  assert.equal(stored().selectedPrinterId, 'second');
});

test('saving keeps the newest sign-in, and an edit of a removed printer adds nothing', async t => {
  await saved(prusa);
  const store = client.usePrinterConnectionStore;
  prusaCloud(t);
  await validate();
  // The form was opened before the renewal.
  assert.equal(await store.getState().updatePrinter(prusa, { ...prusa, name: 'Renamed' }), true);
  assert.deepEqual(stored().printers.map(p => [p.name, p.cloud_refresh_token]), [['Renamed', 'renewed-refresh']]);
  await store.getState().deletePrinter('fixture');
  await store.getState().updatePrinter(prusa, { ...prusa, name: 'Back' });
  assert.deepEqual(stored().printers, []);
});

test('account and device are saved as one change, also from a form that is out of date', async () => {
  const alice = { ...prusa, cloud_account: 'Alice', cloud_device_id: 'A', ...signIn('alice') };
  await saved(alice);
  const store = client.usePrinterConnectionStore.getState();
  // Two forms were opened on the same printer.
  await store.updatePrinter(alice, { ...alice, cloud_account: 'Bob', cloud_device_id: 'B', ...signIn('bob'), printhost_user: 'bob' });
  await store.updatePrinter(alice, { ...alice, name: 'Renamed' });
  const connection = () => stored().printers.map(p => [p.name, p.cloud_account, p.cloud_device_id, p.printhost_apikey, p.cloud_refresh_token, p.printhost_user]);
  assert.deepEqual(connection(), [['Renamed', 'Bob', 'B', 'bob-access', 'bob-refresh', 'bob']]);
  await store.updatePrinter(alice, { ...alice, cloud_device_id: 'C' });
  assert.deepEqual(connection(), [['Renamed', 'Alice', 'C', 'alice-access', 'alice-refresh', undefined]]);
});

test('loading what an earlier version saved keeps the printers and removes its separate account sign-ins', async t => {
  const open = async name => {
    const { usePrinterConnectionStore } = await import(`${clientUrl}?${name}`);
    await settled();
    return usePrinterConnectionStore;
  };
  for (const version of [1, 2]) {
    storage.set('orca-printers', JSON.stringify({ version, state: { printers: [prusa], selectedPrinterId: prusa.id,
      prusaSessions: [{ ...prusa, ...signIn('session') }], snapmakerSessions: [] } }));
    assert.deepEqual((await open(`earlier-${version}`)).getState().printers, [prusa]);
    // The published version reads only up to 2, so that going back to it keeps the printers.
    assert.deepEqual(JSON.parse(storage.get('orca-printers')), { state: { printers: [prusa], selectedPrinterId: prusa.id }, version: 2 });
  }
  // Nothing to remove, nothing to write.
  const writes = t.mock.method(localStorage, 'setItem');
  await open('current');
  storage.set('orca-printers', '{ damaged');
  await open('damaged');
  assert.equal(writes.mock.callCount(), 0);
});

for (const rawStatus of [401, 500]) {
  test(`an upload answered ${rawStatus} is ${rawStatus === 401 ? 'sent once more with a renewed sign-in' : 'not repeated'}`, async t => {
    client.usePrinterConnectionStore.getState().savePrinter(prusa);
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
      const token = options.headers?.Authorization;
      if (url.endsWith('/auth/refresh')) { sent.push('refresh'); return response({ access_token: 'new-access', refresh_token: 'new-refresh' }); }
      if (url.endsWith('/storages')) return response({ storages: [] });
      if (url.endsWith('/uploads')) return response({ id: 7 });
      if (options.method === 'PUT') {
        sent.push(`file ${token}`);
        return token === 'Bearer new-access' ? response({ hash: 'file-hash' }) : response({}, rawStatus);
      }
      sent.push(url.split('/').at(-1));
      return response({});
    });
    const upload = new client.PrusaConnectApi({ ...prusa }).upload({ filename: 'a.gcode', gcode: new Uint8Array([71]), print: true });
    if (rawStatus === 401) {
      await upload;
      assert.deepEqual(sent, ['file Bearer fixture-access', 'refresh', 'file Bearer new-access', 'queue']);
    } else {
      await assert.rejects(upload, /answered 500/);
      assert.deepEqual(sent, ['file Bearer fixture-access', 'abort']);
    }
  });
}

test("a save waits for another tab's write and keeps what that tab wrote", async () => {
  let release, held;
  const locked = new Promise(resolve => { held = resolve; });
  const otherTab = navigator.locks.request('orca-printers', () => new Promise(resolve => { release = resolve; held(); }));
  await locked;
  client.usePrinterConnectionStore.getState().savePrinter(prusa);
  // The other tab writes while it holds the lock, after this tab has read storage.
  storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: [{ ...prusa, id: 'theirs' }] } }));
  release();
  await otherTab;
  await settled();
  assert.deepEqual(JSON.parse(storage.get('orca-printers')).state.printers.map(p => p.id).sort(), ['fixture', 'theirs']);
});

test('renaming a preset keeps the printers and tokens another tab saved', async () => {
  const store = client.usePrinterConnectionStore;
  const record = { ...prusa, preset: 'Old preset' };
  store.getState().savePrinter(record);
  await settled();
  // Another tab renewed the sign-in and added a printer; this tab has had no storage event.
  storage.set('orca-printers', JSON.stringify({ version: 2, state: { printers: [
    { ...record, printhost_apikey: 'theirs-access' }, { ...record, id: 'theirs' }] } }));
  store.getState().mapPrinters(p => p.preset === 'Old preset' ? { ...p, preset: 'New preset' } : p);
  await settled();
  const stored = JSON.parse(storage.get('orca-printers')).state.printers;
  assert.deepEqual(stored.map(p => [p.id, p.preset, p.printhost_apikey]),
    [['fixture', 'New preset', 'theirs-access'], ['theirs', 'New preset', record.printhost_apikey]]);
});

test('a cleared storage is a removal: nothing saved before it comes back', async () => {
  const store = client.usePrinterConnectionStore;
  store.getState().savePrinter(prusa);
  await settled();
  storage.clear();
  store.getState().saveFilaments('fixture', ['PLA'], ['#FFFFFF']);
  await settled();
  assert.deepEqual(store.getState().printers, []);
  assert.deepEqual(JSON.parse(storage.get('orca-printers') ?? '{"state":{"printers":[]}}').state.printers, []);
});

test('saved valid Prusa token populates choices without password login and preserves draft identity', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return response(url.endsWith('/login') ? { user: { public_name: 'Fixture account' } } :
      { printers: [{ uuid: 'device', name: 'Fixture printer' }] });
  });
  const session = await validate();
  const html = client.renderToStaticMarkup(client.createElement(client.PrusaConnectLogin, { initialSession: session.data, onSelectPrinter() {} }));
  assert.ok(html.includes('Fixture printer'));
  assert.ok(!html.includes('type="password"'));
  assert.equal(requests.length, 2);
  assert.ok(requests.every(r => !r.options.method && r.options.signal));
  const draft = client.applyCloudSession(prusa, session);
  assert.equal(draft.id, prusa.id);
  assert.equal(draft.name, prusa.name);
  assert.equal(draft.cloud_device_id, 'device');
  const cached = client.applyCloudSession({ ...prusa, cloud_device_id: undefined, cloud_team_id: undefined },
    { ...session, credentials: { ...prusa, cloud_team_id: '42' } });
  assert.equal(cached.cloud_device_id, 'device');
  assert.equal(cached.cloud_team_id, '42');
});

test('missing/rejected token offers login; a missing permission and network/server failures retain credentials for retry', async t => {
  assert.equal(client.savedCloudSession({ ...prusa, printhost_apikey: undefined }, []), undefined);
  const html = client.renderToStaticMarkup(client.createElement(client.PrusaConnectLogin, { onSelectPrinter() {} }));
  assert.ok(html.includes('type="password"'));
  const store = client.usePrinterConnectionStore;
  store.setState({ printers: [prusa], selectedPrinterId: 'other' });
  for (const status of [401, 403, 500]) {
    store.setState({ printers: [{ ...prusa, cloud_refresh_token: undefined }] });
    t.mock.method(globalThis, 'fetch', async () => response({}, status));
    await assert.rejects(validate({ ...prusa, cloud_refresh_token: undefined }), error => {
      assert.equal(client.rejectedCloudSession(error), status === 401);
      return true;
    });
    assert.equal(store.getState().printers[0].printhost_apikey, status === 401 ? undefined : 'fixture-access');
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Synthetic offline'); });
  await assert.rejects(validate(), error => !client.rejectedCloudSession(error));
});

test('provider, region and account matching is deterministic and prefers current credentials', () => {
  const blank = { ...prusa, id: 'new', printhost_apikey: undefined };
  const first = { ...prusa, id: 'a' };
  assert.equal(client.savedCloudSession(blank, [{ ...prusa, id: 'z' }, first]).id, 'a');
  assert.equal(client.savedCloudSession(prusa, [first]), prusa);
  for (const changed of [{ host_type: 'bambu-cloud' }, { print_host: 'other.invalid' }, { cloud_region: 'china' },
{ cloud_account: 'another-account' }])
    assert.equal(client.savedCloudSession({ ...blank, ...changed }, [prusa]), undefined);
});

test('Creality validates later device pages before preserving or clearing the saved selection', async t => {
  const printer = { ...prusa, host_type: 'creality-cloud', print_host: 'api.crealitycloud.com',
    printhost_user: 'fixture-user', serial: 'DN51', cloud_device_id: 'TB51' };
  const pages = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { page } = JSON.parse(options.body);
    pages.push(page);
    const list = page === 1 ? Array.from({ length: 50 }, (_, i) =>
      ({ type: 1, deviceName: `DN${i}`, tbId: `TB${i}` })) : [{ type: 1, deviceName: 'DN51', tbId: 'TB51' }];
    return response({ code: 0, result: { totalCount: 51, list } });
  });
  const session = await validate(printer);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(session.data.length, 51);
  assert.equal(client.applyCloudSession(printer, session).cloud_device_id, 'TB51');
  assert.equal(client.applyCloudSession(printer, session).serial, 'DN51');
  t.mock.method(globalThis, 'fetch', async () => response({ code: 0, result: { totalCount: 1001, list: [] } }));
  await assert.rejects(validate(printer), error => !client.rejectedCloudSession(error));
});

test('Bambu/Creality use bounded existing device APIs and hydrate authenticated choices', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return response(url.endsWith('/preference') ? { uid: 123 } : url.endsWith('/bind') ?
      { devices: [{ dev_id: 'SER123', name: 'Fixture Bambu' }] } :
      { code: 0, result: { list: [{ type: 1, deviceName: 'DN123', tbId: 'TB123', aliasName: 'Fixture Creality' }] } });
  });
  const bambu = await validate({ ...prusa, host_type: 'bambu-cloud', print_host: 'us.mqtt.bambulab.com', serial: 'SER123' });
  assert.equal(bambu.data.username, 'u_123');
  assert.equal(client.applyCloudSession({ ...prusa, serial: 'SER123' }, bambu).serial, 'SER123');
  const creality = await validate({ ...prusa, host_type: 'creality-cloud', print_host: 'api.crealitycloud.cn', cloud_region: 'china',
    printhost_user: '123', local_gateway: 'http://fixture.invalid' });
  assert.ok(requests.at(-1).url.startsWith('/_printer/creality-cloud/china/api/'));
  const html = client.renderToStaticMarkup(client.createElement(client.CrealityCloudLogin, {
    initialSession: { session: { token: 'fixture-access', userId: '123' }, devices: creality.data }, onSelectDevice() {} }));
  assert.ok(html.includes('Fixture Creality'));
  assert.ok(!html.includes('type="password"'));
  assert.ok(requests.every(r => r.options.signal));
  const count = requests.length;
  await assert.rejects(validate({ ...prusa, host_type: 'bambu-cloud', print_host: 'cn.mqtt.bambulab.com' }), /unavailable/);
  assert.equal(requests.length, count, 'China Bambu credentials never reach global API');
});

for (const { host_type, printer = prusa, answer } of [
  { host_type: 'Prusa', answer: url => url.endsWith('/login') ? { user: {} } : { printers: [{ uuid: 'device', name: 'SN', team_id: 42 }] } },
  { host_type: 'Snapmaker', printer: { ...prusa, host_type: 'snapmaker-cloud', print_host: 'id.snapmaker.com', cloud_region: 'global', cloud_account: 'ann@example.invalid' },
    answer: url => url.endsWith('/account') ? { code: 200, data: { id: 'A' } } : { code: 200, data: [{ deviceId: 'device', name: 'Fixture', sn: 'SN' }] } }
]) {
  test(`${host_type}: switching the form to another host and back restores its device`, async t => {
    const returning = { ...printer, printhost_apikey: undefined, cloud_refresh_token: undefined, cloud_account: undefined,
      cloud_device_id: undefined, serial: undefined };
    t.mock.method(globalThis, 'fetch', async url => response(answer(url)));
    const restored = client.applyCloudSession(returning, await validate(client.savedCloudSession(returning, [printer])));
    assert.deepEqual([restored.id, restored.name, restored.cloud_device_id, restored.serial], ['fixture', 'Edited name', 'device', 'SN']);
    assert.equal(client.usePrinterConnectionStore.getState().printers.length, 0);
    const other = client.applyCloudSession(returning, await validate({ ...printer, id: 'another-printer' }));
    assert.equal(other.cloud_device_id, undefined, 'another printer of the account does not supply the device');
  });
}

test("two tabs keep each other's printers and rotated tokens", async t => {
  const listeners = [];
  window.addEventListener = (type, listener) => { if (type === 'storage') listeners.push(listener); };
  t.after(() => delete window.addEventListener);
  const a = (await import(`${clientUrl}?tab-a`)).usePrinterConnectionStore;
  const b = (await import(`${clientUrl}?tab-b`)).usePrinterConnectionStore;
  const written = () => JSON.parse(storage.get('orca-printers')).state.printers;
  a.getState().savePrinter(prusa);
  b.getState().savePrinter({ ...prusa, id: 'second', name: 'Second' });
  await settled();
  assert.deepEqual(written().map(p => p.id), ['fixture', 'second'], 'tab B had not seen the first printer');
  await b.getState().mapPrinters(p => ({ ...p, printhost_apikey: 'rotated', cloud_refresh_token: 'rotated-refresh' }));
  // Tab A only monitors here: nothing it holds goes back to storage.
  const before = storage.get('orca-printers');
  a.setState({ status: 'online' });
  assert.equal(storage.get('orca-printers'), before);
  listeners.forEach(listener => listener({ key: 'orca-printers' }));
  assert.deepEqual(a.getState().printers.map(p => p.printhost_apikey), ['rotated', 'rotated']);
  assert.equal(a.getState().selectedPrinterId, 'fixture', "another tab's choice does not switch this one");
  const unchanged = a.getState().printers[0];
  b.getState().deletePrinter('second');
  a.getState().saveFilaments('fixture', ['PLA'], ['#FFFFFF']);
  await settled();
  assert.deepEqual(written().map(p => [p.id, p.printhost_apikey]), [['fixture', 'rotated']], 'a deleted printer stays deleted');
  const first = a.getState().printers[0];
  b.getState().savePrinter({ ...prusa, id: 'third' });
  await settled();
  listeners.forEach(listener => listener({ key: 'orca-printers' }));
  assert.notEqual(first, unchanged);
  assert.equal(a.getState().printers[0], first, 'untouched printers keep their identity');
});
