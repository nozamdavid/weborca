import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

const resolveDir = new URL('../../app', import.meta.url).pathname;
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

// The real Prusa driver and Device panel in Chromium, against a synthetic same-origin gateway.
async function bundle() {
  const stubs = {
    session: `import {usePrinterConnectionStore as store} from '${resolveDir}/src/printers/connectionStore';
      export const getCurrentPrinterApi=()=>store.getState().activeApi; export const reconnectPrinterSession=()=>{};`,
    api: 'export const createPrinterApi=()=>({});',
    i18n: 'export const useTranslation=()=>({t:s=>s}); export const translate=s=>s;',
    appStore: `export const useAppStore=select=>select({selectedPrinter:''});`,
    useMobile: 'export const useMobile=()=>false;',
  };
  const result = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {DevicePanel} from './src/printers/DevicePanel';
    import {PrusaConnectApi} from './src/printers/prusaConnect';
    import {usePrinterConnectionStore as store} from './src/printers/connectionStore';
    const root = createRoot(document.getElementById('root'));
    let stop;
    window.fixture = {
      show(printer) {
        const api = new PrusaConnectApi(printer);
        store.setState({ printers: [printer], selectedPrinterId: printer.id, activeApi: api, status: 'online', monitoringPaused: false });
        stop = api.connect(liveState => store.setState({ liveState }), () => {});
        root.render(<DevicePanel active={true}/>);
      },
      unmount() { stop(); root.unmount(); }
    };`, resolveDir, loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, outdir: 'out',
    external: ['/fonts/*', '/icons/*'], define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /\// }, args => { const name = args.path.split('/').at(-1); if (name in stubs) return { path: name, namespace: 'stub' }; });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], resolveDir, loader: 'tsx' }));
    } }] });
  return result.outputFiles.find(file => file.path.endsWith('.js')).text;
}

test('a Prusa camera sends the token in a header and releases each blob address', async t => {
  const js = await bundle();
  const snapshots = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<div id="root"></div><script>${js}</script>`);
    if (url.pathname.endsWith('/camera/snapshot')) {
      snapshots.push({ address: req.url, camera: url.searchParams.get('cam_id'), authorization: req.headers.authorization });
      return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(jpeg);
    }
    const body = url.pathname.endsWith('/cameras') ? { cameras: [{ id: 'cam-01', name: 'Front' }, { id: 'cam-02', name: 'Side' }] }
      : url.pathname.endsWith('/materials') ? { tools: [] } : { connect_state: 'READY' };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); server.closeAllConnections(); server.close(); });

  const page = await browser.newPage();
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.blobs = new Set();
    URL.createObjectURL = blob => { const address = create(blob); window.blobs.add(address); return address; };
    URL.revokeObjectURL = address => { window.blobs.delete(address); revoke(address); };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(() => window.fixture.show({ id: 'fixture', name: 'Fixture', host_type: 'prusaconnect',
    print_host: 'connect.prusa3d.com', cloud_device_id: 'fixture', printhost_apikey: 'synthetic-token' }));

  const image = page.locator('#device-camera img');
  const shown = () => image.getAttribute('src');
  await page.waitForFunction(() => document.querySelector('#device-camera img')?.src.startsWith('blob:'));
  const first = await shown();
  await page.waitForFunction(previous => document.querySelector('#device-camera img').src !== previous, first);
  assert.deepEqual(await page.evaluate(() => [...window.blobs]), [await shown()], 'a refresh releases the previous frame');

  await page.locator('#device-camera select').selectOption('1');
  await page.waitForFunction(() => document.querySelector('#device-camera img')?.src.startsWith('blob:'));
  assert.equal(snapshots.at(-1).camera, 'cam-02');
  assert.deepEqual(await page.evaluate(() => [...window.blobs]), [await shown()], 'a camera change releases the other camera');

  for (const request of snapshots) {
    assert.equal(request.authorization, 'Bearer synthetic-token');
    assert.doesNotMatch(request.address, /token/);
  }
  await page.evaluate(() => window.fixture.unmount());
  assert.deepEqual(await page.evaluate(() => [...window.blobs]), [], 'unmounting releases the last frame');
  const count = snapshots.length;
  await page.waitForTimeout(2500);
  assert.equal(snapshots.length, count, 'no frames are fetched after unmounting');
});
