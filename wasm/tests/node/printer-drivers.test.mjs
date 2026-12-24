/**
 * The app's printer drivers (wasm/app/src/printers) running against mock printers through the real gateway.
 * The TypeScript sources are bundled with esbuild so the code under test is exactly what the browser runs.
 * Browser globals the drivers use (window, relative fetch URLs) are shimmed to point at the gateway.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { loadDrivers, restoreGlobals, useGateway } from './lib/driverHarness.mjs';
import { listen, sleep, startGateway } from './lib/gatewayHarness.mjs';
import { startMockBambuFtp, startMockMoonraker, startMockOctoPrint, startMockPrusaLink } from './lib/mockPrinters.mjs';

const until = async (predicate, what, ms = 4000) => {
  for (let waited = 0; !predicate() && waited < ms; waited += 20) await sleep(20);
  assert.ok(predicate(), what);
};

const printerOf = (hostType, port, extra = {}) => ({
  id: 'p1', name: 'Mock', host_type: hostType, print_host: `127.0.0.1:${port}`, use_gateway: true, ...extra
});

/** Collects driver output; `stop` ends the connection. */
function watch(api) {
  const watcher = { states: [], errors: [], stop: () => {} };
  watcher.stop = api.connect((s) => watcher.states.push(s), (e) => watcher.errors.push(e.message));
  return watcher;
}

describe('printer drivers', () => {
  let createPrinterApi;
  let gateway; // open
  let readOnlyGateway;
  let offGateway;
  before(async () => {
    ({ createPrinterApi } = await loadDrivers());
    gateway = await startGateway({ proxy: 'private' });
    readOnlyGateway = await startGateway({ proxy: 'private', readOnly: true });
    offGateway = await startGateway({});
    useGateway(gateway);
  });

  after(async () => {
    restoreGlobals();
    await Promise.all([gateway.close(), readOnlyGateway.close(), offGateway.close()]);
  });

  describe('Moonraker', () => {
    let mock;
    before(async () => { mock = await startMockMoonraker(); });
    after(() => mock.close());

    test('test() describes the printer', async () => {
      useGateway(gateway);
      assert.equal(await createPrinterApi(printerOf('moonraker', mock.port)).test(), 'Moonraker v0.9.0-mock on mockhost, Klipper ready');
    });

    test('a Klipper that is busy for a while stays connected, one that stays silent does not', async (t) => {
      useGateway(gateway);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const queries = [];
      const results = { 'printer.objects.list': { objects: ['print_stats'] }, 'printer.objects.subscribe': { status: { print_stats: { state: 'standby' } } },
        'printer.objects.query': { status: {} }, 'server.webcams.list': { webcams: [] }, 'server.files.list': [] };
      let socket;
      t.mock.property(globalThis, 'WebSocket', class {
        constructor() { socket = this; }
        answer({ id, method }) {
          this.onmessage({ data: JSON.stringify({ id, result: results[method] ?? {} }) });
        }
        send(data) {
          const message = JSON.parse(data);
          if (message.method === 'printer.objects.query') queries.push(message);
          else queueMicrotask(() => this.answer(message));
        }
        close() { this.onclose?.(); }
      });
      const w = watch(createPrinterApi(printerOf('moonraker', 1)));
      t.after(w.stop);
      const wait = async (seconds) => { t.mock.timers.tick(seconds * 1000); await new Promise(setImmediate); };
      socket.onopen();
      await wait(0);
      // Homing blocks Klipper for longer than the ten seconds one question may take.
      await wait(10);
      await wait(10.5);
      assert.deepEqual([queries.length, w.errors], [2, []]);
      socket.answer(queries[1]);
      await wait(0);
      await wait(10);
      assert.equal(queries.length, 3, 'the next question comes at the usual time');
      await wait(10);
      assert.deepEqual(w.errors, []);
      await wait(10);
      assert.match(w.errors[0], /not responding/);
    });

    test('missing Moonraker API ports default to 7125 and explicit ports are preserved', async (t) => {
      useGateway(gateway);
      const savedFetch = globalThis.fetch;
      const savedWebSocket = globalThis.WebSocket;
      t.after(() => { globalThis.fetch = savedFetch; globalThis.WebSocket = savedWebSocket; });
      const urls = [];
      globalThis.fetch = async url => {
        urls.push(url);
        return new Response(JSON.stringify({ result: { software_version: 'mock', hostname: 'mock', klippy_state: 'ready' } }));
      };
      globalThis.WebSocket = class {
        constructor(url) { urls.push(url); }
        close() {}
      };
      for (const [address, scheme, host] of [
        ['printer.test', 'http', 'printer.test:7125'],
        ['http://printer.test', 'http', 'printer.test:7125'],
        ['https://printer.test', 'https', 'printer.test:7125'],
        ['[::1]', 'http', '[::1]:7125'],
        ['http://printer.test:80', 'http', 'printer.test'],
        ['https://printer.test:443', 'https', 'printer.test'],
        ['printer.test:8080/api', 'http', 'printer.test:8080/api']
      ]) {
        for (const use_gateway of [false, true]) {
          urls.length = 0;
          const printer = printerOf('moonraker', 1, { print_host: address, use_gateway });
          const api = createPrinterApi(printer);
          await api.test();
          const stop = api.connect(() => {}, () => {});
          stop();
          const wsScheme = scheme === 'https' ? 'wss' : 'ws';
          assert.deepEqual(urls, [
            `/_printer/${scheme}/${host}/server/info`, `/_printer/${scheme}/${host}/printer/info`,
            `${gateway.wsUrl}/_printer/${wsScheme}/${host}/websocket`
          ], address);
          assert.equal(printer.print_host, address, 'saved address is not mutated');
        }
      }
    });

    test('Snapmaker RFID materials preserve tool numbers, unknown spools, black colors and live unloads', async () => {
      const snap = await startMockMoonraker({ filamentStatus: {
        filament_detect: { info: [
          { MAIN_TYPE: 'NONE', ARGB_COLOR: 0xffffffff },
          { MAIN_TYPE: 'PLA', SUB_TYPE: 'Silk', VENDOR: 'Bambu Lab', ARGB_COLOR: 0xff0047bb },
          { MAIN_TYPE: 'PLA', SUB_TYPE: 'Matte', ARGB_COLOR: 0xff000000 },
          { MAIN_TYPE: 'PETG', ARGB_COLOR: 0xffff0000 }
        ] },
        'filament_feed left': { extruder0: { filament_detected: true }, extruder1: { filament_detected: true } },
        'filament_feed right': { extruder2: { filament_detected: true }, extruder3: { filament_detected: false } }
      } });
      useGateway(readOnlyGateway);
      const w = watch(createPrinterApi(printerOf('moonraker', snap.port)));
      try {
        await until(() => w.states.some(s => s.filaments?.length === 3), 'RFID materials from read-only object subscription');
        assert.deepEqual(w.states.at(-1).filaments.map(s => [s.slotIndex, s.material, s.color]), [
          [0, '', undefined], [1, 'PLA', '#0047BB'], [2, 'PLA', '#000000']
        ]);
        snap.push({ 'filament_feed left': { extruder0: { filament_detected: false } } });
        await until(() => w.states.at(-1).filaments.length === 2, 'unloaded spool disappears');
        assert.deepEqual(w.states.at(-1).filaments.map(s => s.slotIndex), [1, 2]);
        assert.equal(snap.started.length, 0);
        assert.equal(snap.uploads.length, 0);
      } finally { w.stop(); await snap.close(); }
    });

    test('Snapmaker manual filament assignments fill non-RFID tools and follow edits', async () => {
      const snap = await startMockMoonraker({ filamentStatus: {
        filament_detect: { info: [{ MAIN_TYPE: 'NONE' }, { MAIN_TYPE: 'PLA', ARGB_COLOR: 0xff0047bb }, { MAIN_TYPE: 'PLA', ARGB_COLOR: 0xff000000 }, { MAIN_TYPE: 'NONE' }] },
        print_task_config: { filament_type: ['PLA', 'PLA', 'PLA', 'PLA'], filament_vendor: ['Generic', 'Bambu Lab', 'Bambu Lab', 'Generic'], filament_color: [0xff8c9099, 0xff0047bb, 0xff000000, 0xffffffff], filament_exist: [true, true, true, true] },
        'filament_feed left': { extruder0: { filament_detected: true }, extruder1: { filament_detected: true } },
        'filament_feed right': { extruder2: { filament_detected: true }, extruder3: { filament_detected: true } }
      } });
      useGateway(readOnlyGateway);
      const w = watch(createPrinterApi(printerOf('moonraker', snap.port)));
      try {
        await until(() => w.states.some(s => s.filaments?.length === 4), 'all four loaded tools arrive');
        assert.deepEqual(w.states.at(-1).filaments.map(s => [s.slotIndex, s.material, s.color]), [
          [0, 'PLA', '#8C9099'], [1, 'PLA', '#0047BB'], [2, 'PLA', '#000000'], [3, 'PLA', '#FFFFFF']
        ]);
        snap.push({ print_task_config: { filament_type: ['PETG', 'PLA', 'PLA', 'PLA'], filament_color: [0xff112233, 0xff0047bb, 0xff000000, 0xffffffff] } });
        await until(() => w.states.at(-1).filaments[0].material === 'PETG', 'manual changes update inventory');
        assert.equal(w.states.at(-1).filaments[0].color, '#112233');
        snap.push({ print_task_config: { filament_exist: [false, true, true, true] } });
        await until(() => w.states.at(-1).filaments.length === 3, 'removed filament is omitted even when metadata remains');
        assert.equal(snap.started.length, 0);
        assert.equal(snap.uploads.length, 0);
      } finally { w.stop(); await snap.close(); }
    });

    test('Spoolman active spool reads pass the read-only gateway and follow changes and clears', async () => {
      const spool = await startMockMoonraker({ spoolman: true, spool: { id: 12, filament: { name: 'Ocean', material: 'PETG', color_hex: '123456' } } });
      useGateway(readOnlyGateway);
      const w = watch(createPrinterApi(printerOf('moonraker', spool.port)));
      try {
        await until(() => w.states.some(s => s.filaments?.[0]?.id === 'spoolman:12'), 'active spool metadata');
        assert.deepEqual(w.states.at(-1).filaments[0], { id: 'spoolman:12', slotIndex: 0, label: 'Spool 12 / Ocean', material: 'PETG', color: '#123456' });
        spool.setSpool({ id: 13, filament: { material: 'PLA', color_hex: '000000' } });
        await until(() => w.states.at(-1).filaments[0]?.id === 'spoolman:13', 'active spool change');
        assert.equal(w.states.at(-1).filaments[0].color, '#000000');
        spool.setSpool(null);
        await until(() => w.states.at(-1).filaments.length === 0, 'active spool clear');
        assert.ok(spool.spoolRequests.every(p => p.request_method === 'GET' && /^\/v1\/spool\/\d+$/.test(p.path) && !p.body));
        assert.equal(spool.uploads.length, 0);
      } finally { w.stop(); await spool.close(); }
    });

    test('connect() builds the dashboard state, follows live updates and reconnects', async () => {
      useGateway(gateway);
      const w = watch(createPrinterApi(printerOf('moonraker', mock.port)));
      await until(() => w.states.some((s) => s.webcams && s.files), 'initial state with cameras and files');
      const first = w.states.at(-1);

      assert.equal(first.state, 'ready');
      assert.deepEqual(first.heaters.map((h) => [h.label, h.kind, h.current, h.target]), [
        ['Extruder 0', 'extruder', 210.2, 215], ['Extruder 1', 'extruder', 35, 0], ['Bed', 'bed', 60.1, 60], ['Chamber', 'chamber', 40, 45]
      ]);
      assert.deepEqual(first.fans.map((f) => [f.label, f.speed]), [['Part cooling', 0.5], ['Aux', 0.25]]);
      assert.deepEqual(first.position, { x: 10, y: 20.5, z: 30.25 });
      assert.equal(first.speedFactor, 100);
      assert.equal(first.flowFactor, 95);
      assert.deepEqual(first.webcams.map((c) => [c.name, c.snapshot]), [['Nozzle cam', false]]); // iframe and disabled cameras are left out
      assert.equal(first.webcams[0].url, `/_printer/http/127.0.0.1:${mock.port}/webcam/?action=stream`);
      assert.deepEqual(first.files.map((f) => f.name), ['new.gcode', 'old.gcode']); // newest first
      assert.equal(first.software, 'Klipper v0.12.0-mock');

      mock.push({
        print_stats: { state: 'printing', filename: 'cube.gcode', print_duration: 300, info: { current_layer: 12, total_layer: 40 } },
        virtual_sdcard: { progress: 0.25 },
        extruder: { temperature: 214.9 }
      });
      await until(() => w.states.at(-1).state === 'printing', 'printing state');
      const printing = w.states.at(-1);
      assert.equal(printing.file, 'cube.gcode');
      assert.equal(printing.progress, 0.25);
      assert.equal(printing.elapsed, 300);
      assert.equal(Math.round(printing.remaining), 900); // 300 s for 25% leaves 900 s
      assert.deepEqual(printing.layer, { current: 12, total: 40 });
      assert.equal(printing.heaters[0].current, 214.9);
      assert.equal(printing.heaters[0].target, 215, 'untouched fields keep their value');

      mock.push({ display_status: { progress: 0.5 } });
      await until(() => w.states.at(-1).progress === 0.5, 'M73 progress wins over file progress');

      mock.push({ print_stats: { state: 'error', message: 'Heater extruder not heating at expected rate' } });
      await until(() => w.states.at(-1).state === 'error', 'error state');
      assert.match(w.states.at(-1).message, /not heating/);

      const before = w.states.length;
      mock.dropConnections();
      await until(() => w.errors.some((e) => /lost/.test(e)), 'lost connection is reported');
      await until(() => w.states.length > before && w.states.at(-1).webcams, 'state returns after reconnecting', 6000);
      w.stop();
    });

    test('a multi-tool machine reports every extruder and the active one', async () => {
      useGateway(gateway);
      const w = watch(createPrinterApi(printerOf('moonraker', mock.port)));
      await until(() => w.states.length > 0, 'state');
      mock.push({ toolhead: { extruder: 'extruder1' } });
      await until(() => w.states.at(-1).activeTool === 'extruder1', 'active tool');
      assert.equal(w.states.at(-1).heaters.filter((h) => h.kind === 'extruder').length, 2);
      w.stop();
    });

    test('upload() sends the exact G-code and only prints when asked', async () => {
      useGateway(gateway);
      const gcode = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 31) & 255);
      const api = createPrinterApi(printerOf('moonraker', mock.port));
      const fractions = [];
      await api.upload({ filename: 'plate 1.gcode', gcode, print: false, onProgress: (f) => fractions.push(f) });
      assert.equal(mock.uploads.at(-1).filename, 'plate 1.gcode');
      assert.equal(mock.uploads.at(-1).root, 'gcodes');
      assert.equal(mock.uploads.at(-1).print, false);
      assert.ok(Buffer.from(gcode).equals(mock.uploads.at(-1).content));
      assert.deepEqual(mock.started, []);
      assert.equal(fractions.at(-1), 1);

      await api.upload({ filename: 'go.gcode', gcode, print: true });
      assert.equal(mock.uploads.at(-1).print, true);
      assert.deepEqual(mock.started, ['go.gcode']);
    });

    test('upload() says when the print was queued, only stored, or not mentioned', async (t) => {
      useGateway(gateway);
      t.after(() => { mock.print = { print_started: true, print_queued: false }; });
      const api = createPrinterApi(printerOf('moonraker', mock.port));
      const print = (print = true) => api.upload({ filename: 'a.gcode', gcode: new Uint8Array([71]), print });
      for (const [answer, outcome] of [[{ print_started: true, print_queued: false }, undefined], [{ print_started: false, print_queued: true }, 'queued'],
        [{ print_started: false, print_queued: false }, 'stored'], [{}, 'unknown']]) {
        mock.print = answer;
        assert.equal(await print(), outcome);
      }
      assert.equal(await print(false), undefined, 'no print was asked for');
    });

    test('read-only gateway: the dashboard works and no request could change the printer', async () => {
      useGateway(readOnlyGateway);
      mock.rpcMethods.length = 0;
      mock.httpRequests.length = 0;
      const api = createPrinterApi(printerOf('moonraker', mock.port));
      assert.match(await api.test(), /Moonraker/);
      const w = watch(api);
      await until(() => w.states.some((s) => s.webcams && s.files), 'full dashboard through the read-only gateway');
      w.stop();
      const ALLOWED = ['server.connection.identify', 'printer.objects.list', 'printer.objects.subscribe', 'server.webcams.list', 'server.files.list', 'printer.info', 'server.info'];
      assert.deepEqual([...new Set(mock.rpcMethods)].sort(), ALLOWED.sort());
      assert.ok(mock.httpRequests.every((r) => r.method === 'GET'));

      await assert.rejects(api.upload({ filename: 'x.gcode', gcode: new Uint8Array(4), print: false }), /Read-only mode/);
    });

    test('explains a gateway that is off and a printer that is not there', async () => {
      useGateway(offGateway);
      await assert.rejects(createPrinterApi(printerOf('moonraker', mock.port)).test(), /gateway is off/);

      useGateway(gateway);
      const free = await new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
      });
      await assert.rejects(createPrinterApi(printerOf('moonraker', free)).test(), /refused/);
    });
  });

  describe('OctoPrint', () => {
    let mock;
    before(async () => { mock = await startMockOctoPrint({ apiKey: 'KEY' }); });
    after(() => mock.close());

    test('test(), state and upload', async () => {
      useGateway(gateway);
      const printer = printerOf('octoprint', mock.port, { printhost_apikey: 'KEY' });
      const api = createPrinterApi(printer);
      assert.equal(await api.test(), 'OctoPrint 1.10.0');

      const w = watch(api);
      await until(() => w.states.length > 0, 'first state');
      assert.equal(w.states[0].state, 'ready');
      assert.deepEqual(w.states[0].heaters.map((h) => [h.label, h.current, h.target]), [['Nozzle', 205.5, 210], ['Tool 1', 30, 0], ['Bed', 58, 60]]);

      const gcode = new Uint8Array([1, 2, 3, 4, 5]);
      await api.upload({ filename: 'a.gcode', gcode, print: true });
      assert.deepEqual([mock.uploads[0].select, mock.uploads[0].print, mock.uploads[0].filename], ['true', true, 'a.gcode']);
      assert.ok(Buffer.from(gcode).equals(mock.uploads[0].content));
      await until(() => w.states.at(-1).state === 'printing', 'printing after the upload', 6000);
      assert.equal(w.states.at(-1).progress, 0.425);
      assert.equal(w.states.at(-1).file, 'cube.gcode');
      assert.equal(w.states.at(-1).remaining, 400);
      w.stop();
    });

    test('a wrong API key is reported', async () => {
      useGateway(gateway);
      await assert.rejects(createPrinterApi(printerOf('octoprint', mock.port, { printhost_apikey: 'nope' })).test(), /403/);
    });
  });

  describe('Prusa Connect', () => {
    const start = (putUpload) => new Promise((resolve) => {
      const mock = { requests: [] };
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          mock.requests.push({ method: req.method, url: req.url, key: req.headers['x-api-key'], headers: req.headers, body: Buffer.concat(chunks) });
          if (req.headers['x-api-key'] !== 'KEY') { res.writeHead(401); return res.end(); }
          if (req.url === '/api/version') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ api: '0.1', text: 'PrusaLink 0.7', capabilities: { 'upload-by-put': putUpload } }));
          }
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end('{}');
        });
      });
      server.listen(0, '127.0.0.1', () => { mock.port = server.address().port; mock.close = () => { server.closeAllConnections(); server.close(); }; resolve(mock); });
    });

    test('test() and upload by PUT when the service supports it', async () => {
      const mock = await start(true);
      try {
        useGateway(gateway);
        const api = createPrinterApi(printerOf('prusaconnect', mock.port, { printhost_apikey: 'KEY' }));
        assert.match(await api.test(), /Prusa Connect is working \(PrusaLink 0\.7\)/);
        await api.upload({ filename: 'a b.gcode', gcode: new Uint8Array([1, 2, 3]), print: true });
        const put = mock.requests.at(-1);
        assert.deepEqual([put.method, put.url, put.headers['print-after-upload'], put.headers['content-type']], ['PUT', '/api/v1/files/local/a%20b.gcode', '?1', 'text/x.gcode']);
        assert.deepEqual([...put.body], [1, 2, 3]);
        await api.upload({ filename: 'b.gcode', gcode: new Uint8Array([4]), print: false });
        assert.equal(mock.requests.at(-1).headers['print-after-upload'], undefined);
      } finally { mock.close(); }
    });

    test('upload by multipart POST otherwise, and a wrong key is reported', async () => {
      const mock = await start(false);
      try {
        useGateway(gateway);
        const api = createPrinterApi(printerOf('prusaconnect', mock.port, { printhost_apikey: 'KEY' }));
        await api.upload({ filename: 'c.gcode', gcode: new Uint8Array([7, 8]), print: true });
        const post = mock.requests.at(-1);
        assert.deepEqual([post.method, post.url], ['POST', '/api/files/local']);
        const text = post.body.toString('latin1');
        assert.match(text, /name="to_print"\r\n\r\nTrue/);
        assert.match(text, /filename="c\.gcode"/);
        await assert.rejects(createPrinterApi(printerOf('prusaconnect', mock.port, { printhost_apikey: 'nope' })).test(), /401/);
      } finally { mock.close(); }
    });
  });

  describe('PrusaLink', () => {
    let mock;
    before(async () => { mock = await startMockPrusaLink(); });
    after(() => mock.close());

    test('digest login through the gateway, state and upload', async () => {
      useGateway(gateway);
      const printer = printerOf('prusalink', mock.port, { printhost_user: 'maker', printhost_password: 'secret' });
      const api = createPrinterApi(printer);
      assert.equal(await api.test(), 'PrusaLink 2.1.2 PrusaLink MK4');

      const w = watch(api);
      await until(() => w.states.some((s) => s.file), 'state with the file name');
      const state = w.states.at(-1);
      assert.equal(state.state, 'printing');
      assert.equal(state.progress, 0.42);
      assert.equal(state.remaining, 600);
      assert.equal(state.file, 'cube.gcode');
      assert.deepEqual(state.heaters.map((h) => [h.label, h.current, h.target]), [['Nozzle', 214.8, 215], ['Bed', 59.9, 60]]);
      assert.equal(state.speedFactor, 120);
      w.stop();

      const gcode = new Uint8Array([9, 8, 7, 6]);
      await api.upload({ filename: 'my part.gcode', gcode, print: true });
      const up = mock.uploads.at(-1);
      assert.equal(up.path, '/api/v1/files/usb/my%20part.gcode');
      assert.equal(up.printAfter, '?1');
      assert.equal(up.overwrite, '?1');
      assert.ok(Buffer.from(gcode).equals(up.content));
      await api.upload({ filename: 'b.gcode', gcode, print: false });
      assert.equal(mock.uploads.at(-1).printAfter, '?0');
      // The file starts with the upload here, so the check comes before it.
      await assert.rejects(api.upload({ filename: 'c.gcode', gcode, print: true, beforeStart: () => { throw new Error('The printer was removed.'); } }), /was removed/);
      assert.equal(mock.uploads.at(-1).path, '/api/v1/files/usb/b.gcode');
    });

    test('a command goes to the job that was reported last, even when the next one has started', async (t) => {
      useGateway(gateway);
      const api = createPrinterApi(printerOf('prusalink', mock.port, { printhost_user: 'maker', printhost_password: 'secret' }));
      const states = [];
      let report = () => {};
      const stop = api.connect((state) => { states.push(state); report(); }, () => {}, { pollIntervalMs: 60 });
      t.after(stop);
      const nextState = () => new Promise((resolve) => { report = resolve; });
      await nextState();
      assert.equal(states.at(-1).jobId, 7);
      mock.jobId = 8;
      await api.cancelPrint();
      await until(() => states.at(-1).jobId === 8, 'the next job is reported');
      await api.pausePrint();
      assert.deepEqual(mock.commands, ['DELETE /api/v1/job/7', 'PUT /api/v1/job/8/pause']);
      mock.jobId = undefined;
      await until(() => states.at(-1).jobId === undefined, 'no job is reported');
      await assert.rejects(api.cancelPrint(), /No active job/);
      assert.equal(mock.commands.length, 2);
    });

    test('a wrong password is reported as rejected credentials', async () => {
      useGateway(gateway);
      const printer = printerOf('prusalink', mock.port, { printhost_user: 'maker', printhost_password: 'wrong' });
      await assert.rejects(createPrinterApi(printer).test(), /rejected the credentials/);
    });
  });

  describe('Bambu Lab', () => {
    const SERIAL = '01S00A000000000';
    let broker;
    let tcp;
    let brokerPort;
    let ftp;
    let bambuGateway;
    let received;
    const sockets = new Set();

    before(async () => {
      broker = await Aedes.createBroker();
      broker.authenticate = (_c, user, pass, cb) => cb(null, user === 'bblp' && pass?.toString() === '12345678');
      broker.on('publish', (packet, client) => client && received.push({ topic: packet.topic, payload: JSON.parse(packet.payload.toString()) }));
      tcp = net.createServer(broker.handle);
      tcp.on('connection', (s) => sockets.add(s));
      brokerPort = await listen(tcp);
      ftp = await startMockBambuFtp('12345678');
      bambuGateway = await startGateway({ proxy: 'private', bambu: { mqttProtocol: 'mqtt', mqttPort: brokerPort, ftpPort: ftp.port, ftpSecure: false } });
    });

    after(async () => {
      await bambuGateway.close();
      await ftp.close();
      sockets.forEach((s) => s.destroy());
      await Promise.race([new Promise((r) => broker.close(r)), sleep(2000)]);
      await new Promise((r) => tcp.close(r));
    });

    const bambu = (extra = {}) => printerOf('bambu', 1, { print_host: '127.0.0.1', serial: SERIAL, printhost_apikey: '12345678', ...extra });

    test('reports become dashboard state, including partial updates', async () => {
      received = [];
      useGateway(bambuGateway);
      const w = watch(createPrinterApi(bambu()));
      await until(() => received.some((m) => m.payload.pushing), 'the bridge asked for a full report');

      const printer = mqtt.connect({ protocol: 'mqtt', host: '127.0.0.1', port: brokerPort, username: 'bblp', password: '12345678' });
      await new Promise((resolve) => printer.on('connect', resolve));
      printer.publish(`device/${SERIAL}/report`, JSON.stringify({ print: {
        gcode_state: 'RUNNING', mc_percent: 42, mc_remaining_time: 30, layer_num: 10, total_layer_num: 100, subtask_name: 'benchy',
        nozzle_temper: 215.5, nozzle_target_temper: 220, bed_temper: 59.8, bed_target_temper: 60, chamber_temper: 31, spd_lvl: 3, cooling_fan_speed: '15'
      } }));
      await until(() => w.states.at(-1)?.state === 'printing', 'printing state');
      let state = w.states.at(-1);
      assert.equal(state.progress, 0.42);
      assert.equal(state.remaining, 1800);
      assert.deepEqual(state.layer, { current: 10, total: 100 });
      assert.equal(state.file, 'benchy');
      assert.deepEqual(state.heaters.map((h) => [h.label, h.current, h.target]), [['Nozzle', 215.5, 220], ['Bed', 59.8, 60], ['Chamber', 31, 0]]);
      assert.equal(state.speedFactor, 124);
      assert.equal(state.fans[0].speed, 1);

      printer.publish(`device/${SERIAL}/report`, JSON.stringify({ print: { mc_percent: 50, nozzle_temper: 216 } }));
      await until(() => w.states.at(-1).progress === 0.5, 'partial update merged');
      assert.equal(w.states.at(-1).heaters[1].current, 59.8, 'untouched values stay');
      assert.equal(w.states.at(-1).heaters[0].current, 216);
      printer.end(true);
      w.stop();
    });

    test('test() succeeds with the right access code and explains a wrong one', async () => {
      useGateway(bambuGateway);
      // The bridge answers a connection test once the printer sends a report.
      const api = createPrinterApi(bambu({ use_gateway: false })); // Legacy direct flag still uses the server.
      const printer = mqtt.connect({ protocol: 'mqtt', host: '127.0.0.1', port: brokerPort, username: 'bblp', password: '12345678' });
      await new Promise((resolve) => printer.on('connect', resolve));
      const timer = setInterval(() => printer.publish(`device/${SERIAL}/report`, JSON.stringify({ print: { gcode_state: 'IDLE' } })), 100);
      assert.match(await api.test(), /Bambu Lab .* connected/);
      clearInterval(timer);
      printer.end(true);

      await assert.rejects(createPrinterApi(bambu({ printhost_apikey: 'wrong' })).test(), /./);
    });

    test('a command succeeds only when the printer accepts it', async (t) => {
      useGateway(bambuGateway);
      const printer = mqtt.connect({ protocol: 'mqtt', host: '127.0.0.1', port: brokerPort, username: 'bblp', password: '12345678' });
      t.after(() => printer.end(true));
      await new Promise((resolve) => printer.on('connect', resolve));
      await new Promise((resolve) => printer.subscribe(`device/${SERIAL}/request`, resolve));
      let verdict = { result: 'success' };
      const asked = [];
      printer.on('message', (_topic, data) => {
        const { print } = JSON.parse(data);
        if (!print) return;
        asked.push(print.command);
        printer.publish(`device/${SERIAL}/report`, JSON.stringify({ print: { command: print.command, sequence_id: print.sequence_id, ...verdict } }));
      });
      const api = createPrinterApi(bambu());
      // A control goes over the monitoring connection only: without one, nothing is sent.
      await assert.rejects(api.pausePrint(), /not connected\. Nothing was sent/);
      assert.deepEqual(asked, []);

      // The file goes over FTP. A transfer that fails starts nothing.
      const cube = { filename: 'cube.gcode', gcode: randomBytes(300_000), print: true };
      await assert.rejects(createPrinterApi(bambu({ printhost_apikey: 'wrong' })).upload(cube), /FTP upload failed: .*Login incorrect/);
      ftp.refusal = '552 No space left';
      await assert.rejects(api.upload(cube), /FTP upload failed: .*No space left/);
      ftp.refusal = '';
      assert.deepEqual([asked, ftp.files], [[], []]);

      verdict = { result: 'fail', reason: 'nothing is printing' };
      await assert.rejects(api.upload(cube), /^Error: The file was uploaded\. The printer refused the command: nothing is printing$/);
      assert.deepEqual([asked, ftp.files.map(({ name }) => name)], [['gcode_file'], ['cube.gcode']]);
      assert.ok(ftp.files[0].content.equals(cube.gcode), 'the printer has the file byte for byte');
      // Checked right before the start: the file is there by then, and is not started.
      asked.length = 0;
      const removed = () => { throw new Error('The printer was removed.'); };
      await assert.rejects(api.upload({ ...cube, beforeStart: removed }), /The printer was removed/);
      assert.deepEqual([asked, ftp.files.length], [[], 2]);

      // The open monitoring connection carries the controls and reads the replies.
      const w = watch(api);
      try {
        await until(() => api.activeBridge?.socket.readyState === 1, 'the monitoring connection opens');
        await assert.rejects(api.cancelPrint(), /refused the command: nothing is printing/);
        verdict = { result: 'SUCCESS' };
        asked.length = 0;
        await api.pausePrint();
        await api.resumePrint();
        assert.deepEqual(asked, ['pause', 'resume']);
      } finally { w.stop(); }
      await assert.rejects(api.resumePrint(), /not connected\. Nothing was sent/);
    });

    /** A monitored printer whose bridge and clock the test controls. */
    function quietPrinter(t) {
      useGateway(bambuGateway);
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
      const sent = [];
      let socket;
      t.mock.property(globalThis, 'WebSocket', class {
        static OPEN = 1;
        readyState = 1;
        constructor() { socket = this; }
        send(data) { sent.push(JSON.parse(data).payload); }
        close() { this.readyState = 3; this.onclose?.(); }
      });
      const api = createPrinterApi(bambu());
      const w = watch(api);
      t.after(w.stop);
      const receive = (message) => socket.onmessage({ data: JSON.stringify(message) });
      const report = (print) => receive({ type: 'report', payload: { print } });
      report({ gcode_state: 'RUNNING', nozzle_temper: 215 });
      return { api, w, receive, report, wait: (seconds) => t.mock.timers.tick(seconds * 1000), asked: () => sent.filter((payload) => payload?.pushing).length,
        /** The clock goes on while no timer runs. */
        sleep: (seconds) => t.mock.timers.setTime(Date.now() + seconds * 1000) };
    }

    test('empty reports and command replies are no sign of life', (t) => {
      const { w, report, wait, asked } = quietPrinter(t);
      wait(15);
      assert.equal(asked(), 1);
      for (const print of [{}, { command: 'pause', result: 'success' }, { command: 'push_status', msg: 1, sequence_id: '7' }]) report(print);
      wait(10);
      assert.match(w.errors[0], /not responding/);
      assert.equal(w.states.length, 1);
    });

    test('after the computer slept, the printer is asked once more before it counts as silent', (t) => {
      const { w, report, wait, asked, sleep: nap } = quietPrinter(t);
      wait(15);
      nap(60);
      wait(10);
      assert.deepEqual([asked(), w.errors], [2, []]);
      report({ gcode_state: 'RUNNING' });
      wait(30);
      nap(60);
      wait(10);
      assert.deepEqual([asked(), w.errors], [4, []]);
      // A second nap does not buy it a third question.
      nap(60);
      wait(10);
      assert.equal(asked(), 4);
      assert.match(w.errors[0], /not responding/);
    });

    test('a command the gateway refuses fails, and monitoring goes on', async (t) => {
      const { api, w, receive } = quietPrinter(t);
      const refused = assert.rejects(api.pausePrint(), (error) => error.refused && /gateway policy/.test(error.message));
      receive({ type: 'error', message: 'Refused: command not allowed by gateway policy', refused: true });
      await refused;
      assert.deepEqual(w.errors, []);
    });

    test('before a command, a reading older than 25 seconds is asked for again', async (t) => {
      const { api, w, report, wait, asked } = quietPrinter(t);
      wait(15);
      report({ gcode_state: 'RUNNING' });
      // This printer only speaks when asked, so the next regular question comes after 30 seconds.
      wait(24);
      await api.refreshState();
      assert.equal(asked(), 1, 'a recent reading is good enough');
      wait(1);
      let fresh = false;
      const refresh = api.refreshState().then(() => { fresh = true; });
      assert.equal(asked(), 2);
      report({});
      await new Promise(setImmediate);
      assert.equal(fresh, false);
      report({ gcode_state: 'PAUSE' });
      await refresh;
      assert.equal(w.states.at(-1).state, 'paused');

      // No answer: the command is not sent, and the printer counts as gone.
      wait(25);
      const unanswered = assert.rejects(api.refreshState(), /Nothing was sent/);
      wait(10);
      await unanswered;
      assert.match(w.errors[0], /not responding/);
      await assert.rejects(api.refreshState(), /not connected/);
    });
  });
});
