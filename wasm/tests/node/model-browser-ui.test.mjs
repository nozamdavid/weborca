import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';
import { createThumbnailHandler } from '../../deploy/model-thumbnail.mjs';

const resolveDir = new URL('../../app', import.meta.url).pathname;
let browser, js, css;

// The real Models component in Chromium with a synthetic catalog. Nothing leaves this machine.
before(async () => {
  const stubs = {
    i18n: `export const translate = s => s;
      export const useTranslation = () => ({ language: 'de', t: (s, values = {}) => s.replace(/\\{\\{(\\w+)\\}\\}/g, (_, key) => values[key]) });`,
    bambuCloud: 'export const makerWorldDownload = async () => ""; export const makerWorldFile = () => new Promise((_, reject) => { window.fixture.fail = (text, status) => reject(Object.assign(new Error(text), { status })); });',
    projectActions: 'export const requestOpenProject = load => new Promise((resolve, reject) => { window.fixture.approve = () => load().then(resolve, reject); });',
    HelpDialogs: 'export const useHelpStore = { getState: () => ({ open() {} }) };',
    bambuAccount: 'export const accountPrinter = {}; export const useBambuAccount = { getState: () => ({ account: { accessToken: "synthetic" } }) };',
    connectionStore: 'export const usePrinterConnectionStore = { getState: () => ({ printers: [] }) };',
    useMobile: 'export const useMobile = () => false;',
  };
  const result = await build({ stdin: { contents: `
    import React from 'react'; import { createRoot } from 'react-dom/client';
    import { ModelBrowser } from './src/models/ModelBrowser';
    const root = createRoot(document.getElementById('root'));
    const show = active => root.render(<ModelBrowser active={active} onPrepare={() => {}}/>);
    window.fixture = { show }; show(true);`, resolveDir, loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser',
    write: false, outdir: 'out', external: ['/fonts/*', '/icons/*'], define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /\// }, args => { const name = args.path.split('/').at(-1); if (name in stubs) return { path: name, namespace: 'stub' }; });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], resolveDir, loader: 'tsx' }));
    } }] });
  js = result.outputFiles.find(file => file.path.endsWith('.js')).text;
  css = result.outputFiles.find(file => file.path.endsWith('.css')).text;
  browser = await chromium.launch({ headless: true });
});
after(() => browser?.close());

const item = (id, title) => ({ id, source: 'printables', title, url: `https://www.printables.com/model/${id}-x`, fileFormats: ['3mf'],
  thumbnailUrl: `https://media.printables.com/media/prints/${id}/a.webp`, likes: 1234, ratingAvg: 4.7, ratingCount: 1234 });

async function open(t, { config = { modelCatalogApiUrl: '/catalog-api' }, limitFirst = [] } = {}) {
  const requests = [];
  const limited = new Set(limitFirst);
  // A 640x480 source image, so the card only shows it if the relay's copy fits the app's limit.
  const photo = spawnSync('/usr/bin/convert', ['-size', '640x480', 'xc:orange', 'webp:-']).stdout;
  const thumbnails = createThumbnailHandler(async () => new Response(photo, { headers: { 'content-type': 'image/webp' } }));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<html data-theme="dark"><head><style>${css}body{margin:0}#root{height:500px}</style></head><body><div id="root"></div><script>${js}</script></body></html>`);
    if (url.pathname === '/app-config.json') return json(200, config);
    if (url.pathname === '/_model-thumbnail/v300') return thumbnails(req, res);
    requests.push(url.pathname);
    const kind = url.pathname === '/catalog-api/models' ? 'list' : url.pathname === '/catalog-api/stats' ? 'stats' : 'detail';
    if (url.searchParams.get('source') === 'makerworld') return; // never answered
    if (limited.delete(kind) || limited.delete(`${kind}:${url.searchParams.get('page')}`)) return json(429, { error: 'slow down', retryAfterSeconds: 3 });
    if (kind === 'stats') return json(200, { models: 2, formats: [], categories: [], authors: [], licenses: [] });
    const page = Number(url.searchParams.get('page') || 1);
    const items = Array.from({ length: 8 }, (_, index) => item(page * 10 + index, `Model ${index + 1} on page ${page}`));
    Object.assign(items[7], { source: 'makerworld', url: `https://makerworld.com/models/${items[7].id}` });
    if (kind === 'list') return json(200, { total: 1234, page, pageSize: 24, pages: 1234, items });
    return json(200, { ...item(10, 'Model 1 on page 1'), description: 'A synthetic description' });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const context = await browser.newContext({ viewport: { width: 1000, height: 500 } });
  t.after(async () => { await context.close(); server.closeAllConnections(); server.close(); });
  await context.route('https://**/*', route => route.abort());
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const count = path => requests.filter(value => value === path).length;
  return { page, requests, count };
}

test('the rate limit counts down, Retry waits for it, and ratings use the chosen language', async t => {
  const { page, count } = await open(t, { limitFirst: ['list', 'detail'] });
  const results = page.locator('.model-results-bar [role="status"]');
  const retry = results.getByRole('button', { name: 'Retry' });
  await results.getByText('Try again in 3s.').waitFor();
  assert.equal(await retry.isDisabled(), true);
  await results.getByText('Try again in 1s.').waitFor();
  assert.equal(await retry.isDisabled(), true);
  await results.getByText('You can retry now.').waitFor();
  assert.equal(count('/catalog-api/models'), 1, 'nothing was requested while limited');
  await retry.click();
  await page.locator('.model-card').first().waitFor();
  assert.match(await results.textContent(), /1\.234 models/);

  await page.waitForFunction(() => document.querySelector('.model-thumbnail img')?.complete && document.querySelector('.model-thumbnail img').naturalWidth === 300);
  assert.equal(await page.getByText('No preview available').count(), 0);

  await page.getByRole('button', { name: 'More info' }).first().click();
  const description = page.locator('.model-modal-description');
  await description.getByText('Try again in 3s.').waitFor();
  assert.equal(await description.getByRole('button', { name: 'Retry' }).isDisabled(), true);
  await description.getByText('You can retry now.').waitFor();
  await description.getByRole('button', { name: 'Retry' }).click();
  await page.getByText('A synthetic description').waitFor();
  assert.match(await page.locator('.model-detail .model-stats').textContent(), /4,7 rating \(1\.234\)/);
});

test('the wait after a rate limit also holds for requests made on their own', async t => {
  const { page, requests } = await open(t, { limitFirst: ['list'] });
  const results = page.locator('.model-results-bar [role="status"]');
  await results.getByText('Try again in 3s.').waitFor();
  const before = requests.length;
  // Changing the search is a new request the person did not ask to retry.
  await page.getByRole('searchbox').fill('benchy');
  await page.clock.runFor(1000);
  // The page clock is faked, so give a sent request real time to reach the server.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(requests.length, before, 'nothing was requested while limited');
  await page.getByText('You can retry now.').waitFor();
  await results.getByRole('button', { name: 'Retry' }).click();
  await page.locator('.model-card').first().waitFor();
});

test('Next and the filter choices wait for the rate limit too', async t => {
  const settled = async page => { await page.clock.runFor(1000); await new Promise(resolve => setTimeout(resolve, 300)); };
  // The next page is loaded ahead, and that request runs into the limit.
  const ahead = await open(t, { limitFirst: ['list:2'] });
  await ahead.page.getByText('Model 1 on page 1').waitFor();
  await assertEventually(() => ahead.count('/catalog-api/models') === 2);
  await ahead.page.getByRole('button', { name: 'Next', exact: true }).evaluate(element => element.click());
  await settled(ahead.page);
  assert.equal(ahead.count('/catalog-api/models'), 2, 'nothing was requested while limited');
  await ahead.page.getByText('You can retry now.').waitFor();
  await ahead.page.locator('.model-results-bar').getByRole('button', { name: 'Retry' }).click();
  await ahead.page.getByText('Model 1 on page 2').waitFor();

  const choices = await open(t, { limitFirst: ['stats'] });
  await assertEventually(() => choices.count('/catalog-api/stats') === 1);
  await choices.page.getByText('Filter choices unavailable.').waitFor();
  await choices.page.evaluate(() => { window.fixture.show(false); });
  await choices.page.evaluate(() => { window.fixture.show(true); });
  await settled(choices.page);
  assert.deepEqual(choices.requests, ['/catalog-api/stats'], 'nothing was requested while limited');
});

test('a page that does not load leaves the other pages within reach', async t => {
  const { page, count } = await open(t, { limitFirst: ['list:2'] });
  await page.getByText('Page 1 of 1.234', { exact: true }).waitFor();
  await assertEventually(() => count('/catalog-api/models') === 2);
  await page.getByRole('button', { name: 'Next', exact: true }).evaluate(element => element.click());
  await page.locator('.model-results-bar').getByRole('button', { name: 'Retry' }).waitFor();
  await page.getByRole('button', { name: 'Previous', exact: true }).click({ timeout: 3000 });
  await page.getByText('Model 1 on page 1').waitFor();
});

test('a download is announced once replacing the open project is approved, and says why it failed', async t => {
  const { page } = await open(t);
  const announced = () => page.getByText('Preparing download…').count();
  await page.getByRole('button', { name: 'Open in slicer' }).first().click();
  await page.waitForFunction(() => window.fixture.approve);
  assert.equal(await announced(), 0, 'the question is still open');
  await page.evaluate(() => { window.fixture.approve(); });
  await assertEventually(announced);
  await page.evaluate(() => window.fixture.fail('This site needs your tester sign-in again. Reload the page.'));
  await page.getByText(/^Could not open model\. You can retry.* This site needs your tester sign-in again\./).first().waitFor({ timeout: 3000 });

  // Only a refused sign-in is about the Bambu account.
  await page.getByRole('button', { name: 'Open in slicer' }).first().click();
  await page.evaluate(() => { window.fixture.approve(); window.fixture.fail('Cloud API answered 401.', 401); });
  await page.getByText(/Check your Bambu Cloud sign-in/).first().waitFor({ timeout: 3000 });
});

test('Previous scrolls like Next, and an old page is refreshed when the tab is shown again', async t => {
  const { page, count } = await open(t);
  await page.getByText('Model 1 on page 1').waitFor();
  const scroll = () => page.evaluate(() => document.querySelector('.model-browser').scrollTop);
  const bottom = () => page.evaluate(() => { const element = document.querySelector('.model-browser'); element.scrollTop = element.scrollHeight; return element.scrollTop; });
  for (const [button, title] of [['Next', 'Model 1 on page 2'], ['Previous', 'Model 1 on page 1']]) {
    assert.ok(await bottom() > 0);
    await page.getByRole('button', { name: button, exact: true }).evaluate(element => element.click());
    assert.equal(await scroll(), 0, button);
    await page.getByText(title).waitFor();
  }

  const before = { models: count('/catalog-api/models'), stats: count('/catalog-api/stats') };
  await page.evaluate(() => { window.fixture.show(false); });
  await page.evaluate(() => { window.fixture.show(true); });
  await page.clock.runFor(1000);
  assert.deepEqual({ models: count('/catalog-api/models'), stats: count('/catalog-api/stats') }, before, 'a fresh page is kept');
  await page.evaluate(() => { window.fixture.show(false); });
  await page.clock.fastForward('06:00');
  await page.evaluate(() => { window.fixture.show(true); });
  await page.getByText('Model 1 on page 1').waitFor();
  await page.clock.runFor(1000);
  await assertEventually(() => count('/catalog-api/models') > before.models && count('/catalog-api/stats') > before.stats);
});

test('going back to the previous filter before the answer arrives shows its cards again', async t => {
  const { page } = await open(t);
  await page.getByText('Model 1 on page 1').waitFor();
  const provider = page.locator('.model-search select').nth(1); // Sort, Provider, Category
  await provider.selectOption('makerworld');
  await page.getByText('Loading catalog…').waitFor();
  await provider.selectOption('');
  await page.getByText('Model 1 on page 1').waitFor({ timeout: 5000 });
  assert.equal(await page.getByText('Loading catalog…').count(), 0);
});

test('a site without the catalog proxy says why the catalog is missing', async t => {
  const { page } = await open(t, { config: {} });
  await page.getByText('set ORCA_MODEL_CATALOG_PROXY=1 on the server').waitFor();
});

async function assertEventually(check) {
  for (let attempt = 0; attempt < 100 && !await check(); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(await check());
}
