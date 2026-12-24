import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
const result = await build({ entryPoints: [new URL('../../app/src/models/sources.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false });
const {
  fetchModels, fetchStats, fetchModel, fetchHealth,
  createCatalogPageLoader, preloadModelThumbnails,
  CatalogError, CATALOG_ENDPOINT,
  configureCatalogEndpoint, resolveCatalogEndpoint,
  sanitizeSearchQuery, modelKey, statsForSource, clearStatsCache,
} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
const sample = JSON.parse(readFileSync(new URL('./fixtures/model-catalog.json', import.meta.url)));
const respond = body => async () => ({ ok: true, json: async () => body });
test('page cache shares pending foreground requests and separates criteria and page sizes', async t => {
  const calls = [];
  let finish;
  t.mock.method(globalThis, 'fetch', url => { calls.push(url); return new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => sample }); }); });
  const load = createCatalogPageLoader();
  const query = { page: 2, pageSize: 24, q: 'cat', sort: 'newest' };
  const prefetched = load(query);
  assert.equal(load({ sort: 'newest', q: 'cat', pageSize: 24, page: 2 }), prefetched);
  finish();
  const page = await prefetched;
  assert.equal(await load(query), page);
  assert.equal(calls.length, 1);
  for (const patch of [{ page: 3 }, { pageSize: 25 }, { q: 'dog' }, { sort: 'likes' }]) {
    const pending = load({ ...query, ...patch }); finish(); await pending;
  }
  assert.equal(calls.length, 5);
});
test('failed prefetch can be retried', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const load = createCatalogPageLoader();
  await assert.rejects(load({ page: 2 }), /offline/);
  fetch.mock.mockImplementation(respond(sample));
  assert.equal((await load({ page: 2 })).items.length, 1);
  assert.equal(fetch.mock.callCount(), 2);
});
test('thumbnail preloading uses relay cards paths and only the first ten models', t => {
  const images = [];
  const previous = globalThis.Image;
  globalThis.Image = class { constructor() { images.push(this); } };
  t.after(() => { if (previous) globalThis.Image = previous; else delete globalThis.Image; });
  const models = Array.from({ length: 12 }, (_, i) => ({ thumbnail: i === 0 ? undefined : `/_model-thumbnail/v300?url=${i}` }));
  preloadModelThumbnails(models);
  assert.equal(images.length, 9);
  assert.deepEqual(images.map(image => image.src), models.slice(1, 10).map(model => model.thumbnail));
  assert.ok(images.every(image => image.referrerPolicy === 'no-referrer'));
});
test('query transport preserves server filter and pagination semantics', async t => {
  const signal = new AbortController().signal;
  const params = { q: 'cat & book', source: 'all', formats: ['.STL', '3mf', 'stl'], category: 'Household', subcategory: 'Decor', author: 'RoyalGreen', license: 'BY-NC', minLikes: 0, maxLikes: 200, minDownloads: 0, maxDownloads: 1000, uploadedAfter: '2023-01-01', uploadedBefore: '2026-12-31', hasThumbnail: false, sort: 'downloads', page: 2, pageSize: 1 };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, CATALOG_ENDPOINT);
    assert.equal(url.pathname, '/models');
    assert.equal(url.searchParams.get('q'), 'cat book');
    assert.equal(url.searchParams.get('source'), null);
    assert.equal(url.searchParams.get('formats'), 'stl,3mf');
    for (const [key, value] of Object.entries(params)) {
      if (key === 'q' || key === 'source' || key === 'formats') continue;
      assert.equal(url.searchParams.get(key), String(value));
    }
    assert.equal(options.credentials, 'omit'); assert.equal(options.signal, signal);
    return { ok: true, json: async () => ({ ...sample, page: 2, pages: 900, total: 900 }) };
  });
  const page = await fetchModels(params, signal);
  assert.equal(page.page, 2); assert.equal(page.total, 900); assert.equal(page.pages, 900); assert.equal(page.items.length, 1);
});
test('sanitizeSearchQuery cleans tokens, caps at 12, and omits empty queries', async t => {
  assert.equal(sanitizeSearchQuery('  "cat" (dog)*, \'bird\';  ---  '), 'cat dog bird');
  assert.equal(sanitizeSearchQuery('   !!! *** () ""   '), undefined);
  assert.equal(sanitizeSearchQuery(undefined), undefined);
  const fifteen = Array.from({ length: 15 }, (_, i) => `t${i + 1}`).join(' ');
  assert.equal(sanitizeSearchQuery(fifteen).split(' ').length, 12);
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(new URL(input).searchParams.get('q'), null);
    return { ok: true, json: async () => sample };
  });
  await fetchModels({ q: '  *** () ;;; ' });
});
test('live schema maps design IDs, attribution, dates and trusted thumbnails', async t => {
  t.mock.method(globalThis, 'fetch', respond(sample));
  const { items: [model] } = await fetchModels();
  const raw = sample.items[0];
  assert.equal(model.id, String(raw.id)); assert.equal(model.url, raw.url);
  assert.equal(model.thumbnail, `/_model-thumbnail/v300?url=${encodeURIComponent(raw.thumbnailUrl)}`); assert.equal(model.author, raw.author);
  for (const key of ['license', 'category', 'subcategory', 'likes', 'downloads', 'uploadedAt', 'sourceUpdatedAt']) assert.equal(model[key], raw[key]);
  assert.deepEqual(model.fileFormats, raw.fileFormats); assert.deepEqual(model.estimatedFileFormats, []);
  assert.deepEqual(model.tags, raw.tags);
});
test('estimates never become verified formats and untrusted thumbnails are omitted', async t => {
  t.mock.method(globalThis, 'fetch', respond({ ...sample, items: [{ ...sample.items[0], fileFormats: ['STL'], estimated3mf: true, thumbnailUrl: 'https://makerworld.bblmw.com.evil.test/image' }] }));
  const { items: [model] } = await fetchModels();
  assert.deepEqual(model.fileFormats, ['stl']); assert.deepEqual(model.estimatedFileFormats, ['3mf']); assert.equal(model.thumbnail, undefined);
  globalThis.fetch = respond({ ...sample, items: [{ ...sample.items[0], url: 'javascript:alert(1)' }] });
  await assert.rejects(fetchModels(), /Invalid catalog model/);
  // The thumbnail relay on the server does not fetch from this one.
  globalThis.fetch = respond({ ...sample, items: [{ ...sample.items[0], thumbnailUrl: 'https://makerworld.bambulab.com/image.webp' }] });
  assert.equal((await fetchModels()).items[0].thumbnail, undefined);
});
test('detail retains plain description and detail author name', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, `/models/makerworld/${sample.items[0].id}`);
    return { ok: true, json: async () => ({ ...sample.items[0], author: undefined, authorUsername: 'RoyalGreen', description: 'Plain description', categoryPath: ['Household', 'Decor'], observedAt: '2026-11-18T18:56:04.203Z' }) };
  });
  const model = await fetchModel(sample.items[0].id);
  assert.equal(model.key, `makerworld:${sample.items[0].id}`);
  assert.equal(modelKey(model), `makerworld:${sample.items[0].id}`);
  assert.equal(model.description, 'Plain description'); assert.equal(model.author, 'RoyalGreen');
  assert.equal(model.descriptionHtml, undefined);
  assert.deepEqual(model.categoryPath, ['Household', 'Decor']); assert.equal(model.observedAt, '2026-11-18T18:56:04.203Z');
  globalThis.fetch = respond({ ...sample.items[0], descriptionHTML: '<p><strong>Catalog HTML</strong></p>' });
  assert.equal((await fetchModel(sample.items[0].id)).descriptionHtml, '<p><strong>Catalog HTML</strong></p>');
  globalThis.fetch = respond({ ...sample.items[0], descriptionHtml: '<p><strong>Formatted description</strong></p>' });
  assert.equal((await fetchModel(sample.items[0].id)).descriptionHtml, '<p><strong>Formatted description</strong></p>');
  for (const url of [
    `https://makerworld.com/models/${sample.items[0].id}`,
    `https://makerworld.com/de/models/${sample.items[0].id}-slug`,
  ]) {
    globalThis.fetch = respond({ ...sample.items[0], url });
    assert.equal((await fetchModel(sample.items[0].id)).url, url);
  }
  await assert.rejects(fetchModel(1, undefined, 'invalid'), /Invalid catalog source/);
});
test('Printables models map source, URLs, thumbnails, optional detail fields and query/detail transport', async t => {
  const printablesItem = {
    ...sample.items[0],
    id: 424242,
    source: 'printables',
    url: 'https://www.printables.com/model/424242-test-model',
    thumbnailUrl: null,
    imageUrl: 'https://media.printables.com/media/prints/424242/images/cover.webp',
    thumbnailWidth: 640,
    thumbnailHeight: 480,
    likes: null,
    downloads: undefined,
    filesCount: 4,
    makesCount: 12,
    remixCount: 3,
    commentCount: 7,
    ratingAvg: 4.8,
    ratingCount: 25,
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/models');
    assert.equal(parsed.searchParams.get('source'), 'printables');
    return { ok: true, json: async () => ({ ...sample, items: [printablesItem] }) };
  });
  const { items: [model] } = await fetchModels({ source: 'printables' });
  assert.equal(model.source, 'printables');
  assert.equal(model.key, 'printables:424242');
  assert.equal(model.url, printablesItem.url);
  assert.equal(model.imageUrl, printablesItem.imageUrl);
  assert.equal(model.thumbnail, `/_model-thumbnail/v300?url=${encodeURIComponent(printablesItem.imageUrl)}`);
  assert.equal(model.thumbnailWidth, 640);
  assert.equal(model.thumbnailHeight, 480);
  assert.equal(model.likes, 0);
  assert.equal(model.downloads, 0);
  assert.equal(model.filesCount, 4);
  assert.equal(model.makesCount, 12);
  assert.equal(model.remixCount, 3);
  assert.equal(model.commentCount, 7);
  assert.equal(model.ratingAvg, 4.8);
  assert.equal(model.ratingCount, 25);

  globalThis.fetch = async url => {
    assert.equal(new URL(url).pathname, '/models/printables/424242');
    return { ok: true, json: async () => printablesItem };
  };
  assert.equal((await fetchModel(424242, undefined, 'printables')).source, 'printables');

  for (const bad of [
    { ...printablesItem, url: 'https://evil.printables.com/model/424242-test-model' },
    { ...printablesItem, url: 'https://www.printables.com/model/999999-other' },
  ]) {
    globalThis.fetch = respond({ ...sample, items: [bad] });
    await assert.rejects(fetchModels(), /Invalid catalog model/);
  }
});
test('stats maps MakerWorld and Printables facets, statsForSource merges, and session cache shares/invalidates cleanly', async t => {
  clearStatsCache();
  t.after(() => clearStatsCache());
  const payload = {
    models: 100,
    dates: { oldest: '2023-01-01T00:00:00Z', newest: '2026-01-01T00:00:00Z' },
    formats: [{ name: 'stl', c: 40 }, { name: '3mf', c: 60 }],
    categories: [{ name: 'Decor', c: 50 }],
    authors: [{ name: 'Alice', c: 10 }],
    licenses: [{ name: 'BY-NC', c: 80 }],
    printables: {
      catalog: {
        models: 50,
        dates: { oldest: '2022-06-01T00:00:00Z', newest: '2026-06-01T00:00:00Z' },
        formats: [{ name: 'stl', c: 35 }, { name: 'step', c: 15 }],
        categories: [{ name: 'Decor', c: 20 }, { name: 'Tools', c: 30 }],
        authors: [{ name: 'Bob', c: 12 }],
        licenses: [{ name: 'CC0', c: 50 }],
      },
    },
  };
  const fetchMock = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/stats');
    return { ok: true, json: async () => payload };
  });
  const stats = await fetchStats();
  assert.equal(stats.models, 100);
  assert.deepEqual(stats.dates, payload.dates);
  assert.equal(stats.printables.models, 50);
  assert.deepEqual(stats.printables.formats, [{ name: 'stl', count: 35 }, { name: 'step', count: 15 }]);
  assert.equal(await fetchStats(), stats);
  assert.equal(fetchMock.mock.callCount(), 1);

  assert.equal(statsForSource(stats, 'makerworld').models, 100);
  assert.equal(statsForSource(stats, 'printables').models, 50);
  const merged = statsForSource(stats, 'all');
  assert.equal(merged.models, 150);
  assert.deepEqual(merged.dates, { oldest: '2022-06-01T00:00:00Z', newest: '2026-06-01T00:00:00Z' });
  assert.deepEqual(merged.formats, [{ name: 'stl', count: 75 }, { name: '3mf', count: 60 }, { name: 'step', count: 15 }]);
  assert.deepEqual(merged.categories, [{ name: 'Decor', count: 70 }, { name: 'Tools', count: 30 }]);

  await fetchStats(undefined, { force: true });
  assert.equal(fetchMock.mock.callCount(), 2);

  clearStatsCache();
  fetchMock.mock.mockImplementationOnce(async () => ({ ok: false, status: 503, json: async () => ({ error: 'reloading' }) }));
  await assert.rejects(fetchStats(), error => error instanceof CatalogError && error.status === 503 && error.message === 'reloading');
  assert.equal((await fetchStats()).models, 100);
});
test('400/403/404/429/503 preserve safe server messages, Retry-After and status; aborts propagate', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 400, json: async () => ({ error: 'page must be a positive integer' }) }));
  await assert.rejects(fetchModels({ page: 0 }), error => error instanceof CatalogError && error.status === 400 && error.message === 'page must be a positive integer');
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: '<bad>\u0000 missing' }) });
  await assert.rejects(fetchModel(1), error => error.status === 404 && error.message === 'bad missing');
  globalThis.fetch = async () => ({ ok: false, status: 429, headers: new Headers({ 'Retry-After': '45' }), json: async () => ({ error: 'Too many requests' }) });
  await assert.rejects(fetchModels(), error => error instanceof CatalogError && error.status === 429 && error.retryAfterSeconds === 45 && error.message === 'Too many requests');
  globalThis.fetch = async () => ({ ok: false, status: 429, headers: new Headers({ 'Retry-After': '99' }), json: async () => ({ error: 'Rate limited', retryAfterSeconds: 12 }) });
  await assert.rejects(fetchModels(), error => error instanceof CatalogError && error.status === 429 && error.retryAfterSeconds === 12);
  const controller = new AbortController(); controller.abort();
  globalThis.fetch = async (_, { signal }) => { signal.throwIfAborted(); };
  await assert.rejects(fetchModels({}, controller.signal), { name: 'AbortError' });
});
test('fetchHealth validates and returns health payload', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/health');
    return { ok: true, json: async () => ({ ok: true, models: 150, sources: { makerworld: 100, printables: 50 }, version: '1.2.3' }) };
  });
  assert.deepEqual(await fetchHealth(), { ok: true, models: 150, sources: { makerworld: 100, printables: 50 }, version: '1.2.3' });
});
test('createCatalogPageLoader supports AbortSignal per caller and aborts underlying fetch when all subscribers cancel', async t => {
  let upstreamSignal;
  let resolveFetch;
  const fetchMock = t.mock.method(globalThis, 'fetch', (_, options) => {
    upstreamSignal = options.signal;
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      resolveFetch = () => resolve({ ok: true, json: async () => sample });
    });
  });
  const load = createCatalogPageLoader();
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = load({ page: 1 }, c1.signal);
  const p2 = load({ page: 1 }, c2.signal);
  assert.equal(fetchMock.mock.callCount(), 1);
  c1.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  assert.equal(upstreamSignal.aborted, false);
  resolveFetch();
  assert.equal((await p2).items.length, 1);

  const c3 = new AbortController();
  const p3 = load({ page: 2 }, c3.signal);
  assert.equal(fetchMock.mock.callCount(), 2);
  c3.abort();
  await assert.rejects(p3, { name: 'AbortError' });
  assert.equal(upstreamSignal.aborted, true);

  load.clear();
  assert.equal(load.hasRequest({ page: 1 }), false);
});
test('configureCatalogEndpoint and resolveCatalogEndpoint handle relative same-origin and app-config.json', async t => {
  const prevLocation = globalThis.location;
  t.after(() => {
    configureCatalogEndpoint(undefined);
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
  });
  globalThis.location = { origin: 'https://demo.example.ts.net:18974', hostname: 'demo.example.ts.net' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (input === 'https://demo.example.ts.net:18974/app-config.json') {
      assert.equal(options.credentials, 'same-origin');
      return { ok: true, json: async () => ({ modelCatalogApiUrl: '/catalog-api' }) };
    }
    assert.equal(input, 'https://demo.example.ts.net:18974/catalog-api/health');
    assert.equal(options.credentials, 'same-origin');
    return { ok: true, json: async () => ({ ok: true, models: 1, sources: { makerworld: 1, printables: 0 }, version: '1.0' }) };
  });
  assert.equal(await resolveCatalogEndpoint(), '/catalog-api');
  assert.equal((await fetchHealth()).ok, true);
  assert.equal(fetchMock.mock.callCount(), 2);

  configureCatalogEndpoint('https://override.example.com/');
  assert.equal(await resolveCatalogEndpoint(), 'https://override.example.com');
});

test('a runtime catalog address applies on the default site, other sites and loopback', async t => {
  const prevLocation = globalThis.location;
  t.after(() => {
    configureCatalogEndpoint(undefined);
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
  });
  const overridden = await build({ entryPoints: [new URL('../../app/src/models/sources.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false,
    define: { 'import.meta.env': '{"VITE_MODEL_CATALOG_API_URL":"https://built.example.com"}' } });
  const built = await import(`data:text/javascript;base64,${Buffer.from(overridden.outputFiles[0].text).toString('base64')}`);
  for (const origin of ['https://weborca.noz.am', 'https://demo.example.ts.net:18974', 'http://localhost:8080']) {
    globalThis.location = { origin, hostname: new URL(origin).hostname };
    for (const [answer, expected] of [
      [async () => ({ ok: true, json: async () => ({ modelCatalogApiUrl: '/catalog-api' }) }), '/catalog-api'],
      [async () => ({ ok: true, json: async () => ({}) }), CATALOG_ENDPOINT],
      [async () => ({ ok: false, status: 404 }), CATALOG_ENDPOINT],
      [async () => { throw new TypeError('offline'); }, CATALOG_ENDPOINT],
    ]) {
      configureCatalogEndpoint(undefined);
      t.mock.method(globalThis, 'fetch', answer);
      assert.equal(await resolveCatalogEndpoint(), expected, origin);
    }
    const unused = t.mock.method(globalThis, 'fetch', async () => assert.fail('a build-time address needs no lookup'));
    assert.equal(await built.resolveCatalogEndpoint(), 'https://built.example.com');
    assert.equal(unused.mock.callCount(), 0);
  }
});

test('loaded pages and filter choices are read again once they are old', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  clearStatsCache();
  t.after(() => clearStatsCache());
  const stats = { models: 1, formats: [], categories: [], authors: [], licenses: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: async () => new URL(url).pathname === '/stats' ? stats : sample }));
  const load = createCatalogPageLoader();
  await load({ page: 1 }); await fetchStats();
  t.mock.timers.tick(4 * 60_000);
  await load({ page: 1 }); await fetchStats();
  assert.equal(load.hasRequest({ page: 1 }), true);
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(60_000);
  assert.equal(load.hasRequest({ page: 1 }), false);
  await load({ page: 1 }); await fetchStats();
  assert.equal(fetch.mock.callCount(), 4);
});

test('a catalog that gives no readable answer is told apart from other failures', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(fetchModels(), error => error instanceof CatalogError && error.status === 0);
  t.after(() => configureCatalogEndpoint(undefined));
  configureCatalogEndpoint('/catalog-api');
  await assert.rejects(fetchModels(), { name: 'TypeError' });
});

const descriptionBundle = await build({ entryPoints: [new URL('../../app/src/models/descriptionHtml.tsx', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', jsx: 'automatic', write: false });
const { renderSafeDescriptionNodes } = await import(`data:text/javascript;base64,${Buffer.from(descriptionBundle.outputFiles[0].text).toString('base64')}`);
const textNode = textContent => ({ nodeType: 3, textContent });
const element = (localName, childNodes = [], attributes = {}) => ({ nodeType: 1, textContent: null, localName, childNodes, getAttribute: name => attributes[name] ?? null });

test('description strips dangerous subtrees and unsafe link attributes while retaining link text', () => {
  const nodes = renderSafeDescriptionNodes([
    element('script', [textNode('bad script')]), element('style', [textNode('bad style')]),
    element('a', [textNode('Safe text')], { href: 'javascript:alert(1)', onclick: 'bad()' }),
    element('p', [textNode('Paragraph')], { style: 'color:red', class: 'bad', onclick: 'bad()' }),
  ]);
  assert.equal(nodes[0], null);
  assert.equal(nodes[1], null);
  assert.deepEqual(nodes[2].props.children, ['Safe text']);
  assert.equal(typeof nodes[2].type, 'symbol');
  assert.deepEqual(nodes[3].props, { children: 'Paragraph' });
});

test('description resolves relative and protocol-relative links against the model URL', () => {
  const nodes = renderSafeDescriptionNodes([
    element('a', [textNode('Model')], { href: '/en/models/123' }),
    element('a', [textNode('Other')], { href: '//example.com/a' }),
  ], 'https://makerworld.com/en/models/456');
  assert.deepEqual(nodes.map(node => node.props.href), ['https://makerworld.com/en/models/123', 'https://example.com/a']);
  assert.ok(nodes.every(node => node.props.target === '_blank' && node.props.rel === 'noopener noreferrer'));
});

test('description preserves separate table cells', () => {
  const nodes = renderSafeDescriptionNodes([element('table', [element('tr', [element('td', [textNode('Nozzle')]), element('td', [textNode('0.4')])])])]);
  assert.equal(nodes[0].type, 'table');
  const row = nodes[0].props.children;
  assert.equal(row.type, 'tr');
  assert.deepEqual(row.props.children.map(cell => [cell.type, cell.props.children]), [['td', 'Nozzle'], ['td', '0.4']]);
});

test('description retains meaningful image alt text and omits images without alt', () => {
  const nodes = renderSafeDescriptionNodes([element('img', [], { alt: ' Step 1 ', src: 'bad' }), element('img'), element('img', [], { alt: '  ' })]);
  assert.equal(nodes[0].type, 'span');
  assert.equal(nodes[0].props.className, 'model-modal-img-alt');
  assert.equal(nodes[0].props.children.join(''), '[Step 1]');
  assert.equal(nodes[0].props.src, undefined);
  assert.deepEqual(nodes.slice(1), [null, null]);
});

test('description returns null when no visible content remains', () => {
  for (const nodes of [[], [textNode('  ')], [element('p')], [element('script', [textNode('hidden')])]]) {
    assert.equal(renderSafeDescriptionNodes(nodes), null);
  }
});
