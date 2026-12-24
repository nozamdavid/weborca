import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogUpstreamPath, createCatalogProxyHandler } from '../../deploy/catalog-proxy.mjs';

function makeRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = Buffer.alloc(0);
  return {
    setHeader(name, value) { headers.set(name.toLowerCase(), String(value)); },
    writeHead(status, extra = {}) {
      statusCode = status;
      for (const [key, value] of Object.entries(extra)) headers.set(key.toLowerCase(), String(value));
    },
    end(chunk) {
      if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    },
    get status() { return statusCode; },
    header(name) { return headers.get(name.toLowerCase()); },
    json() { return JSON.parse(body.toString('utf8')); }
  };
}

test('catalogUpstreamPath allows only documented read-only catalog routes', () => {
  assert.equal(catalogUpstreamPath('/catalog-api/health'), '/health');
  assert.equal(catalogUpstreamPath('/catalog-api/stats'), '/stats');
  assert.equal(catalogUpstreamPath('/catalog-api/models'), '/models');
  assert.equal(catalogUpstreamPath('/catalog-api/models?q=benchy&limit=20'), '/models?q=benchy&limit=20');
  assert.equal(catalogUpstreamPath('/catalog-api/models/makerworld/40146'), '/models/makerworld/40146');
  assert.equal(catalogUpstreamPath('/catalog-api/models/printables/3161'), '/models/printables/3161');

  for (const rejected of [
    '/catalog-api',
    '/catalog-api/',
    '/catalog-api/admin',
    '/catalog-api/health?foo=1',
    '/catalog-api/stats?foo=1',
    '/catalog-api/models/makerworld/40146?foo=1',
    '/catalog-api/models/printables/3161?foo=1',
    '/catalog-api/models/makerworld/0',
    '/catalog-api/models/makerworld/-5',
    '/catalog-api/models/makerworld/abc',
    '/catalog-api/models/other/123',
    '/catalog-api/../health',
    '/catalog-api/models/../admin',
    '/catalog-api/models%2f..%2fadmin',
    '/catalog-api/models%2e%2e/health',
    '/catalog-api/models\\health',
    '/catalog-api/models/makerworld/40146/files'
  ]) {
    assert.equal(catalogUpstreamPath(rejected), null, `expected ${rejected} to be rejected`);
  }
});

test('createCatalogProxyHandler rejects non-GET methods and unknown or traversal paths', async () => {
  let called = 0;
  const handler = createCatalogProxyHandler('https://models.noz.am', async () => {
    called++;
    return new Response('{}', { status: 200 });
  });

  const postRes = makeRes();
  await handler({ method: 'POST', url: '/catalog-api/models', headers: {} }, postRes);
  assert.equal(postRes.status, 405);
  assert.equal(postRes.header('allow'), 'GET');

  for (const url of ['/catalog-api/admin', '/catalog-api/../health', '/catalog-api/models/makerworld/abc']) {
    const res = makeRes();
    await handler({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.status, 404);
    assert.deepEqual(res.json(), { error: 'Unknown catalog route' });
  }
  assert.equal(called, 0);
});

test('createCatalogProxyHandler strips sensitive caller headers and forwards 429, Retry-After, and Cache-Control', async () => {
  const calls = [];
  const handler = createCatalogProxyHandler('https://models.noz.am', async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/models?q=benchy')) {
      return new Response(JSON.stringify({ items: [{ id: 40146 }] }), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=60'
        }
      });
    }
    return new Response(JSON.stringify({ error: 'Rate limited' }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'retry-after': '12'
      }
    });
  });

  const okRes = makeRes();
  await handler({
    method: 'GET',
    url: '/catalog-api/models?q=benchy',
    headers: {
      origin: 'https://weborca.noz.am',
      cookie: 'session=secret',
      authorization: 'Bearer secret'
    }
  }, okRes);

  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.json(), { items: [{ id: 40146 }] });
  assert.equal(okRes.header('cache-control'), 'public, max-age=60');
  assert.equal(okRes.header('cross-origin-resource-policy'), 'same-origin');
  assert.equal(okRes.header('x-content-type-options'), 'nosniff');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.noz.am/models?q=benchy');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  const sentHeaders = Object.fromEntries(
    Object.entries(calls[0].init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  assert.equal(sentHeaders.origin, undefined);
  assert.equal(sentHeaders.cookie, undefined);
  assert.equal(sentHeaders.authorization, undefined);

  const limitedRes = makeRes();
  await handler({ method: 'GET', url: '/catalog-api/stats', headers: {} }, limitedRes);
  assert.equal(limitedRes.status, 429);
  assert.equal(limitedRes.header('retry-after'), '12');
  assert.equal(limitedRes.header('cache-control'), 'no-store');
  assert.deepEqual(limitedRes.json(), { error: 'Rate limited' });
});

test('createCatalogProxyHandler returns 502 on upstream failure or oversized response', async () => {
  const failing = createCatalogProxyHandler('https://models.noz.am', async () => {
    throw new Error('network down');
  });
  const failRes = makeRes();
  await failing({ method: 'GET', url: '/catalog-api/health', headers: {} }, failRes);
  assert.equal(failRes.status, 502);
  assert.deepEqual(failRes.json(), { error: 'Catalog upstream unavailable' });

  const oversized = createCatalogProxyHandler('https://models.noz.am', async () =>
    new Response(new Uint8Array(4 * 1024 * 1024 + 1), { status: 200 })
  );
  const bigRes = makeRes();
  await oversized({ method: 'GET', url: '/catalog-api/health', headers: {} }, bigRes);
  assert.equal(bigRes.status, 502);
  assert.deepEqual(bigRes.json(), { error: 'Catalog upstream unavailable' });
});
