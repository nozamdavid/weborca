import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../deploy/server.mjs');
const DEFAULT_STEPS = 'layer_height,wall_loops,sparse_infill_density,sparse_infill_pattern,enable_support,support_type';
const CANARY = 'CANARY_SECRET_VALUE_12345';

let tmp;
let port;
const running = new Set();

// server.mjs serves dist/ next to itself by default; run a temp copy on a free port.
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-deploy-config-'));
  fs.mkdirSync(path.join(tmp, 'dist', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'dist', 'preview'));
  fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<!doctype html><title>spa</title>');
  fs.writeFileSync(path.join(tmp, 'dist', 'assets', 'a.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]));
  fs.writeFileSync(path.join(tmp, 'dist', 'preview', 'orca_preview.js'), 'export default {};');
  port = await freePort();
  for (const file of ['server.mjs', 'coep.mjs', 'model-thumbnail.mjs']) {
    fs.copyFileSync(path.join(path.dirname(serverSource), file), path.join(tmp, file));
  }
});

after(() => {
  for (const child of running) child.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: found } = probe.address();
      probe.close(() => resolve(found));
    });
    probe.on('error', reject);
  });
}

async function start(extraEnv) {
  const env = { PATH: process.env.PATH, UNRELATED_CANARY: CANARY, PORT: String(port), ORCA_BIND: '127.0.0.1', ...extraEnv };
  const child = spawn(process.execPath, [path.join(tmp, 'server.mjs')], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'inherit'] });
  running.add(child);
  child.exited = new Promise(resolve => child.on('exit', (code, signal) => { running.delete(child); resolve({ code, signal }); }));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
    child.on('exit', () => reject(new Error('server exited before listening')));
  });
  return child;
}

const get = (pathname, host = 'weborca.noz.am', headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: pathname, headers: { host, ...headers } }, res => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      resolve({ status: res.statusCode, headers: { get: name => res.headers[name] }, text: async () => body, json: async () => JSON.parse(body) });
    });
  }).on('error', reject);
});

test('explicit MOBILE_SLICE_STEPS is served verbatim and the process stops on SIGTERM', async () => {
  const steps = 'enable_support,support_type,infill_pct,infill_pattern';
  const child = await start({ MOBILE_SLICE_STEPS: steps });

  const health = await get('/healthz');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.equal((await get('/healthz', 'evil.example')).status, 421);
  assert.equal((await get('/healthz', 'localhost')).status, 200);

  const config = await get('/app-config.json');
  assert.equal(config.status, 200);
  assert.match(config.headers.get('content-type'), /^application\/json/);
  assert.equal(config.headers.get('cache-control'), 'no-store');
  const text = await config.text();
  assert.deepEqual(JSON.parse(text), { mobileSliceSteps: steps });
  assert.ok(!text.includes(CANARY), 'unrelated environment value leaked');

  // Cross-origin isolation headers the threaded WASM engine needs, plus SPA and asset handling.
  const spa = await get('/calibration');
  assert.equal(spa.status, 200);
  assert.match(spa.headers.get('content-type'), /^text\/html/);
  assert.match(await spa.text(), /<title>spa<\/title>/);
  assert.equal(spa.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(spa.headers.get('cross-origin-embedder-policy'), 'require-corp');
  for (const route of ['/prepare', '/preview', '/preview/', '/preview?scheme=Speed', '/device', '/calibration']) {
    const response = await get(route);
    assert.equal(response.status, 200, `${route} opens the app directly`);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(await response.text(), /<title>spa<\/title>/);
  }
  const previewScript = await get('/preview/orca_preview.js');
  assert.equal(previewScript.status, 200);
  assert.equal(previewScript.headers.get('content-type'), 'application/javascript');
  for (const route of ['/preview/missing.js', '/preview/missing.wasm', '/preview/missing', '/preview/nested/']) {
    assert.equal((await get(route)).status, 404, `${route} never falls back to HTML`);
  }
  const wasm = await get('/assets/a.wasm');
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal(wasm.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(wasm.headers.get('cache-control'), /immutable/);
  assert.equal((await get('/assets/missing.js')).status, 404);

  child.kill('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('unset MOBILE_SLICE_STEPS serves the build-time default; empty stays empty', async () => {
  let child = await start({});
  assert.deepEqual(await (await get('/app-config.json')).json(), { mobileSliceSteps: DEFAULT_STEPS });
  child.kill('SIGTERM');
  await child.exited;

  child = await start({ MOBILE_SLICE_STEPS: '' });
  assert.deepEqual(await (await get('/app-config.json')).json(), { mobileSliceSteps: '' });
  child.kill('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('dropped upgrades do not stop the server and interrupted downloads close their file', async () => {
  const big = path.join(tmp, 'dist', 'assets', 'big.bin');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 32 * 1024 * 1024); // more than the socket buffers hold
  const child = await start({});
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(
        'GET /nothing HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n', () => socket.resetAndDestroy()));
      socket.on('error', () => {});
      socket.on('close', () => setTimeout(resolve, 2));
    });
  }
  assert.equal((await get('/healthz')).status, 200);

  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => {
      const req = http.get({ host: '127.0.0.1', port, path: '/assets/big.bin', headers: { host: 'localhost' }, agent: false }, res => {
        res.once('data', () => req.destroy());
        res.on('error', () => {});
        res.on('close', resolve);
      });
      req.on('error', () => {});
    });
  }
  const open = () => fs.readdirSync(`/proc/${child.pid}/fd`).filter(fd => {
    try { return fs.readlinkSync(`/proc/${child.pid}/fd/${fd}`) === big; } catch { return false; }
  }).length;
  if (process.platform === 'linux') {
    for (let i = 0; i < 50 && open(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(open(), 0);
  }
  child.kill('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('every engine pair carries its own release headers, validators and conflict check', async () => {
  const pairs = ['', 'memory64/', 'wasm32/'];
  for (const [i, directory] of pairs.entries()) {
    fs.mkdirSync(path.join(tmp, 'dist', 'engine', directory), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'dist', 'engine', directory, 'orca_engine.mjs'), `export default ${i};`);
    fs.writeFileSync(path.join(tmp, 'dist', 'engine', directory, 'orca_engine.wasm'), 'w'.repeat(10 + i));
  }
  const child = await start({});
  const versions = new Set();
  for (const [i, directory] of pairs.entries()) {
    const wasm = await get(`/engine/${directory}orca_engine.wasm`);
    const module = await get(`/engine/${directory}orca_engine.mjs`);
    const version = wasm.headers.get('x-orca-engine-version');
    assert.match(version, /^[a-f0-9]{64}$/, directory);
    assert.equal(module.headers.get('x-orca-engine-version'), version);
    assert.equal(wasm.headers.get('x-orca-decoded-length'), String(10 + i));
    versions.add(version);
    const unchanged = await get(`/engine/${directory}orca_engine.wasm`, 'localhost', { 'if-none-match': wasm.headers.get('etag') });
    assert.equal(unchanged.status, 304);
    assert.equal((await get(`/engine/${directory}orca_engine.wasm?v=${version}`)).status, 200);
    assert.equal((await get(`/engine/${directory}orca_engine.wasm?v=${'0'.repeat(64)}`)).status, 409);
  }
  assert.equal(versions.size, 3);
  child.kill('SIGTERM');
  await child.exited;
});

test('Compose passes one COEP value to the build and the server', () => {
  const compose = fs.readFileSync(path.resolve(path.dirname(serverSource), '../../compose.staging.yaml'), 'utf8');
  const [, build] = /VITE_COEP: (\S+)/.exec(compose) ?? [];
  const [, runtime] = /ORCA_COEP: (\S+)/.exec(compose) ?? [];
  assert.equal(build, '${ORCA_COEP:-credentialless}');
  assert.equal(runtime, build);
});

test('server default, Vite default, Dockerfile and Compose defaults agree', () => {
  const root = path.resolve(path.dirname(serverSource), '..');
  const files = [
    path.join(root, 'app/vite.config.ts'),
    path.join(root, 'deploy/Dockerfile'),
    path.join(root, '../compose.staging.yaml'),
    serverSource
  ];
  for (const file of files) assert.ok(fs.readFileSync(file, 'utf8').includes(DEFAULT_STEPS), `${file} default differs`);
});

test('only uploads may take longer than five minutes to send a body', async () => {
  const source = fs.readFileSync(serverSource, 'utf8');
  const quick = source.replace('BODY_TIMEOUT_MS = 5 * 60_000', 'BODY_TIMEOUT_MS = 200');
  assert.notEqual(quick, source);
  fs.writeFileSync(path.join(tmp, 'server.mjs'), quick);
  fs.writeFileSync(path.join(tmp, 'dist', 'assets', 'large.bin'), Buffer.alloc(8e6));
  const child = await start();
  const cutOff = request => new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${request} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9\r\n\r\nhalf`));
    socket.resume();
    socket.on('close', () => resolve(true));
    setTimeout(() => { resolve(false); socket.destroy(); }, 1000);
  });
  const slowDownload = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/assets/large.bin', headers: { host: 'localhost' } }, res => {
      let size = 0;
      setTimeout(() => res.on('data', chunk => { size += chunk.length; }), 600);
      res.on('end', () => resolve(size)).on('error', reject);
    }).on('error', reject);
  });
  assert.deepEqual(await Promise.all([
    cutOff('POST /_printer/bambu-cloud/api/v1/user-service/user/login'),
    cutOff('PUT /_printer/prusa-connect/app/teams/1/files/raw?upload_id=1'),
    cutOff('POST /_printer/prusa-connect/app/teams/1/files/raw?upload_id=1'),
    cutOff('PUT /_octoeverywhere/plugin/files/upload?filename=a.gcode'),
    cutOff('POST /_octoeverywhere/native/server/files/upload'),
    cutOff('PUT /_octoeverywhere/native/api/v1/files/usb/a.gcode'),
    cutOff('POST /_octoeverywhere/plugin/start'),
    slowDownload()
  ]), [true, false, true, false, false, false, true, 8e6]);
  child.kill('SIGTERM');
  await child.exited;
  fs.writeFileSync(path.join(tmp, 'server.mjs'), source);
});
